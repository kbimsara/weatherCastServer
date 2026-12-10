import sharp from "sharp";
import {
  COLOMBO,
  COLOMBO_OFFSET,
  fetchOpenMeteo,
  getForecast,
  weatherValue,
  WeatherUpstreamError,
} from "./weather";
import { MAP_VIEW, SRI_LANKA_BOUNDARIES, SRI_LANKA_COAST } from "./weather-geography";
import { createWeatherStore } from "./weather-store";
import { RAIN_BANDS, type WeatherValue } from "./weather-types";

const { width, plotHeight, height, west, east, south, north } = MAP_VIEW;
const GRID_COLUMNS = 12;
const GRID_ROWS = 8;
const RAIN_WIDTH = 320;
const RAIN_HEIGHT = 164;
const FRAME_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::00)?\+05:30$/;

const palette = RAIN_BANDS.map(({ color, threshold }) => {
  const rgb = Number.parseInt(color.slice(1), 16);
  return { threshold, red: rgb >>> 16, green: (rgb >>> 8) & 255, blue: rgb & 255 };
}).reverse();

type ForecastMap = { png: Buffer; at: string; updatedAt: string };
type RainSeries = { hourly?: { time?: string[]; precipitation?: unknown[] } } | null;
type RainGrid = { byPoint: WeatherValue[][]; times: string[]; updatedAt: string };

export class ForecastFrameNotFoundError extends Error {
  constructor() {
    super("The selected hour is outside the available Colombo forecast.");
    this.name = "ForecastFrameNotFoundError";
  }
}

const mapX = (lon: number) => (lon - west) / (east - west) * width;
const mapY = (lat: number) => (north - lat) / (north - south) * plotHeight;

function cityMarker(name: string, lon: number, lat: number, primary = false) {
  return `<g transform="translate(${mapX(lon).toFixed(1)} ${mapY(lat).toFixed(1)})">
    ${primary ? '<circle r="12" fill="#152728" fill-opacity=".7" stroke="#e5e5b6" stroke-opacity=".68"/>' : ""}
    <circle r="${primary ? 4 : 2.4}" fill="${primary ? "#fff6b4" : "#d1d7c3"}" stroke="#102126" stroke-width="1"/>
    <text x="${primary ? 17 : 7}" y="4" fill="${primary ? "#fffad5" : "#d6e0d5"}"
      stroke="#11272b" stroke-width="3" paint-order="stroke" font-size="${primary ? 15 : 12}"
      font-weight="${primary ? 700 : 500}">${name}</text>
  </g>`;
}

const basemap = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <defs>
    <linearGradient id="water" x2="1" y2="1">
      <stop stop-color="#142b35"/><stop offset="1" stop-color="#0c1d27"/>
    </linearGradient>
    <linearGradient id="land" x2="1" y2="1">
      <stop stop-color="#2a4338"/><stop offset="1" stop-color="#1b322c"/>
    </linearGradient>
    <pattern id="dots" width="8" height="8" patternUnits="userSpaceOnUse">
      <circle cx="2" cy="2" r=".55" fill="#b2d6b8" opacity=".16"/>
    </pattern>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#water)"/>
  <path d="${SRI_LANKA_COAST}" stroke="#172d32" stroke-width="12" fill="url(#land)"/>
  <path d="${SRI_LANKA_COAST}" fill="url(#dots)"/>
</svg>`);

function overlays(time?: string, missing?: boolean) {
  const meridians = [79, 79.5, 80, 80.5, 81, 81.5, 82].map((lon) =>
    `<path d="M ${mapX(lon)} 0V${plotHeight}"/>`).join("");
  const parallels = [6.5, 7, 7.5].map((lat) =>
    `<path d="M0 ${mapY(lat)}H${width}"/>`).join("");
  const scaleBarWidth = mapX(79 + 25 / 110.4) - mapX(79);
  const legend = RAIN_BANDS.map(({ color, threshold }, index) =>
    `<g transform="translate(${540 + 56 * index} 521)">
      <rect width="11" height="8" x="-16" y="-8" rx="2" fill="${color}"/>
      <text fill="#dbe4e0" font-size="10">${threshold}${index === RAIN_BANDS.length - 1 ? "+" : ""}</text>
    </g>`).join("");
  const timeLabel = time ? `${time.slice(0, 10)}  ${time.slice(11, 16)}  SLST` : "Sri Lanka reference map";
  const sourceLabel = time
    ? `DWD ICON Global via Open-Meteo · ${missing ? "Hatched: missing data" : "Interpolated regional grid"}`
    : "Natural Earth coastlines";
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"
    font-family="DejaVu Sans, Arial, sans-serif">
    <g stroke="#c2d9ca" stroke-opacity=".15" stroke-width="1" stroke-dasharray="3 5">
      ${meridians}${parallels}
    </g>
    <path d="${SRI_LANKA_BOUNDARIES}" fill="none" stroke="#bbd2bf" stroke-opacity=".34" stroke-width="1" stroke-linejoin="round"/>
    <path d="${SRI_LANKA_COAST}" fill="none" stroke="#b0c4ae" stroke-opacity=".55" stroke-width="1.25"/>
    <g fill="#bdcfc9" fill-opacity=".6" font-size="11" font-weight="700" letter-spacing="3">
      <text x="144" y="319" text-anchor="middle">INDIAN OCEAN</text>
      <text x="763" y="285" text-anchor="middle">SRI LANKA</text>
    </g>
    ${cityMarker("Kurunegala", 80.3647, 7.4863)}
    ${cityMarker("Negombo", 79.8355, 7.2083)}
    ${cityMarker("Kandy", 80.635, 7.2906)}
    ${cityMarker("Ratnapura", 80.4018, 6.7056)}
    ${cityMarker("Galle", 80.217, 6.0535)}
    ${cityMarker("Colombo", COLOMBO.longitude, COLOMBO.latitude, true)}
    <g transform="translate(920 47)" fill="#c3d8ce" text-anchor="middle">
      <text y="-15" font-size="11" font-weight="700">N</text>
      <path d="M0-9 6 10 0 6-6 10Z" opacity=".9"/>
    </g>
    <g transform="translate(24 ${plotHeight - 22})" fill="#b0c2bd" font-size="10">
      <path d="M0-4V0H${scaleBarWidth.toFixed(1)}V-4" fill="none" stroke="#a2b7af"/>
      <text x="${(scaleBarWidth / 2).toFixed(1)}" y="-10" text-anchor="middle">25 km</text>
    </g>
    <rect y="${plotHeight}" width="${width}" height="${height - plotHeight}" fill="#101d24"/>
    <path d="M0 ${plotHeight + 0.5}H${width}" stroke="#50605e" opacity=".8"/>
    <text x="18" y="511" fill="#edf5f0" font-size="13" font-weight="700">${timeLabel}</text>
    <text x="18" y="528" fill="#acbcb6" font-size="10">${sourceLabel}</text>
    ${time ? '<text x="496" y="521" fill="#bdccc7" font-size="10" text-anchor="end">Preceding hour · mm</text>' + legend : ""}
  </svg>`);
}

async function makeFrame(values: WeatherValue[], time: string) {
  const pixels = Buffer.alloc(RAIN_WIDTH * RAIN_HEIGHT * 4);
  let missing = false;

  for (let y = 0; y < RAIN_HEIGHT; y++) {
    const gridY = y * (GRID_ROWS - 1) / (RAIN_HEIGHT - 1);
    const top = Math.min(Math.floor(gridY), GRID_ROWS - 2);
    const v = gridY - top;

    for (let x = 0; x < RAIN_WIDTH; x++) {
      const gridX = x * (GRID_COLUMNS - 1) / (RAIN_WIDTH - 1);
      const left = Math.min(Math.floor(gridX), GRID_COLUMNS - 2);
      const u = gridX - left;
      const i = top * GRID_COLUMNS + left;
      const a = values[i];
      const b = values[i + 1];
      const c = values[i + GRID_COLUMNS];
      const d = values[i + GRID_COLUMNS + 1];
      const pixel = (y * RAIN_WIDTH + x) * 4;
      if (a == null || b == null || c == null || d == null) {
        missing = true;
        if ((x + y) % 7 === 0) {
          pixels.set([187, 192, 182, 126], pixel);
        }
        continue;
      }
      const rate = (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
      const band = palette.find(({ threshold }) => rate >= threshold);
      if (band) {
        pixels[pixel] = band.red;
        pixels[pixel + 1] = band.green;
        pixels[pixel + 2] = band.blue;
        pixels[pixel + 3] = 208;
      }
    }
  }

  const rain = await sharp(pixels, {
    raw: { width: RAIN_WIDTH, height: RAIN_HEIGHT, channels: 4 },
  }).resize(width, plotHeight, { kernel: "nearest" }).png().toBuffer();

  return sharp(basemap)
    .composite([{ input: rain, top: 0, left: 0 }, { input: overlays(time, missing) }])
    .png()
    .toBuffer();
}

async function fetchRainGrid(): Promise<RainGrid> {
  const latitude: string[] = [];
  const longitude: string[] = [];
  for (let row = 0; row < GRID_ROWS; row++) {
    for (let column = 0; column < GRID_COLUMNS; column++) {
      latitude.push((north - row * (north - south) / (GRID_ROWS - 1)).toFixed(3));
      longitude.push((west + column * (east - west) / (GRID_COLUMNS - 1)).toFixed(3));
    }
  }

  const samples = await fetchOpenMeteo<RainSeries[]>({
    latitude: latitude.join(","),
    longitude: longitude.join(","),
    hourly: "precipitation",
    cell_selection: "nearest",
    past_days: "1",
    forecast_days: "3",
  });
  const first = samples?.[0]?.hourly?.time;
  if (!Array.isArray(samples) || samples.length !== latitude.length || !Array.isArray(first) || !first.length) {
    throw new WeatherUpstreamError("Open-Meteo returned an incomplete precipitation grid.");
  }
  const byPoint = samples.map((sample) => {
    const hourly = sample?.hourly;
    if (
      !Array.isArray(hourly?.time) ||
      !Array.isArray(hourly?.precipitation) ||
      hourly.time.length !== first.length ||
      hourly.time.some((time, index) => time !== first[index]) ||
      hourly.precipitation.length !== first.length
    ) {
      throw new WeatherUpstreamError("Open-Meteo returned an incomplete precipitation grid.");
    }
    return hourly.precipitation.map(weatherValue);
  });

  return {
    byPoint,
    times: first,
    updatedAt: new Date().toISOString(),
  };
}

const gridStore = createWeatherStore("regional-rain-grid", fetchRainGrid);

export const startRainGridRefresh = gridStore.start;

let rendered = { updatedAt: "", frames: new Map<string, Promise<ForecastMap>>() };

let basePng: Promise<Buffer> | undefined;

export function getWeatherBasemap(): Promise<Buffer> {
  basePng ??= sharp(basemap).composite([{ input: overlays() }]).png().toBuffer().catch((error: unknown) => {
    basePng = undefined;
    throw error;
  });
  return basePng;
}

export async function getForecastFrame(at?: string, hour = 0) {
  if (at && !FRAME_TIME.test(at)) {
    throw new ForecastFrameNotFoundError();
  }
  const forecast = await getForecast();
  const time = at ? `${at.slice(0, 16)}:00${COLOMBO_OFFSET}` : forecast.mapTimes[hour];
  if (!time || !forecast.mapTimes.includes(time)) {
    throw new ForecastFrameNotFoundError();
  }

  const grid = await gridStore.get();
  const index = grid.times.indexOf(time.slice(0, 16));
  if (index < 0) {
    throw new WeatherUpstreamError("Open-Meteo has not supplied a map for the selected time.");
  }

  if (rendered.updatedAt !== grid.updatedAt) {
    rendered = { updatedAt: grid.updatedAt, frames: new Map() };
  }
  const { frames } = rendered;
  let frame = frames.get(time);
  if (!frame) {
    const values = grid.byPoint.map((samples) => samples[index]);
    frame = makeFrame(values, time).then((png) => ({ png, at: time, updatedAt: grid.updatedAt }));
    frames.set(time, frame);
    frame.catch(() => frames.delete(time));
  }
  const colomboPrecipitation = forecast.hourly.find((entry) => entry.time === time)?.precipitation ?? null;
  return { ...await frame, colomboPrecipitation };
}
