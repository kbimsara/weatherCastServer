import { createHash } from "node:crypto";
import { once } from "node:events";
import type { Collection } from "mongodb";
import sharp from "sharp";
import { getMongoDatabase } from "@/lib/mongodb";
import { discoverOllamaModel, type OllamaCapability, parseOllamaBaseUrl } from "@/lib/ollama";

type ForecastFrame = { at: string; png: Buffer; colomboPrecipitation?: number | null };
type GeminiSettings = { provider: "gemini"; apiKey: string; model: string; dailyLimit: number };
type OllamaSettings = { provider: "ollama"; chatUrl: URL; model: string; timeoutMs: number };
type VisionSettings = GeminiSettings | OllamaSettings;
type ProviderConfiguration<Settings extends VisionSettings> = { provider: Settings["provider"] } & (
  | { settings: Settings }
  | { settings: null; message: string }
);
type VisionConfiguration = ProviderConfiguration<VisionSettings> | { provider: null; settings: null; message: string };

type ImageAnalysis = {
  analysis: string;
  model: string;
  at: string;
  createdAt: string;
};

type AnalysisRecord = { _id: string; result: ImageAnalysis; expiresAt: Date };

type GeminiResponse = {
  candidates?: Array<{
    finishReason?: string;
    content?: { parts?: Array<{ text?: string; thought?: boolean }> };
  }>;
};

type OllamaResponse = {
  done?: boolean;
  done_reason?: string;
  message?: { content?: string };
};

type OllamaTextOptions = { model?: string; format?: Record<string, unknown>; timeoutMs?: number };
type OllamaCompletionOptions = { image?: Buffer; format?: Record<string, unknown>; signal?: AbortSignal };

type GenerationGate = {
  active: boolean;
  nextStartAt: number;
  usageDay: number;
  dailyStarts: number;
};

const CACHE_TTL_MS = 48 * 60 * 60 * 1_000;
const DAILY_LIMIT = 20;
const OLLAMA_TIMEOUT_MS = 120_000;
const START_INTERVAL_MS = 10_000;
const DAY_MS = 86_400_000;
const OLLAMA_MAP_PROMPT = [
  "This is a precipitation forecast map for western Sri Lanka.",
  "Bright cyan, blue, purple, orange, and yellow patches show precipitation. Ignore the legend at the bottom, and treat the dark land and ocean as background.",
  "Select where patches appear: inland, offshore, both, none, or unclear.",
].join(" ");
const RAIN_PATTERN_TEXT = new Map([
  ["inland", "The map suggests precipitation mainly over land."],
  ["offshore", "The map suggests precipitation mainly offshore."],
  ["both", "The map suggests precipitation over land and offshore."],
  ["none", "The map suggests no distinct bands of precipitation in the area shown."],
  ["unclear", "The regional precipitation pattern is unclear in this frame."],
]);
const RAIN_PATTERN_FORMAT = {
  type: "object",
  properties: { pattern: { type: "string", enum: [...RAIN_PATTERN_TEXT.keys()] } },
  required: ["pattern"],
};
const memoryCache = new Map<string, AnalysisRecord>();
const pending = new Map<string, Promise<ImageAnalysis>>();
let atlasCollection: Promise<Collection<AnalysisRecord>> | undefined;
let atlasRetryAt = 0;

const visionState = globalThis as typeof globalThis & { weatherCastGenerationGate?: GenerationGate };
const generationGate = visionState.weatherCastGenerationGate ??= {
  active: false, nextStartAt: 0, usageDay: -1, dailyStarts: 0,
};

export class VisionError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfter?: number) {
    super(message);
  }
}

function getGeminiConfiguration(): VisionConfiguration {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const limit = Number(process.env.GEMINI_DAILY_LIMIT?.trim() || DAILY_LIMIT);
  const dailyLimit = Number.isSafeInteger(limit) && limit >= 0 ? limit : DAILY_LIMIT;

  if (!apiKey || dailyLimit === 0) {
    const message = dailyLimit === 0
      ? "Gemini image analysis is disabled by GEMINI_DAILY_LIMIT."
      : "Gemini image analysis requires GEMINI_API_KEY on the server.";
    return { provider: "gemini", settings: null, message };
  }
  return {
    provider: "gemini",
    settings: {
      provider: "gemini",
      apiKey,
      dailyLimit,
      model: process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite",
    },
  };
}

async function getOllamaConfiguration(capability: OllamaCapability, modelOverride?: string): Promise<ProviderConfiguration<OllamaSettings>> {
  const configuredUrl = process.env.OLLAMA_BASE_URL?.trim();
  if (!configuredUrl) {
    return { provider: "ollama", settings: null, message: "Ollama image analysis requires OLLAMA_BASE_URL on the server." };
  }

  const baseUrl = parseOllamaBaseUrl(configuredUrl);
  if (!baseUrl) {
    return { provider: "ollama", settings: null, message: "Set OLLAMA_BASE_URL to an HTTP or HTTPS base URL without credentials, query parameters, or a fragment." };
  }

  const timeoutMs = Number(process.env.OLLAMA_TIMEOUT_MS?.trim() || OLLAMA_TIMEOUT_MS);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    return { provider: "ollama", settings: null, message: "Set OLLAMA_TIMEOUT_MS to a positive timeout in milliseconds." };
  }

  let model = modelOverride?.trim() || process.env.OLLAMA_MODEL?.trim();
  if (!model) {
    const discovery = await discoverOllamaModel(baseUrl, capability);
    if (discovery.model === undefined) return { provider: "ollama", settings: null, message: discovery.message };
    model = discovery.model;
  }

  const chatUrl = new URL("api/chat", baseUrl);
  return { provider: "ollama", settings: { provider: "ollama", chatUrl, model, timeoutMs } };
}

export async function getVisionConfiguration(): Promise<VisionConfiguration> {
  const provider = process.env.VISION_PROVIDER?.trim().toLowerCase() || "gemini";
  if (provider === "gemini") return getGeminiConfiguration();
  if (provider === "ollama") return getOllamaConfiguration("vision");
  return { provider: null, settings: null, message: "Set VISION_PROVIDER to ollama or gemini on the server." };
}

async function getAnalysisCollection() {
  if (Date.now() < atlasRetryAt) return null;
  if (atlasCollection) return atlasCollection;

  const collection = getMongoDatabase()?.collection<AnalysisRecord>("image_analyses");
  if (!collection) return null;

  atlasCollection = collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
    .then(() => collection)
    .catch((error: unknown) => {
      atlasCollection = undefined;
      throw error;
    });
  return atlasCollection;
}

function atlasUnavailable() {
  if (Date.now() < atlasRetryAt) return;
  atlasRetryAt = Date.now() + 60_000;
  console.warn("MongoDB analysis cache is unavailable. Using the local cache for 60 seconds.");
}

function remember(record: AnalysisRecord) {
  memoryCache.set(record._id, record);
  if (memoryCache.size > 256) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey !== undefined) memoryCache.delete(oldestKey);
  }
  return record.result;
}

function takeGenerationSlot(settings: VisionSettings) {
  const now = Date.now();
  const day = Math.floor(now / DAY_MS);
  if (day !== generationGate.usageDay) {
    generationGate.usageDay = day;
    generationGate.dailyStarts = 0;
  }
  if (settings.provider === "gemini" && generationGate.dailyStarts >= settings.dailyLimit) {
    const secondsToReset = Math.ceil(((day + 1) * DAY_MS - now) / 1_000);
    throw new VisionError("Today's image analysis limit has been reached. Try again after 05:30 Sri Lanka time.", 429, secondsToReset);
  }
  if (generationGate.active || now < generationGate.nextStartAt) {
    const retryAfter = Math.max(5, Math.ceil((generationGate.nextStartAt - now) / 1_000));
    throw new VisionError("Forecast analysis is busy. Try again shortly.", 429, retryAfter);
  }

  if (settings.provider === "gemini") generationGate.dailyStarts += 1;
  generationGate.nextStartAt = now + START_INTERVAL_MS;
  generationGate.active = true;
}

async function withGenerationSlot(settings: VisionSettings, generate: () => Promise<string>) {
  takeGenerationSlot(settings);
  try {
    return await generate();
  } finally {
    generationGate.active = false;
  }
}

async function requestGeminiAnalysis(
  frame: ForecastFrame,
  prompt: string,
  settings: GeminiSettings,
) {
  const model = encodeURIComponent(settings.model);
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    cache: "no-store",
    headers: { "content-type": "application/json", "x-goog-api-key": settings.apiKey },
    signal: AbortSignal.timeout(25_000),
    body: JSON.stringify({
      contents: [{ parts: [
        { text: prompt },
        { inlineData: { mimeType: "image/png", data: frame.png.toString("base64") } },
      ] }],
      generationConfig: { maxOutputTokens: 768, temperature: 0.2 },
    }),
  });

  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 429) {
      generationGate.nextStartAt = Math.max(generationGate.nextStartAt, Date.now() + 60_000);
      throw new VisionError("Gemini's usage limit has been reached. Try again in a minute.", 429, 60);
    }
    if (response.status === 401 || response.status === 403) {
      throw new VisionError("Gemini rejected the server API key or its permissions.", 502);
    }
    console.warn(`Gemini image analysis returned HTTP ${response.status}.`);
    throw new VisionError("Gemini could not analyze this frame. Try again later.", 502);
  }

  const body: GeminiResponse = await response.json();
  const candidate = body.candidates?.[0];
  const analysis = candidate?.content?.parts
    ?.flatMap((part) => !part.thought && typeof part.text === "string" ? [part.text] : [])
    .join("")
    .trim();
  if (candidate?.finishReason !== "STOP" || !analysis) {
    throw new VisionError("Gemini returned an incomplete analysis. Try again later.", 502);
  }
  return analysis;
}

async function requestOllamaCompletion(
  prompt: string,
  settings: OllamaSettings,
  { image, format, signal }: OllamaCompletionOptions,
) {
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const response = await fetch(settings.chatUrl, {
    method: "POST",
    cache: "no-store",
    redirect: "error",
    headers: { "content-type": "application/json" },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    body: JSON.stringify({
      model: settings.model,
      messages: [{ role: "user", content: prompt, images: image && [image.toString("base64")] }],
      format,
      stream: false,
      think: false,
      keep_alive: process.env.OLLAMA_KEEP_ALIVE?.trim() || undefined,
      options: { num_ctx: 2048, num_predict: image ? 100 : 192, temperature: 0.2 },
    }),
  }).catch((error: unknown) => {
    if (error instanceof Error && error.name === "TimeoutError") throw error;
    throw new VisionError("WeatherCast could not reach Ollama. Check the server address and network connection.", 502);
  });

  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    switch (response.status) {
      case 400:
        throw new VisionError(image
          ? "Ollama rejected the image request. Check that the configured model supports images."
          : "Ollama rejected the text request. Check the configured model.", 502);
      case 401:
      case 403:
        throw new VisionError("Ollama rejected access from the server. Check the Ollama endpoint permissions.", 502);
      case 404:
        throw new VisionError("Ollama could not find the configured model or chat endpoint.", 502);
      case 429:
      case 503:
        throw new VisionError("Ollama is busy. Try again shortly.", response.status, START_INTERVAL_MS / 1_000);
      default:
        console.warn(`Ollama forecast analysis returned HTTP ${response.status}.`);
        throw new VisionError("Ollama could not generate a forecast analysis. Try again later.", 502);
    }
  }

  const body: OllamaResponse | null = await response.json();
  const text = body?.message?.content;
  const analysis = typeof text === "string" ? text.trim() : "";
  if (!body?.done || (body.done_reason && body.done_reason !== "stop") || !analysis) {
    throw new VisionError("Ollama returned an incomplete analysis. Try again later.", 502);
  }
  return analysis;
}

async function requestAnalysis(frame: ForecastFrame, prompt: string, settings: VisionSettings) {
  const analysis = await withGenerationSlot(settings, async () => {
    if (settings.provider === "gemini") return requestGeminiAnalysis(frame, prompt, settings);
    const image = await sharp(frame.png).resize({ width: 384, withoutEnlargement: true }).png().toBuffer();
    const answer = await requestOllamaCompletion(prompt, settings, { image, format: RAIN_PATTERN_FORMAT });
    const { pattern }: { pattern?: unknown } = JSON.parse(answer);
    const caption = typeof pattern === "string" ? RAIN_PATTERN_TEXT.get(pattern) : undefined;
    const local = frame.colomboPrecipitation == null
      ? "The point forecast for Colombo is unavailable for this hour."
      : `The forecast for Colombo is ${frame.colomboPrecipitation} mm of precipitation for the hour ending at the selected time.`;
    return `${local} ${caption ?? RAIN_PATTERN_TEXT.get("unclear")}`;
  });
  return { analysis, model: settings.model, at: frame.at, createdAt: new Date().toISOString() };
}

export async function generateOllamaText(prompt: string, options?: OllamaTextOptions) {
  const timeoutMs = options?.timeoutMs;
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)) {
    throw new VisionError("The Ollama text request has an invalid timeout.", 504);
  }
  const signal = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  const configuration = getOllamaConfiguration("completion", options?.model);
  const config = signal ? await Promise.race([
    configuration,
    once(signal, "abort").then(() => { throw signal.reason; }),
  ]) : await configuration;
  if (!config.settings) throw new VisionError(config.message, 503);
  signal?.throwIfAborted();

  const settings = config.settings;
  const text = await withGenerationSlot(settings, () => requestOllamaCompletion(prompt, settings, { format: options?.format, signal }));
  return { text, model: settings.model };
}

async function loadOrGenerate(
  key: string,
  frame: ForecastFrame,
  prompt: string,
  settings: VisionSettings,
) {
  let collection: Collection<AnalysisRecord> | null = null;
  try {
    collection = await getAnalysisCollection();
    const stored = await collection?.findOne({ _id: key, expiresAt: { $gt: new Date() } });
    if (stored) return remember(stored);
  } catch {
    collection = null;
    atlasUnavailable();
  }

  const result = await requestAnalysis(frame, prompt, settings);
  const record = { _id: key, result, expiresAt: new Date(Date.now() + CACHE_TTL_MS) };
  remember(record);
  try {
    await collection?.replaceOne({ _id: key }, record, { upsert: true });
  } catch {
    atlasUnavailable();
  }
  return result;
}

export function analyzeForecastFrame(
  frame: ForecastFrame,
  settings: VisionSettings,
) {
  const prompt = settings.provider === "ollama" ? OLLAMA_MAP_PROMPT : [
    `Interpret the attached ICON Global precipitation forecast map valid at ${frame.at} Sri Lanka time.`,
    "Use the marked location and map legend to describe the expected rainfall near Colombo and where more intense precipitation is visible nearby.",
    "If rainfall near Colombo is absent or the image is ambiguous, say so. Describe this one model prediction and its uncertainty.",
    "Do not infer movement, measured rainfall, official watches, or street-level conditions from a single forecast frame.",
    "Write one concise paragraph in plain English, under 95 words.",
  ].join(" ");
  const hash = createHash("sha256");
  // Gemini was the only provider before Ollama, so its cache entries use the unprefixed key.
  if (settings.provider === "ollama") {
    hash.update(`${settings.provider}\0${frame.colomboPrecipitation ?? "unavailable"}\0`);
  }
  const key = hash.update(`${settings.model}\0${prompt}\0`)
    .update(frame.png)
    .digest("hex");
  const stored = memoryCache.get(key);
  if (stored && stored.expiresAt.getTime() > Date.now()) return Promise.resolve(stored.result);

  const existing = pending.get(key);
  if (existing) return existing;

  const work = loadOrGenerate(key, frame, prompt, settings).finally(() => pending.delete(key));
  pending.set(key, work);
  return work;
}
