import { randomUUID } from "node:crypto";
import { MongoServerError, type Collection } from "mongodb";
import { getMongoDatabase } from "@/lib/mongodb";
import { generateOllamaText, VisionError } from "@/lib/vision";
import { COLOMBO, COLOMBO_OFFSET_MS, getForecast } from "@/lib/weather";
import { WEATHER_REFRESH_INTERVAL_MS } from "@/lib/weather-store";
import type { HourlyWeather, WeatherValue } from "@/lib/weather-types";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DELIVERY_RETENTION = 7 * 24 * HOUR;
const HOURLY_COLLECTION = "discord_hourly_forecasts";
const HOURLY_MAX_ATTEMPTS = 3;
const HOURLY_LEASE = 3 * MINUTE;
const OLLAMA_TIMEOUT = 2 * MINUTE;
const WEBHOOK_TIMEOUT = 10_000;
const formatTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: COLOMBO.timezone,
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
});
const formatForecastHour = new Intl.DateTimeFormat("en-GB", {
  timeZone: COLOMBO.timezone,
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

type Webhook = {
  webhook: URL;
  webhookId: string;
};

type RainAlertSettings = Webhook & {
  threshold: number;
  lookaheadHours: number;
  interval: number;
};

type AlertDelivery = {
  _id: string;
  leaseToken: string;
  leaseUntil: Date;
  expiresAt: Date;
  attempts?: number;
  postingAt?: Date;
  sentAt?: Date;
};

type DiscordEmbed = {
  title: string;
  description: string;
  color: number;
  fields?: Array<{ name: string; value: string; inline: boolean }>;
  footer: { text: string };
};

const deliveryCollections = new Map<string, Promise<Collection<AlertDelivery>>>();
let running = false;

function setting(input: string | undefined, fallback: number, min: number, max: number) {
  const value = input?.trim() ? Number(input) : fallback;
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error("Discord threshold, lookahead, or interval is out of range.");
  }
  return value;
}

function readWebhook(value: string): Webhook {
  const webhook = new URL(value);
  const path = /^\/api\/(?:v\d+\/)?webhooks\/(\d+)\/[\w-]+\/?$/.exec(webhook.pathname);
  if (webhook.origin !== "https://discord.com" || !path || webhook.username || webhook.password) {
    throw new Error("Use a Discord channel webhook URL.");
  }
  webhook.hash = "";
  webhook.searchParams.set("wait", "true");
  return { webhook, webhookId: path[1] };
}

function readRainAlertSettings(webhook: Webhook): RainAlertSettings {
  return {
    ...webhook,
    threshold: setting(process.env.DISCORD_RAIN_THRESHOLD_MM, 10, 0.1, 300),
    lookaheadHours: setting(process.env.DISCORD_LOOKAHEAD_HOURS, 6, 1, 23),
    interval: setting(process.env.DISCORD_CHECK_INTERVAL_MINUTES, 30, 5, 120) * MINUTE,
  };
}

function deliveryCollection(name: string) {
  const initialized = deliveryCollections.get(name);
  if (initialized) return initialized;

  const collection = getMongoDatabase()?.collection<AlertDelivery>(name);
  if (!collection) throw new Error("Discord delivery tracking is unavailable.");
  const pending = collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
    .then(() => collection)
    .catch((error: unknown) => {
      deliveryCollections.delete(name);
      throw error;
    });
  deliveryCollections.set(name, pending);
  return pending;
}

async function postEmbed(webhook: URL, embed: DiscordEmbed, timeout = WEBHOOK_TIMEOUT) {
  const response = await fetch(webhook, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(timeout),
    body: JSON.stringify({
      username: "WeatherCast Colombo",
      allowed_mentions: { parse: [] },
      embeds: [embed],
    }),
  });
  void response.body?.cancel().catch(() => {});
  return response;
}

function measurement(value: WeatherValue | undefined, unit: string) {
  return value == null ? "Unavailable" : `${value}${unit}`;
}

function hourlyFields(hour: HourlyWeather) {
  return [
    { name: "Temperature", value: measurement(hour.temperature, " °C"), inline: true },
    { name: "Surface pressure", value: measurement(hour.pressure, " hPa"), inline: true },
    { name: "Humidity", value: measurement(hour.humidity, "%"), inline: true },
    { name: "Wind speed", value: measurement(hour.windSpeed, " km/h"), inline: true },
    { name: "Wind direction", value: measurement(hour.windDirection, "°"), inline: true },
    { name: "Total precipitation", value: measurement(hour.precipitation, " mm"), inline: true },
  ];
}

async function generateSummary(
  hour: HourlyWeather,
  fields: ReturnType<typeof hourlyFields>,
  timeLabel: string,
  timeoutMs: number,
) {
  // Give Ollama factual sentences to compose so its output cannot add unsupported conditions.
  const statements = [
    ...fields.slice(0, -1).flatMap(({ name, value }) => value === "Unavailable"
      ? []
      : [`${name} is forecast at ${value}.`]),
    hour.precipitation == null
      ? "The model has no precipitation estimate for this hour."
      : hour.precipitation === 0
        ? "No precipitation is forecast during this hour."
        : `The model forecasts ${measurement(hour.precipitation, " mm")} of precipitation during this hour.`,
  ];
  const prompt = [
    `Compose a short Colombo weather update for ${timeLabel} Sri Lanka time from these numerical forecast facts.`,
    "Include the precipitation sentence and, when useful, one other sentence about conditions at the end of the hour.",
    "Choose only from the supplied statements using their wording exactly. Return them in reading order in a JSON sentences array.",
    JSON.stringify(statements),
  ].join("\n");
  const { text } = await generateOllamaText(prompt, {
    model: process.env.OLLAMA_FORECAST_MODEL?.trim(),
    timeoutMs,
    format: {
      type: "object",
      properties: {
        sentences: {
          type: "array",
          minItems: 1,
          maxItems: 2,
          items: { type: "string", enum: statements },
        },
      },
      required: ["sentences"],
    },
  });
  const result: { sentences?: unknown } | null = JSON.parse(text);
  const sentences = result?.sentences;
  if (!Array.isArray(sentences) || sentences.length < 1 || sentences.length > 2 ||
      new Set(sentences).size !== sentences.length ||
      !sentences.every((sentence) => typeof sentence === "string" && statements.includes(sentence)) ||
      !sentences.includes(statements[statements.length - 1])) {
    throw new Error("Ollama returned an invalid forecast summary.");
  }
  return sentences.join(" ");
}

async function checkHourlyForecast(settings: Webhook) {
  const now = Date.now();
  const hourEnd = (Math.floor((now + COLOMBO_OFFSET_MS) / HOUR) + 1) * HOUR - COLOMBO_OFFSET_MS;
  const nextCheck = Math.min(hourEnd, now + MINUTE);
  const id = `${settings.webhookId}:${new Date(hourEnd).toISOString()}`;
  const deliveries = await deliveryCollection(HOURLY_COLLECTION);
  const previous = await deliveries.findOne({ _id: id });
  if (previous?.postingAt || previous?.sentAt || (previous?.attempts ?? 0) >= HOURLY_MAX_ATTEMPTS) return hourEnd;
  if (previous && previous.leaseUntil.getTime() > now) return Math.min(hourEnd, previous.leaseUntil.getTime());

  const forecast = await getForecast();
  const hour = forecast.hourly.find((entry) => Date.parse(entry.time) === hourEnd);
  if (!hour) return nextCheck;
  if (Date.now() >= hourEnd) return hourEnd;

  const leaseToken = randomUUID();
  const claimedAt = Date.now();
  let claim;
  try {
    claim = await deliveries.findOneAndUpdate(
      {
        _id: id,
        attempts: { $lt: HOURLY_MAX_ATTEMPTS },
        postingAt: { $exists: false },
        sentAt: { $exists: false },
        leaseUntil: { $lte: new Date(claimedAt) },
      },
      {
        $set: {
          leaseToken,
          leaseUntil: new Date(claimedAt + HOURLY_LEASE),
          expiresAt: new Date(hourEnd + DELIVERY_RETENTION),
        },
        $inc: { attempts: 1 },
      },
      { upsert: true, returnDocument: "after" },
    );
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) return nextCheck;
    throw error;
  }
  if (!claim) return nextCheck;
  const canRetry = (claim.attempts ?? HOURLY_MAX_ATTEMPTS) < HOURLY_MAX_ATTEMPTS;

  const fields = hourlyFields(hour);
  const timeLabel = formatForecastHour.formatRange(new Date(hourEnd - HOUR), new Date(hourEnd));
  const timeForOllama = Math.min(OLLAMA_TIMEOUT, hourEnd - Date.now() - WEBHOOK_TIMEOUT - 5_000);
  let summary = "Ollama summary unavailable. The saved forecast values are shown below.";
  if (timeForOllama > 0) {
    try {
      summary = await generateSummary(hour, fields, timeLabel, timeForOllama);
    } catch (error) {
      if (error instanceof VisionError && error.retryAfter) {
        const retryAt = Date.now() + Math.max(MINUTE, error.retryAfter * 1_000);
        if (canRetry && retryAt + OLLAMA_TIMEOUT + WEBHOOK_TIMEOUT < hourEnd) {
          await deliveries.updateOne({ _id: id, leaseToken }, { $set: { leaseUntil: new Date(retryAt) } });
          return retryAt;
        }
      }
      console.warn("[discord] Ollama summary unavailable. Using the saved forecast readings.");
    }
  }

  const postStartedAt = Date.now();
  if (postStartedAt >= hourEnd) return hourEnd;
  // Record the send before calling Discord. A crash or timeout can leave delivery uncertain.
  const marked = await deliveries.updateOne(
    { _id: id, leaseToken, leaseUntil: { $gt: new Date(postStartedAt) }, postingAt: { $exists: false } },
    { $set: { postingAt: new Date(postStartedAt) } },
  );
  if (marked.matchedCount !== 1) return nextCheck;

  const remaining = hourEnd - Date.now();
  if (remaining <= 0) return hourEnd;
  const response = await postEmbed(settings.webhook, {
    title: "Next-hour forecast for Colombo",
    description: `**${timeLabel} SLST**\n${summary}`,
    fields,
    color: 0x1eb9d6,
    footer: { text: `DWD ICON via Open-Meteo · Saved ${formatForecastHour.format(new Date(forecast.fetchedAt))} SLST` },
  }, Math.min(WEBHOOK_TIMEOUT, remaining));
  if (response.status === 429) {
    const seconds = Number(response.headers.get("Retry-After"));
    const retryAt = Date.now() + Math.max(MINUTE, Number.isFinite(seconds) ? seconds * 1_000 : 0);
    if (canRetry && retryAt + WEBHOOK_TIMEOUT < hourEnd) {
      await deliveries.updateOne({ _id: id, leaseToken }, {
        $set: { leaseUntil: new Date(retryAt) },
        $unset: { postingAt: "" },
      });
      return retryAt;
    }
  }
  if (!response.ok) {
    console.warn(`[discord] Discord returned HTTP ${response.status} for the hourly forecast.`);
    return hourEnd;
  }
  await deliveries.updateOne({ _id: id, leaseToken }, { $set: { sentAt: new Date() } });
  console.info(`[discord] Sent Colombo forecast for ${timeLabel} SLST.`);
  return hourEnd;
}

async function checkRainAlert(settings: RainAlertSettings) {
  const forecast = await getForecast();
  const now = Date.now();
  if (now - Date.parse(forecast.fetchedAt) > WEATHER_REFRESH_INTERVAL_MS + HOUR) return;

  const end = now + settings.lookaheadHours * HOUR;
  const peak = forecast.hourly.reduce<(typeof forecast.hourly)[number] | null>((strongest, hour) => {
    const time = Date.parse(hour.time);
    if (time <= now || time > end || hour.precipitation === null || hour.precipitation < settings.threshold) {
      return strongest;
    }
    return strongest && (strongest.precipitation ?? 0) >= hour.precipitation ? strongest : hour;
  }, null);
  if (!peak) return;

  const deliveries = await deliveryCollection("discord_rain_alerts");
  const id = `${settings.webhookId}:${peak.time.slice(0, 10)}`;
  const leaseToken = randomUUID();
  try {
    await deliveries.updateOne(
      { _id: id, sentAt: { $exists: false }, leaseUntil: { $lte: new Date(now) } },
      {
        $set: {
          leaseToken,
          leaseUntil: new Date(now + 2 * MINUTE),
          expiresAt: new Date(now + DELIVERY_RETENTION),
        },
      },
      { upsert: true },
    );
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) return;
    throw error;
  }

  const timeLabel = formatTime.format(new Date(peak.time));
  const response = await postEmbed(settings.webhook, {
    title: "Heavy rain forecast for Colombo",
    description: `DWD ICON forecasts **${peak.precipitation} mm** of precipitation in the hour ending **${timeLabel}** (Sri Lanka time).`,
    color: 0x1eb9d6,
    footer: { text: "WeatherCast Colombo · DWD ICON via Open-Meteo" },
  });
  if (!response.ok) {
    console.warn(`[discord] Discord returned HTTP ${response.status}. The scheduler will check again.`);
    return;
  }
  await deliveries.updateOne({ _id: id, leaseToken }, { $set: { sentAt: new Date() } });
  console.info(`[discord] Sent rain forecast for ${timeLabel} (Colombo time).`);
}

export function startDiscordAlerts() {
  const value = process.env.DISCORD_WEBHOOK_URL?.trim();
  const hourly = process.env.DISCORD_HOURLY_ENABLED?.trim().toLowerCase() !== "false";
  const rain = process.env.DISCORD_RAIN_ALERTS_ENABLED?.trim().toLowerCase() === "true";
  if (running || !value || (!hourly && !rain)) return;
  if (!process.env.MONGODB_URI?.trim()) {
    console.warn("[discord] Set MONGODB_URI to enable alert delivery tracking.");
    return;
  }

  let webhook: Webhook;
  try {
    webhook = readWebhook(value);
  } catch {
    console.warn("[discord] Check the channel webhook URL.");
    return;
  }

  running = true;
  if (hourly) {
    async function tickHourly() {
      let nextCheck = Date.now() + MINUTE;
      try {
        nextCheck = await checkHourlyForecast(webhook);
      } catch {
        console.warn("[discord] Hourly forecast check or delivery failed.");
      } finally {
        setTimeout(tickHourly, Math.max(1_000, nextCheck - Date.now())).unref();
      }
    }
    setTimeout(tickHourly, 3_000).unref();
  }

  if (rain) {
    let settings: RainAlertSettings;
    try {
      settings = readRainAlertSettings(webhook);
    } catch {
      console.warn("[discord] Check the rain alert settings.");
      return;
    }
    async function tickRain() {
      try {
        await checkRainAlert(settings);
      } catch {
        console.warn("[discord] Rain alert check or delivery failed.");
      } finally {
        setTimeout(tickRain, settings.interval).unref();
      }
    }
    setTimeout(tickRain, 3_000).unref();
  }
}
