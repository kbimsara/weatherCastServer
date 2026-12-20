# Sri Lanka 24-Hour Weather AI

A full-stack, **\$0/month** portfolio weather intelligence web application for Sri Lanka. It delivers 24-hour district-level forecasts (`Asia/Colombo`), compares **Open-Meteo** numerical weather baselines against a custom **XGBoost** 24-hour lag & monsoon ML model, streams official **Sri Lanka Department of Meteorology** CAP/RSS advisories, and serves traffic through a multi-tier **Redis -> Neon Serverless Postgres -> Live API** read-through cache.

---

## Architecture

```mermaid
flowchart LR
    User["User Browser"] --> Vercel["Vercel (Hobby Plan)<br/>Next.js App Router + Tailwind + Recharts + Leaflet"]
    Vercel -->|"HTTPS REST (/api/*)"| Tunnel["Cloudflare Tunnel<br/>(HTTPS Reverse Proxy)"]
    Tunnel --> API["Oracle Cloud Always Free VM<br/>FastAPI + XGBoost (Port 8000)"]

    subgraph OracleVM["Oracle Cloud Always Free Docker Network (Internal)"]
        API <-->|"Hot Cache (15-20m TTL)<br/>Anti-Stampede Locks"| Redis["Redis 7.4 Alpine<br/>128MB Cap · allkeys-lru · Auth"]
    end

    API <-->|"Warm Cache + Model Runs<br/>(Pooled asyncpg / SSL)"| Neon["Neon Serverless Postgres<br/>(Free Plan)"]
    API -->|"Hourly Forecast & Archive<br/>(No API Key)"| OpenMeteo["Open-Meteo API<br/>(CC BY 4.0)"]
    API -->|"CAP / RSS Alerts"| MetDept["Sri Lanka Dept. of Meteorology<br/>was.meteo.gov.lk/cap/rss.xml"]
```

### Monorepo Layout

```text
.
├── backend/
│   ├── app/
│   │   ├── cache.py         # Shared redis.asyncio client + safe fallback + lock coalescing
│   │   ├── config.py        # Environment-driven settings
│   │   ├── database.py      # Async SQLAlchemy + asyncpg for Neon (pooled + unpooled DDL)
│   │   ├── districts.py     # 15 curated Sri Lankan districts with coordinates
│   │   ├── main.py          # FastAPI app, CORS, lifespan, hourly sync, REST routes
│   │   ├── ml_model.py      # XGBoost inference + 24h lag/monsoon features + baseline fallback
│   │   ├── services.py      # Read-through cache (Redis -> Neon -> Open-Meteo / Met RSS)
│   │   └── train.py         # Standalone Open-Meteo Archive training pipeline
│   ├── models/              # Saved weather_model.joblib artifact (gitignored)
│   ├── compose.yml          # FastAPI + Redis 7.4 Alpine stack with healthchecks
│   ├── Dockerfile           # Slim Python 3.11 image
│   ├── requirements.txt
│   └── .env.example
├── frontend/
│   ├── src/
│   │   ├── app/             # Next.js App Router layout, styles, home page
│   │   ├── components/      # WeatherDashboard, AlertsBanner, KpiRow, ForecastCharts, SriLankaMap, HourlyStrip, WeatherIcon
│   │   └── lib/             # API client & TypeScript types
│   ├── .dockerignore
│   ├── .env.example
│   ├── Dockerfile
│   └── package.json
├── .gitignore
├── AGENTS.md
├── compose.yml              # Full-stack Docker Compose (Redis + FastAPI + Next.js)
├── LICENSE
└── README.md
```

---

## Redis Memory & LRU Tuning Notes (Oracle Always Free)

Running Redis alongside FastAPI + XGBoost on an Oracle Cloud Always Free VM (1 GB RAM on E2.1.Micro or up to 24 GB on Ampere A1.Flex) works reliably when Redis is bounded strictly as an ephemeral hot cache:

- **Memory Cap**: `--maxmemory 128mb` prevents Redis from ever competing with Python/XGBoost or triggering the Linux OOM killer.
- **Eviction Policy**: `--maxmemory-policy allkeys-lru` automatically evicts the least-recently-used district cache keys if memory fills up.
- **Zero Disk Overhead**: `--appendonly no --save ""` disables RDB/AOF disk snapshots because **Neon Postgres** is the durable system-of-record.
- **Network Isolation & Auth**: Redis is bound only to the private Docker `internal` bridge network (no `ports:` exposed to the host) and protected with `--requirepass`.
- **Graceful Degradation**: Every Redis operation in `backend/app/cache.py` is wrapped in `try/except`, so a Redis restart or outage automatically falls through to Neon Postgres or Open-Meteo without returning 500s.

---

## Local Development (Windows / PowerShell)

### 1. Configure Environment Files

```powershell
Copy-Item backend\.env.example backend\.env
Copy-Item frontend\.env.example frontend\.env.local
```

Edit `backend\.env` to set a `REDIS_PASSWORD` and (optionally for local dev) your Neon `DATABASE_URL` and `DATABASE_URL_UNPOOLED`. The backend still runs cleanly locally without Neon if `DATABASE_URL` is left blank.

### 2. Start Full Stack Locally with Root Docker Compose

Run Redis, FastAPI, and the Next.js frontend together from the repository root:

```powershell
docker compose up -d --build
```

Or run only the backend + Redis via Docker Compose:

```powershell
docker compose -f backend/compose.yml up -d --build
```

Verify the backend health endpoint:

```powershell
Invoke-RestMethod http://localhost:8000/health | ConvertTo-Json -Depth 5
```

### 3. Train the XGBoost Model (One Command)

Train directly inside the running API container (or in a local Python 3.11+ venv inside `backend/`):

```powershell
# Inside Docker container (when started with root compose.yml):
docker compose exec api python -m app.train
docker compose restart api

# Or when started with backend/compose.yml:
docker compose -f backend/compose.yml exec api python -m app.train
docker compose -f backend/compose.yml restart api

# Or locally from backend\ with your Python venv activated:
Set-Location backend
python -m app.train
```

This pulls 180 days of hourly historical observations from the Open-Meteo Archive API across representative Sri Lankan districts, engineers 24-hour lag + Sri Lankan monsoon + cyclic features, logs validation MAE/RMSE, writes `backend/models/weather_model.joblib`, and records the run in Neon's `model_runs` table.

### 4. Start the Next.js Frontend

```powershell
Set-Location frontend
npm.cmd install
npm.cmd run dev
```

Open `http://localhost:3000` in your browser.

---

## REST API Endpoints

| Endpoint | Description |
| :--- | :--- |
| `GET /health` | API status, Redis ping latency, Neon connectivity, ML model status, and last background sync timestamp. |
| `GET /api/districts` | Curated list of 15 Sri Lankan districts with coordinates and provinces. |
| `GET /api/forecast?district=kalutara` | 24-hour `Asia/Colombo` forecast with Open-Meteo baseline, XGBoost prediction, delta, summary KPIs, `cache_source` (`redis` / `neon` / `live`), and attribution. |
| `GET /api/alerts` | Parsed active advisories from the Sri Lanka Department of Meteorology CAP/RSS feed (`was.meteo.gov.lk/cap/rss.xml`). |

---

## Deployment Checklist (\$0/month Stack)

### Part A: Neon Serverless Postgres (Free Plan)
1. Create a free project on [Neon](https://neon.tech/).
2. Copy both the **Pooled** connection string (`DATABASE_URL`) and the **Direct / Unpooled** connection string (`DATABASE_URL_UNPOOLED`).
3. Keep both ready for `backend/.env` on your Oracle VM. Tables (`forecast_cache`, `alerts_cache`, `model_runs`, `forecast_evaluations`) are created automatically on startup using the unpooled URL.

### Part B: Oracle Cloud Always Free VM + Cloudflare Tunnel
1. Provision an **Always Free** Ubuntu VM (Ampere ARM `VM.Standard.A1.Flex` or `VM.Standard.E2.1.Micro`) in Oracle Cloud Infrastructure.
2. Install Docker Engine & Docker Compose plugin on the VM.
3. Clone this repository and create `backend/.env` with:
   - Strong `REDIS_PASSWORD`
   - `REDIS_URL=redis://redis:6379/0`
   - Neon `DATABASE_URL` and `DATABASE_URL_UNPOOLED`
   - `ALLOWED_ORIGINS=https://<your-project>.vercel.app`
4. Start the stack and train the initial model:
   ```bash
   docker compose -f backend/compose.yml up -d --build
   docker compose -f backend/compose.yml exec api python -m app.train
   docker compose -f backend/compose.yml restart api
   ```
5. Install `cloudflared` and create a **Cloudflare Tunnel** pointing `https://api.<your-domain>` to `http://localhost:8000` (no public inbound port 8000 firewall rule needed on OCI).
6. Verify `https://api.<your-domain>/health` returns `"status": "ok"`.

### Part C: Vercel Frontend (Hobby Plan)
1. Import this GitHub repository in [Vercel](https://vercel.com/).
2. Set **Root Directory** to `frontend`.
3. Add Environment Variable:
   - `NEXT_PUBLIC_API_BASE_URL=https://api.<your-domain>`
4. Deploy. Update `ALLOWED_ORIGINS` in Oracle's `backend/.env` with the final Vercel URL and run `docker compose -f backend/compose.yml up -d`.

---

## Attribution & License

- Weather data provided by [Open-Meteo.com](https://open-meteo.com/) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- Official weather advisories provided by the [Sri Lanka Department of Meteorology](https://www.meteo.gov.lk/).
- Map tiles &copy; [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors.
- Repository license: [MIT](LICENSE).
