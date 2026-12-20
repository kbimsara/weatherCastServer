export interface District {
  slug: string;
  name: string;
  province: string;
  latitude: number;
  longitude: number;
  region: string;
}

export interface DistrictsResponse {
  default_district: string;
  count: number;
  districts: District[];
}

export interface ModelMetadata {
  loaded: boolean;
  artifact_path?: string;
  model_name?: string;
  mode?: "xgboost" | "baseline_fallback" | string;
  trained_at?: string | null;
  mae?: number | null;
  rmse?: number | null;
  baseline_mae?: number | null;
  baseline_rmse?: number | null;
  mae_improvement_pct?: number | null;
  rmse_improvement_pct?: number | null;
  improvement_pct?: number | null;
  sample_count?: number | null;
}

export interface ForecastSummary {
  current_temp_c: number | null;
  current_ml_temp_c: number | null;
  current_weather_code: number;
  current_weather_label: string;
  high_temp_c: number | null;
  low_temp_c: number | null;
  ml_high_temp_c: number | null;
  ml_low_temp_c: number | null;
  max_rain_probability: number;
  total_precipitation_mm: number;
  peak_wind_kmh: number;
  avg_humidity: number;
  mean_abs_delta_c: number;
}

export interface HourlyPoint {
  time: string;
  hour_label: string;
  baseline_temp_c: number;
  ml_temp_c: number;
  delta_c: number;
  precipitation_probability: number;
  precipitation_mm: number;
  relative_humidity: number;
  wind_speed_kmh: number;
  surface_pressure_hpa: number;
  weather_code: number;
  weather_label: string;
}

export type CacheSource = "redis" | "neon" | "live";

export interface ForecastResponse {
  district: District;
  timezone: string;
  generated_at: string;
  cache_source: CacheSource;
  model: ModelMetadata;
  summary: ForecastSummary;
  hourly: HourlyPoint[];
  attribution: {
    weather_data: string;
    weather_url: string;
    alerts_source: string;
    alerts_url: string;
  };
}

export interface WeatherAlert {
  id: string;
  title: string;
  summary: string;
  link: string;
  published: string;
  severity: "high" | "moderate" | "info" | string;
}

export interface AlertsResponse {
  source: string;
  feed_url: string;
  fetched_at: string;
  cache_source: CacheSource;
  count: number;
  alerts: WeatherAlert[];
  error: string | null;
}

export interface NearestDistrictResponse {
  district: District;
  distance_km: number;
}

export interface AuthLoginResponse {
  access_token: string;
  token_type: string;
  username: string;
}

export interface AuthMeResponse {
  username: string;
}

export interface DiscordNotifyResponse {
  ok?: boolean;
  status?: string;
  type?: string;
  message?: string;
  district?: string;
  alerts_included?: number;
  hour_label?: string;
  rain_probability?: number;
}

export interface NotificationSettingsResponse {
  district_slug: string;
  hourly_enabled: boolean;
  has_webhook_override: boolean;
  has_server_webhook: boolean;
  last_hourly_sent_at: string | null;
  updated_by: string | null;
  updated_at: string | null;
  immediate_notification?: DiscordNotifyResponse | null;
}

export const FALLBACK_DISTRICTS: District[] = [
  { slug: "kalutara", name: "Kalutara", province: "Western", latitude: 6.5854, longitude: 79.9607, region: "Southwest Coast" },
  { slug: "colombo", name: "Colombo", province: "Western", latitude: 6.9271, longitude: 79.8612, region: "West Coast" },
  { slug: "gampaha", name: "Gampaha", province: "Western", latitude: 7.0873, longitude: 80.0144, region: "West Lowlands" },
  { slug: "kandy", name: "Kandy", province: "Central", latitude: 7.2906, longitude: 80.6337, region: "Central Highlands" },
  { slug: "nuwara-eliya", name: "Nuwara Eliya", province: "Central", latitude: 6.9497, longitude: 80.7891, region: "Upcountry" },
  { slug: "galle", name: "Galle", province: "Southern", latitude: 6.0535, longitude: 80.221, region: "South Coast" },
  { slug: "matara", name: "Matara", province: "Southern", latitude: 5.9549, longitude: 80.555, region: "Deep South Coast" },
  { slug: "jaffna", name: "Jaffna", province: "Northern", latitude: 9.6615, longitude: 80.0255, region: "Northern Peninsula" },
  { slug: "anuradhapura", name: "Anuradhapura", province: "North Central", latitude: 8.3114, longitude: 80.4037, region: "North Central Dry Zone" },
  { slug: "polonnaruwa", name: "Polonnaruwa", province: "North Central", latitude: 7.9403, longitude: 81.0188, region: "North Central Dry Zone" },
  { slug: "trincomalee", name: "Trincomalee", province: "Eastern", latitude: 8.5874, longitude: 81.2152, region: "Northeast Coast" },
  { slug: "batticaloa", name: "Batticaloa", province: "Eastern", latitude: 7.731, longitude: 81.6747, region: "East Coast" },
  { slug: "kurunegala", name: "Kurunegala", province: "North Western", latitude: 7.4863, longitude: 80.3647, region: "Intermediate Zone" },
  { slug: "badulla", name: "Badulla", province: "Uva", latitude: 6.9934, longitude: 81.055, region: "Uva Highlands" },
  { slug: "ratnapura", name: "Ratnapura", province: "Sabaragamuwa", latitude: 6.6828, longitude: 80.3992, region: "Wet Zone Foothills" },
];
