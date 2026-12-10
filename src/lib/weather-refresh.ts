import { startForecastRefresh } from "./weather";
import { startRainGridRefresh } from "./weather-map";

export function startWeatherRefresh() {
  startForecastRefresh();
  startRainGridRefresh();
}
