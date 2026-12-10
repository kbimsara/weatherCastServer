import { randomUUID } from "node:crypto";
import { MongoServerError, type Collection } from "mongodb";
import { getMongoDatabase } from "./mongodb";

export const WEATHER_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;
const STORAGE_RETRY_MS = 60 * 1000;

type StoredWeather<T> = {
  _id: string;
  nextRefreshAt: Date;
  refreshId: string;
  snapshot?: T;
};

type WeatherStoreState = {
  lastSaved?: object;
  localNextRefreshAt: number;
  started: boolean;
  pending?: Promise<void>;
};

const weatherState = globalThis as typeof globalThis & { weatherCastStores?: Map<string, WeatherStoreState> };

export class WeatherUpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WeatherUpstreamError";
  }
}

async function claimRefresh<T>(collection: Collection<StoredWeather<T>>, id: string, refreshId: string) {
  // Atlas supplies the clock and updates the next attempt atomically across replicas.
  const claim = () => collection.findOneAndUpdate(
    { _id: id },
    [{
      $replaceWith: {
        $cond: [
          { $lte: [{ $ifNull: ["$nextRefreshAt", new Date(0)] }, "$$NOW"] },
          {
            $mergeObjects: ["$$ROOT", {
              nextRefreshAt: { $add: ["$$NOW", WEATHER_REFRESH_INTERVAL_MS] },
              refreshId,
            }],
          },
          "$$ROOT",
        ],
      },
    }],
    { upsert: true, returnDocument: "after", projection: { nextRefreshAt: 1, refreshId: 1 } },
  );

  try {
    return await claim();
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) {
      return claim();
    }
    throw error;
  }
}

export function createWeatherStore<T extends object>(id: string, load: () => Promise<T>) {
  const collection = () => getMongoDatabase()?.collection<StoredWeather<T>>("weather_snapshots");
  const stores = (weatherState.weatherCastStores ??= new Map());
  const state = stores.get(id) ?? { localNextRefreshAt: 0, started: false };
  stores.set(id, state);
  let pendingSave: { refreshId: string; snapshot: T } | undefined;

  async function savePending(stored: Collection<StoredWeather<T>>) {
    if (!pendingSave) return;
    const { refreshId, snapshot } = pendingSave;
    const result = await stored.updateOne({ _id: id, refreshId }, { $set: { snapshot } });
    if (result.matchedCount) state.lastSaved = snapshot;
    pendingSave = undefined;
  }

  async function refresh(): Promise<number> {
    const stored = collection();
    const refreshId = randomUUID();
    let nextRefreshAt: number;
    if (stored) {
      await savePending(stored);
      const claim = await claimRefresh(stored, id, refreshId);
      if (!claim) throw new Error("MongoDB did not return a refresh claim.");
      nextRefreshAt = claim.nextRefreshAt.getTime();
      if (claim.refreshId !== refreshId) return nextRefreshAt;
    } else {
      const now = Date.now();
      if (state.localNextRefreshAt > now) return state.localNextRefreshAt;
      nextRefreshAt = state.localNextRefreshAt = now + WEATHER_REFRESH_INTERVAL_MS;
    }

    let snapshot: T;
    try {
      snapshot = await load();
    } catch (error) {
      console.error(`Weather refresh failed for ${id}.`, error instanceof WeatherUpstreamError ? error.message : "");
      return nextRefreshAt;
    }

    if (stored) {
      pendingSave = { refreshId, snapshot };
      await savePending(stored);
    } else {
      state.lastSaved = snapshot;
    }
    return nextRefreshAt;
  }

  function start() {
    if (state.started) return;
    state.started = true;

    function scheduleRefresh() {
      state.pending = refresh().catch(() => {
        console.error(`MongoDB weather storage is unavailable for ${id}.`);
        return Date.now() + STORAGE_RETRY_MS;
      }).then((nextRefreshAt) => {
        state.pending = undefined;
        setTimeout(scheduleRefresh, Math.max(1_000, nextRefreshAt - Date.now())).unref();
      });
    }

    scheduleRefresh();
  }

  async function read(): Promise<T | undefined> {
    try {
      const stored = collection();
      if (!stored) return state.lastSaved as T | undefined;
      const document = await stored.findOne({ _id: id }, { projection: { snapshot: 1 } });
      const snapshot = document?.snapshot;
      if (snapshot) state.lastSaved = snapshot;
      return snapshot;
    } catch {
      if (state.lastSaved) return state.lastSaved as T;
      throw new WeatherUpstreamError("Could not read saved weather from MongoDB.");
    }
  }

  async function get(): Promise<T> {
    start();
    const saved = await read();
    if (saved) return saved;

    await state.pending;
    const initial = await read();
    if (initial) return initial;

    throw new WeatherUpstreamError("Saved weather is not yet available.");
  }

  return { get, start };
}
