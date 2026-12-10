import { createHash } from "node:crypto";
import type { Collection } from "mongodb";
import { getMongoDatabase } from "@/lib/mongodb";

type ForecastFrame = { at: string; png: Buffer };
type VisionSettings = { apiKey: string; model: string; dailyLimit: number };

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

const CACHE_TTL_MS = 48 * 60 * 60 * 1_000;
const DAILY_LIMIT = 20;
const START_INTERVAL_MS = 10_000;
const DAY_MS = 86_400_000;
const memoryCache = new Map<string, AnalysisRecord>();
const pending = new Map<string, Promise<ImageAnalysis>>();
let atlasCollection: Promise<Collection<AnalysisRecord>> | undefined;
let atlasRetryAt = 0;
let activeGeneration = false;
let nextStartAt = 0;
let usageDay = -1;
let dailyStarts = 0;

export class VisionError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfter?: number) {
    super(message);
  }
}

export function getVisionSettings(): VisionSettings | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const limit = Number(process.env.GEMINI_DAILY_LIMIT?.trim() || DAILY_LIMIT);
  const dailyLimit = Number.isSafeInteger(limit) && limit >= 0 ? limit : DAILY_LIMIT;

  if (!apiKey || dailyLimit === 0) return null;
  return {
    apiKey,
    dailyLimit,
    model: process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite",
  };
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

function takeGenerationSlot(dailyLimit: number) {
  const now = Date.now();
  const day = Math.floor(now / DAY_MS);
  if (day !== usageDay) {
    usageDay = day;
    dailyStarts = 0;
  }
  if (dailyStarts >= dailyLimit) {
    const secondsToReset = Math.ceil(((day + 1) * DAY_MS - now) / 1_000);
    throw new VisionError("Today's image analysis limit has been reached. Try again after 05:30 Sri Lanka time.", 429, secondsToReset);
  }
  if (activeGeneration || now < nextStartAt) {
    const retryAfter = Math.max(5, Math.ceil((nextStartAt - now) / 1_000));
    throw new VisionError("Image analysis is busy. Try again shortly.", 429, retryAfter);
  }

  dailyStarts += 1;
  nextStartAt = now + START_INTERVAL_MS;
  activeGeneration = true;
}

async function requestAnalysis(
  frame: ForecastFrame,
  prompt: string,
  settings: VisionSettings,
) {
  takeGenerationSlot(settings.dailyLimit);
  try {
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
        nextStartAt = Math.max(nextStartAt, Date.now() + 60_000);
        throw new VisionError("Gemini's usage limit has been reached. Try again in a minute.", 429, 60);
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

    return { analysis, model: settings.model, at: frame.at, createdAt: new Date().toISOString() };
  } finally {
    activeGeneration = false;
  }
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
  const prompt = [
    `Interpret the attached ICON Global precipitation forecast map valid at ${frame.at} Sri Lanka time.`,
    "Use the marked location and map legend to describe the expected rainfall near Colombo and where more intense precipitation is visible nearby.",
    "If rainfall near Colombo is absent or the image is ambiguous, say so. Describe this one model prediction and its uncertainty.",
    "Do not infer movement, measured rainfall, official watches, or street-level conditions from a single forecast frame.",
    "Write one concise paragraph in plain English, under 95 words.",
  ].join(" ");
  // Hash the exact image and prompt so an updated map can never reuse an older analysis.
  const key = createHash("sha256").update(settings.model).update("\0").update(prompt).update("\0").update(frame.png).digest("hex");
  const stored = memoryCache.get(key);
  if (stored && stored.expiresAt.getTime() > Date.now()) return Promise.resolve(stored.result);

  const existing = pending.get(key);
  if (existing) return existing;

  const work = loadOrGenerate(key, frame, prompt, settings).finally(() => pending.delete(key));
  pending.set(key, work);
  return work;
}
