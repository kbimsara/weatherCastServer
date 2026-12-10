import type { Forecast, WeatherValue } from "./weather-types";
import { createWeatherStore, WeatherUpstreamError } from "./weather-store";

export { WeatherUpstreamError } from "./weather-store";

export const COLOMBO = {
  name: "Colombo",
  country: "Sri Lanka",
  latitude: 6.9271,
  longitude: 79.8612,
  timezone: "Asia/Colombo",
};

export const FORECAST_HOURS = 24;
export const COLOMBO_OFFSET = "+05:30";

const HOUR_MS = 60 * 60 * 1000;
export const COLOMBO_OFFSET_MS = 5.5 * HOUR_MS;
const SOURCE = {
  name: "Open-Meteo",
  model: "DWD ICON Global",
  url: "https://open-meteo.com/en/docs/dwd-api",
};
const HOURLY_VARIABLES = "temperature_2m,precipitation,relative_humidity_2m,wind_speed_10m,"
  + "weather_code,wind_direction_10m,surface_pressure";
const CURRENT_VARIABLES =
  HOURLY_VARIABLES + ",apparent_temperature,is_day";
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

type ForecastSnapshot = Omit<Forecast, "mapTimes">;

async function fetchForecast(): Promise<ForecastSnapshot> {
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
    hourly: hourly.time.map((time, index) => ({
      time: colomboTime(time),
      temperature: atIndex(hourly.temperature_2m, index),
      precipitation: atIndex(hourly.precipitation, index),
      humidity: atIndex(hourly.relative_humidity_2m, index),
      windSpeed: atIndex(hourly.wind_speed_10m, index),
      windDirection: atIndex(hourly.wind_direction_10m, index),
      pressure: atIndex(hourly.surface_pressure, index),
      weatherCode: atIndex(hourly.weather_code, index),
    })),
    daily: daily.time.map((date, index) => ({
      date,
      temperatureMax: atIndex(daily.temperature_2m_max, index),
      temperatureMin: atIndex(daily.temperature_2m_min, index),
      precipitation: atIndex(daily.precipitation_sum, index),
      weatherCode: atIndex(daily.weather_code, index),
    })),
  };
}

const forecastStore = createWeatherStore("colombo-forecast", fetchForecast);

export const startForecastRefresh = forecastStore.start;

export async function getForecast(): Promise<Forecast> {
  const snapshot = await forecastStore.get();
  const colomboHour = Math.floor((Date.now() + COLOMBO_OFFSET_MS) / HOUR_MS) * HOUR_MS;
  const from = new Date(colomboHour).toISOString().slice(0, 16);
  const until = new Date(colomboHour + FORECAST_HOURS * HOUR_MS).toISOString().slice(0, 16);
  const hourly = snapshot.hourly.filter(({ time }) => {
    const slot = time.slice(0, 16);
    return slot >= from && slot < until;
  });

  return {
    ...snapshot,
    hourly,
    daily: snapshot.daily.filter(({ date }) => date >= from.slice(0, 10)),
    mapTimes: hourly.map(({ time }) => time),
  };
}
