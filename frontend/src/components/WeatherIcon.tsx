"use client";

import {
  Cloud,
  CloudDrizzle,
  CloudFog,
  CloudLightning,
  CloudRain,
  CloudSun,
  Sun,
} from "lucide-react";

interface WeatherIconProps {
  code: number;
  className?: string;
}

export function WeatherIcon({ code, className = "h-5 w-5" }: WeatherIconProps) {
  if (code === 0) {
    return <Sun className={`${className} text-amber-400`} aria-label="Clear sky" />;
  }
  if (code === 1 || code === 2) {
    return <CloudSun className={`${className} text-amber-300`} aria-label="Partly cloudy" />;
  }
  if (code === 3) {
    return <Cloud className={`${className} text-slate-300`} aria-label="Overcast" />;
  }
  if (code === 45 || code === 48) {
    return <CloudFog className={`${className} text-slate-400`} aria-label="Fog" />;
  }
  if (code >= 51 && code <= 55) {
    return <CloudDrizzle className={`${className} text-sky-300`} aria-label="Drizzle" />;
  }
  if ((code >= 61 && code <= 65) || (code >= 80 && code <= 82)) {
    return <CloudRain className={`${className} text-sky-400`} aria-label="Rain" />;
  }
  if (code >= 95) {
    return <CloudLightning className={`${className} text-yellow-400`} aria-label="Thunderstorm" />;
  }
  return <CloudSun className={`${className} text-sky-300`} aria-label="Variable weather" />;
}
