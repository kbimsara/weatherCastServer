import { randomUUID } from "node:crypto";
import { MongoServerError } from "mongodb";
import { getMongoDatabase } from "@/lib/mongodb";
import { getForecast } from "@/lib/weather";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ALERT_RETENTION = 7 * 24 * HOUR;
const formatTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Colombo",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
});

type DiscordSettings = {
  webhook: URL;
  webhookId: string;
  threshold: number;
  lookaheadHours: number;
  interval: number;
};

type AlertDelivery = {
  _id: string;
  leaseToken: string;
  leaseUntil: Date;
  expiresAt: Date;
  sentAt?: Date;
};

let running = false;

function setting(input: string | undefined, fallback: number, min: number, max: number) {
  const value = input?.trim() ? Number(input) : fallback;
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error("Discord threshold, lookahead, or interval is out of range.");
  }
  return value;
}

function readSettings(value: string): DiscordSettings {
  const webhook = new URL(value);
  const path = /^\/api\/(?:v\d+\/)?webhooks\/(\d+)\/[\w-]+\/?$/.exec(webhook.pathname);
  if (webhook.origin !== "https://discord.com" || !path || webhook.username || webhook.password) {
    throw new Error("Use a Discord channel webhook URL.");
  }
  webhook.hash = "";
  webhook.searchParams.set("wait", "true");
  return {
    webhook,
    webhookId: path[1],
    threshold: setting(process.env.DISCORD_RAIN_THRESHOLD_MM, 10, 0.1, 300),
    lookaheadHours: setting(process.env.DISCORD_LOOKAHEAD_HOURS, 6, 1, 23),
    interval: setting(process.env.DISCORD_CHECK_INTERVAL_MINUTES, 30, 5, 120) * MINUTE,
  };
}

async function checkForecast(settings: DiscordSettings) {
  const forecast = await getForecast();
  const now = Date.now();
  if (now - Date.parse(forecast.fetchedAt) > 30 * MINUTE) return;

  const end = now + settings.lookaheadHours * HOUR;
  const peak = forecast.hourly.reduce<(typeof forecast.hourly)[number] | null>((strongest, hour) => {
    const time = Date.parse(hour.time);
    if (time <= now || time > end || hour.precipitation === null || hour.precipitation < settings.threshold) {
      return strongest;
    }
    return strongest && (strongest.precipitation ?? 0) >= hour.precipitation ? strongest : hour;
  }, null);
  if (!peak) return;

  const database = getMongoDatabase();
  if (!database) return;
  const deliveries = database.collection<AlertDelivery>("discord_rain_alerts");
  await deliveries.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  const id = `${settings.webhookId}:${peak.time.slice(0, 10)}`;
  const leaseToken = randomUUID();
  try {
    await deliveries.updateOne(
      { _id: id, sentAt: { $exists: false }, leaseUntil: { $lte: new Date(now) } },
      {
        $set: {
          leaseToken,
          leaseUntil: new Date(now + 2 * MINUTE),
          expiresAt: new Date(now + ALERT_RETENTION),
        },
      },
      { upsert: true },
    );
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) return;
    throw error;
  }

  const timeLabel = formatTime.format(new Date(peak.time));
  const response = await fetch(settings.webhook, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      username: "WeatherCast Colombo",
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title: "Heavy rain forecast for Colombo",
          description: `DWD ICON forecasts **${peak.precipitation} mm** of precipitation in the hour ending **${timeLabel}** (Sri Lanka time).`,
          color: 0x1eb9d6,
          footer: { text: "WeatherCast Colombo · DWD ICON via Open-Meteo" },
        },
      ],
    }),
  });
  void response.body?.cancel().catch(() => {});
  if (!response.ok) {
    console.warn(`[discord] Discord returned HTTP ${response.status}. The scheduler will check again.`);
    return;
  }
  await deliveries.updateOne({ _id: id, leaseToken }, { $set: { sentAt: new Date() } });
  console.info(`[discord] Sent rain forecast for ${timeLabel} (Colombo time).`);
}

export function startDiscordAlerts() {
  const value = process.env.DISCORD_WEBHOOK_URL?.trim();
  if (running || !value) return;
  if (!process.env.MONGODB_URI?.trim()) {
    console.warn("[discord] Set MONGODB_URI to enable alert delivery tracking.");
    return;
  }

  let settings: DiscordSettings;
  try {
    settings = readSettings(value);
  } catch {
    console.warn("[discord] Check the channel webhook URL and alert settings.");
    return;
  }

  running = true;
  async function tick() {
    try {
      await checkForecast(settings);
    } catch {
      console.warn("[discord] Forecast check or delivery failed. The scheduler will check again.");
    } finally {
      setTimeout(tick, settings.interval).unref();
    }
  }
  setTimeout(tick, 3_000).unref();
}
