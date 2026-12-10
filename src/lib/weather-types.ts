export type WeatherValue = number | null;

export type HourlyWeather = {
  time: string;
  temperature: WeatherValue;
  precipitation: WeatherValue;
  humidity: WeatherValue;
  windSpeed: WeatherValue;
  windDirection?: WeatherValue;
  pressure?: WeatherValue;
  weatherCode: WeatherValue;
};

export type CurrentWeather = HourlyWeather & {
  apparentTemperature: WeatherValue;
  windDirection: WeatherValue;
  pressure: WeatherValue;
  isDay: boolean | null;
};

export type DailyWeather = {
  date: string;
  temperatureMax: WeatherValue;
  temperatureMin: WeatherValue;
  precipitation: WeatherValue;
  weatherCode: WeatherValue;
};

export type Forecast = {
  location: {
    name: string;
    country: string;
    latitude: number;
    longitude: number;
    timezone: string;
  };
  source: {
    name: string;
    model: string;
    url: string;
  };
  fetchedAt: string;
  current: CurrentWeather;
  hourly: HourlyWeather[];
  daily: DailyWeather[];
  mapTimes: string[];
};

export const RAIN_BANDS = [
  { threshold: 0.1, color: "#34b8cb" },
  { threshold: 0.5, color: "#3d9eeb" },
  { threshold: 1, color: "#7c67f0" },
  { threshold: 2.5, color: "#bd63dd" },
  { threshold: 5, color: "#f28bb9" },
  { threshold: 10, color: "#ffb26c" },
  { threshold: 25, color: "#ffe18c" },
] as const;
