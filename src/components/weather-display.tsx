import { Cloud, CloudDrizzle, CloudFog, CloudLightning, CloudMoon, CloudRain, CloudSun, Moon, Sun } from "lucide-react";

const timezone = "Asia/Colombo";
const clock = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const day = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, weekday: "short" });
const date = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, weekday: "short", day: "numeric", month: "short" });
const numbers = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 1 });

export function localTime(value: string) {
  return clock.format(new Date(value));
}

export function localDate(value: string) {
  return date.format(new Date(value));
}

export function localDay(value: string) {
  return day.format(new Date(`${value.slice(0, 10)}T12:00:00+05:30`));
}

export function displayValue(value: number | null | undefined) {
  return value == null ? "—" : numbers.format(value);
}

export function direction(value: number | null | undefined) {
  if (value == null) return "";
  const directions = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  return directions[((Math.round(value / 45) % 8) + 8) % 8];
}

export function weatherCondition(code: number | null | undefined, isDay: boolean | null = true) {
  if (code === 0) return { label: "Clear skies", Icon: isDay === false ? Moon : Sun };
  if (code === 1 || code === 2) return { label: "Partly cloudy", Icon: isDay === false ? CloudMoon : CloudSun };
  if (code === 3) return { label: "Overcast", Icon: Cloud };
  if (code === 45 || code === 48) return { label: "Fog", Icon: CloudFog };
  if (code != null && code >= 51 && code <= 57) return { label: "Drizzle", Icon: CloudDrizzle };
  if (code != null && ((code >= 61 && code <= 67) || (code >= 80 && code <= 82))) return { label: "Rain", Icon: CloudRain };
  if (code != null && code >= 95) return { label: "Thunderstorms", Icon: CloudLightning };
  return { label: code == null ? "Conditions unavailable" : "Cloudy", Icon: Cloud };
}
