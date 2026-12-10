import {
  ArrowDownRight, ArrowUpRight, ChevronLeft, ChevronRight, Clock3, Droplets, Gauge,
  Pause, Play, Thermometer, Wind,
} from "lucide-react";
import { useState } from "react";
import { type Forecast, RAIN_BANDS } from "@/lib/weather-types";
import { direction, displayValue, localDate, localDay, localTime, weatherCondition } from "./weather-display";

const zoomEarth = "https://zoom.earth/places/sri-lanka/colombo/#map=precipitation/model=icon";

export function Conditions({ current }: { current?: Forecast["current"] }) {
  const { label, Icon } = weatherCondition(current?.weatherCode, current?.isDay);
  const wind = direction(current?.windDirection);

  const readings = [
    { label: "Feels like", value: current?.apparentTemperature, unit: "°C", Icon: Thermometer },
    { label: "Humidity", value: current?.humidity, unit: "%", Icon: Droplets },
    { label: "Wind", value: current?.windSpeed, unit: wind ? `km/h ${wind}` : "km/h", Icon: Wind },
    { label: "Pressure", value: current?.pressure, unit: "hPa", Icon: Gauge },
  ];

  return (
    <section className="surface conditions" aria-label="Current conditions">
      <div className="condition-main">
        <span className="weather-icon"><Icon size={30} strokeWidth={1.55} aria-hidden="true" /></span>
        <div>
          <div className="temperature">{displayValue(current?.temperature)}<span>°C</span></div>
          <div className="condition-name">{current ? label : "Current conditions"}</div>
        </div>
      </div>
      {readings.map(({ label: name, value, unit, Icon: ReadingIcon }) => (
        <div className="reading" key={name}>
          <div className="reading-label"><ReadingIcon size={15} aria-hidden="true" /> {name}</div>
          <div className="reading-value">{displayValue(value)} <span>{unit}</span></div>
        </div>
      ))}
    </section>
  );
}

interface MapPanelProps {
  times: string[];
  index: number;
  playing: boolean;
  revision?: string;
  onSelect: (index: number) => void;
  onTogglePlay: () => void;
}

function ForecastFrame({ time, revision }: { time: string; revision?: string }) {
  const [status, setStatus] = useState<"loading" | "shown" | "unavailable">("loading");
  const params = new URLSearchParams({ at: time });
  if (revision) params.set("v", revision);
  return (
    <>
      {/* PNG is generated per forecast frame at the display resolution. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={`/api/weather/map?${params}`}
        className={`forecast-image${status === "shown" ? " forecast-image-shown" : ""}`}
        width={960}
        height={540}
        alt={`ICON precipitation intensity at ${localTime(time)} SLST`}
        onLoad={() => setStatus("shown")}
        onError={() => setStatus("unavailable")}
      />
      {status !== "shown" && (
        <div className="map-notice" role="status">
          {status === "loading" ? "Loading precipitation…" : "Precipitation image unavailable"}
        </div>
      )}
    </>
  );
}

export function MapPanel({ times, index, playing, revision, onSelect, onTogglePlay }: MapPanelProps) {
  const time = times[index];
  const tickPositions = [...new Set([0, Math.floor((times.length - 1) / 4), Math.floor((times.length - 1) / 2), Math.floor((times.length - 1) * 3 / 4), times.length - 1])].filter((tick) => tick >= 0);
  const complete = times.length > 1 ? `${index * 100 / (times.length - 1)}%` : "0%";

  return (
    <section className="surface map-panel" id="precipitation" aria-labelledby="precipitation-title">
      <div className="panel-heading">
        <div>
          <h2 id="precipitation-title">Precipitation map</h2>
          <p>Western Sri Lanka · Interpolated ICON forecast</p>
        </div>
        <a className="quiet-link" href={zoomEarth} target="_blank" rel="noreferrer">
          <span>Zoom Earth</span><ArrowUpRight size={14} aria-hidden="true" />
        </a>
      </div>
      <div className="map-frame">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="map-base" src="/api/weather/map?base=1" alt="Map of western and central Sri Lanka" width={960} height={540} />
        {time ? <ForecastFrame key={`${revision}/${time}`} time={time} revision={revision} /> : <div className="map-notice">Waiting for forecast data</div>}
      </div>
      <div className="map-legend" aria-label="Precipitation intensity legend">
        <span className="legend-title">Rain intensity <small>mm/h</small></span>
        <div className="legend-scale">
          {RAIN_BANDS.map(({ threshold, color }, index) => (
            <span className="legend-key" key={threshold}><i style={{ backgroundColor: color }} />{threshold}{index === RAIN_BANDS.length - 1 ? "+" : ""}</span>
          ))}
          <span className="legend-key"><i className="legend-hatched" />Missing data</span>
        </div>
      </div>
      <div className="timeline">
        <div className="timeline-heading">
          <div>
            <div className="timeline-label">Forecast timeline</div>
            <div className="timeline-time">{time ? `${localDate(time)} · ${localTime(time)} SLST` : "24-hour forecast · SLST"}</div>
          </div>
          <div className="timeline-controls">
            <button type="button" className="icon-button" aria-label="Previous forecast hour" disabled={index === 0} onClick={() => onSelect(index - 1)}>
              <ChevronLeft size={17} aria-hidden="true" />
            </button>
            <button type="button" className="icon-button play-button" aria-label={playing ? "Pause forecast" : "Play forecast"} disabled={times.length < 2} onClick={onTogglePlay}>
              {playing ? <Pause size={15} fill="currentColor" aria-hidden="true" /> : <Play size={14} fill="currentColor" aria-hidden="true" />}
            </button>
            <button type="button" className="icon-button" aria-label="Next forecast hour" disabled={index >= times.length - 1} onClick={() => onSelect(index + 1)}>
              <ChevronRight size={17} aria-hidden="true" />
            </button>
          </div>
        </div>
        <input
          className="time-slider"
          aria-label="Forecast hour"
          aria-valuetext={time ? `${localDate(time)} ${localTime(time)} Sri Lanka time` : "No forecast available"}
          type="range"
          min={0}
          max={Math.max(0, times.length - 1)}
          value={index}
          disabled={times.length < 2}
          onChange={(event) => onSelect(event.currentTarget.valueAsNumber)}
          style={{ "--timeline-progress": complete } as React.CSSProperties}
        />
        {time && (
          <div className="timeline-ticks" aria-hidden="true">
            {tickPositions.map((tick) => <span key={tick}>{localTime(times[tick])}</span>)}
          </div>
        )}
      </div>
    </section>
  );
}

export function RainChart({ hourly, selected, onSelect }: {
  hourly: Forecast["hourly"];
  selected?: string;
  onSelect: (time: string) => void;
}) {
  const values = hourly.map(({ precipitation }) => precipitation ?? 0);
  const max = Math.max(1, Math.ceil(Math.max(0, ...values) / 4) * 4);
  const selectedHour = hourly.find(({ time }) => time === selected);
  const wind = direction(selectedHour?.windDirection);
  const readings = selectedHour && [
    { label: "Temperature", value: selectedHour.temperature, unit: "°C" },
    { label: "Pressure", value: selectedHour.pressure, unit: "hPa" },
    { label: "Humidity", value: selectedHour.humidity, unit: "%" },
    { label: "Wind", value: selectedHour.windSpeed, unit: wind ? `km/h ${wind}` : "km/h" },
    { label: "Precipitation", value: selectedHour.precipitation, unit: "mm" },
  ];

  return (
    <section className="surface chart-panel" id="hourly" aria-labelledby="hourly-title">
      <div className="panel-heading">
        <div>
          <h2 id="hourly-title">Hourly precipitation</h2>
          <p>Forecast rainfall in Colombo</p>
        </div>
        {selectedHour && <div className="chart-reading"><Clock3 size={15} aria-hidden="true" /> Hour ending {localTime(selectedHour.time)}</div>}
      </div>
      {hourly.length ? (
        <div className="rain-chart" style={{ "--chart-count": hourly.length } as React.CSSProperties}>
          <div className="chart-scale" aria-hidden="true">
            <span>{max} mm</span><span>{max / 2} mm</span><span>0 mm</span>
          </div>
          <div className="chart-bars">
            {hourly.map(({ time, precipitation }, index) => (
              <button
                className="chart-bar-button"
                key={time}
                type="button"
                aria-pressed={time === selected}
                aria-label={`${localDate(time)}, ${localTime(time)}: ${precipitation == null ? "rainfall unavailable" : `${displayValue(precipitation)} millimeters`}`}
                title={`${localTime(time)} · ${precipitation == null ? "unavailable" : `${displayValue(precipitation)} mm`}`}
                onClick={() => onSelect(time)}
              >
                <span className="chart-bar" data-missing={precipitation == null} style={{ height: `${(values[index] / max) * 100}%` }} />
              </button>
            ))}
          </div>
          <div className="chart-hours" aria-hidden="true">
            {hourly.map(({ time }, index) => <span key={time}>{index % 4 === 0 ? localTime(time) : ""}</span>)}
          </div>
        </div>
      ) : <div className="chart-empty">Hourly forecast unavailable</div>}
      {readings && (
        <dl className="selected-weather" aria-label="Weather for the selected hour">
          {readings.map(({ label, value, unit }) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{displayValue(value)} <span>{unit}</span></dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

export function DailyForecast({ daily }: { daily: Forecast["daily"] }) {
  return (
    <section className="surface daily-panel" aria-labelledby="daily-title">
      <div className="panel-heading">
        <div><h2 id="daily-title">Daily outlook</h2><p>Colombo highs and lows</p></div>
      </div>
      {daily.length ? (
        <ul className="daily-list">
          {daily.map((entry) => {
            const { label, Icon } = weatherCondition(entry.weatherCode);
            return (
              <li className="daily-row" key={entry.date}>
                <span className="daily-day">{localDay(entry.date)}</span>
                <span className="daily-weather" title={label}><Icon size={18} aria-label={label} /></span>
                <span className="daily-temps"><span>{displayValue(entry.temperatureMax)}°</span><ArrowDownRight size={12} aria-hidden="true" /><span>{displayValue(entry.temperatureMin)}°</span></span>
                <span className="daily-rain">{displayValue(entry.precipitation)} mm</span>
              </li>
            );
          })}
        </ul>
      ) : <div className="daily-empty">Daily forecast unavailable</div>}
    </section>
  );
}
