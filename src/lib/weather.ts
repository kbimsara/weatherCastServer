import type { Forecast, WeatherValue } from "./weather-types";

export const COLOMBO = {
  name: "Colombo",
  country: "Sri Lanka",
  latitude: 6.9271,
  longitude: 79.8612,
  timezone: "Asia/Colombo",
};

export const FORECAST_HOURS = 24;
export const COLOMBO_OFFSET = "+05:30";

const SOURCE = {
  name: "Open-Meteo",
  model: "DWD ICON Global",
  url: "https://open-meteo.com/en/docs/dwd-api",
};
const FORECAST_CACHE_MS = 10 * 60 * 1000;
const RETRY_MS = 60 * 1000;

const HOURLY_VARIABLES =
  "temperature_2m,precipitation,relative_humidity_2m,wind_speed_10m,weather_code";
const CURRENT_VARIABLES =
  HOURLY_VARIABLES + ",apparent_temperature,wind_direction_10m,surface_pressure,is_day";
const DAILY_VARIABLES = "temperature_2m_max,temperature_2m_min,precipitation_sum,weather_code";
const LOCAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

type OpenMeteoSeries = {
  time: string[];
} & Record<string, unknown>;

type OpenMeteoForecast = {
  current: { time: string } & Record<string, unknown>;
  hourly: OpenMeteoSeries;
  daily: OpenMeteoSeries;
};

export class WeatherUpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WeatherUpstreamError";
  }
}

export async function fetchOpenMeteo<T>(params: Record<string, string>): Promise<T> {
  const apiKey = process.env.OPEN_METEO_API_KEY?.trim();
  const origin = apiKey ? "https://customer-api.open-meteo.com" : "https://api.open-meteo.com";
  const url = new URL("/v1/forecast", origin);
  url.search = new URLSearchParams({
    ...params,
    models: "dwd_icon_global",
    timezone: COLOMBO.timezone,
    ...(apiKey ? { apikey: apiKey } : {}),
  }).toString();

  try {
    const response = await fetch(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(12_000),
    });

    if (!response.ok) {
      throw new WeatherUpstreamError(`Open-Meteo returned HTTP ${response.status}.`);
    }
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof WeatherUpstreamError) {
      throw error;
    }
    throw new WeatherUpstreamError("Could not reach Open-Meteo.");
  }
}

// Share in-flight requests and briefly hold failures to respect provider quotas.
export function cacheWeatherFor<T>(load: () => Promise<T>, ttl: number, staleFor = 0): () => Promise<T> {
  let cached: { value: T; loadedAt: number } | undefined;
  let pending: Promise<T> | undefined;
  let failed: { error: unknown; retryAfter: number } | undefined;

  return async () => {
    const now = Date.now();
    if (cached && now - cached.loadedAt < ttl) {
      return cached.value;
    }
    if (failed && now < failed.retryAfter) {
      if (cached && now - cached.loadedAt < ttl + staleFor) {
        return cached.value;
      }
      throw failed.error;
    }
    pending ??= load()
      .then((value) => {
        cached = { value, loadedAt: Date.now() };
        failed = undefined;
        return value;
      })
      .catch((error: unknown) => {
        failed = { error, retryAfter: Date.now() + RETRY_MS };
        if (cached && Date.now() - cached.loadedAt < ttl + staleFor) {
          return cached.value;
        }
        throw error;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
}

export function weatherValue(value: unknown): WeatherValue {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

const atIndex = (value: unknown, index: number) => weatherValue(Array.isArray(value) ? value[index] : null);

function colomboTime(time: string): string {
  if (!LOCAL_TIME.test(time)) {
    throw new WeatherUpstreamError("Open-Meteo returned an invalid forecast time.");
  }
  return `${time}:00${COLOMBO_OFFSET}`;
}

async function fetchForecast(): Promise<Forecast> {
  const data = await fetchOpenMeteo<OpenMeteoForecast>({
    latitude: String(COLOMBO.latitude),
    longitude: String(COLOMBO.longitude),
    current: CURRENT_VARIABLES,
    hourly: HOURLY_VARIABLES,
    daily: DAILY_VARIABLES,
    forecast_days: "7",
  });

  if (
    typeof data?.current?.time !== "string" ||
    !Array.isArray(data.hourly?.time) ||
    !Array.isArray(data.daily?.time)
  ) {
    throw new WeatherUpstreamError("Open-Meteo returned an incomplete Colombo forecast.");
  }

  const { current, hourly, daily } = data;
  const thisHour = `${current.time.slice(0, 13)}:00`;
  const start = hourly.time.findIndex((time) => time === thisHour);
  if (start === -1 || hourly.time.length < start + FORECAST_HOURS || daily.time.length < 1) {
    throw new WeatherUpstreamError("Open-Meteo returned an incomplete Colombo forecast.");
  }

  const nextHours = hourly.time.slice(start, start + FORECAST_HOURS).map((time, offset) => {
    const index = start + offset;
    return {
      time: colomboTime(time),
      temperature: atIndex(hourly.temperature_2m, index),
      precipitation: atIndex(hourly.precipitation, index),
      humidity: atIndex(hourly.relative_humidity_2m, index),
      windSpeed: atIndex(hourly.wind_speed_10m, index),
      weatherCode: atIndex(hourly.weather_code, index),
    };
  });
  const isDay = weatherValue(current.is_day);

  return {
    location: COLOMBO,
    source: SOURCE,
    fetchedAt: new Date().toISOString(),
    current: {
      time: colomboTime(current.time),
      temperature: weatherValue(current.temperature_2m),
      apparentTemperature: weatherValue(current.apparent_temperature),
      precipitation: weatherValue(current.precipitation),
      humidity: weatherValue(current.relative_humidity_2m),
      windSpeed: weatherValue(current.wind_speed_10m),
      windDirection: weatherValue(current.wind_direction_10m),
      pressure: weatherValue(current.surface_pressure),
      weatherCode: weatherValue(current.weather_code),
      isDay: isDay === null ? null : isDay === 1,
    },
    hourly: nextHours,
    daily: daily.time.map((date, index) => ({
      date,
      temperatureMax: atIndex(daily.temperature_2m_max, index),
      temperatureMin: atIndex(daily.temperature_2m_min, index),
      precipitation: atIndex(daily.precipitation_sum, index),
      weatherCode: atIndex(daily.weather_code, index),
    })),
    mapTimes: nextHours.map((hour) => hour.time),
  };
}

export const getForecast = cacheWeatherFor(fetchForecast, FORECAST_CACHE_MS, 2 * 60 * 60 * 1000);
