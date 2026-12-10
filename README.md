# WeatherCast Colombo

WeatherCast is a Next.js and Tailwind dashboard for Colombo, Sri Lanka. It shows model-derived current conditions, 24 hourly forecasts, a seven-day outlook, and an interactive precipitation map. The hourly forecast includes temperature, surface pressure, relative humidity, wind speed and direction, and precipitation. Ollama or Gemini can interpret the selected PNG forecast frame. MongoDB Atlas stores the forecast and map data, recent analyses, and Discord alert deliveries.

The app reads the DWD ICON Global forecast through Open-Meteo and renders its own regional map of one-hour precipitation totals. Each frame is labeled with the end of that hour in Sri Lanka time. The dashboard links to the original Zoom Earth Colombo map. Zoom Earth restricts automated access. [Open-Meteo DWD ICON API](https://open-meteo.com/en/docs/dwd-api) · [Zoom Earth Colombo map](https://zoom.earth/places/sri-lanka/colombo/#map=precipitation/model=icon) · [Zoom Earth terms of service](https://zoom.earth/legal/terms/)

Use the public Open-Meteo endpoint for non-commercial projects. Configure a customer API key for commercial use. [Open-Meteo terms](https://open-meteo.com/en/terms)

## Run with Docker Compose

Copy the environment template and fill in the integrations you want to enable.

```sh
cp .env.example .env
docker compose up -d --build
```

On Windows PowerShell, use `Copy-Item .env.example .env` for the first line. Open `http://localhost` locally or `http://YOUR_VM_PUBLIC_IP` when the stack is running on your VM. The forecast and map work with the default environment. Enable image analysis and Discord alerts using the settings below.

| Variable | What it controls |
| --- | --- |
| `SITE_ADDRESS` | Defaults to `:80` for HTTP. Set a public DNS name to enable HTTPS through Caddy. |
| `MONGODB_URI`, `MONGODB_DATABASE` | [Atlas application connection string](https://www.mongodb.com/docs/atlas/driver-connection/) and database name. Defaults to the `weathercast` database. AI analyses use memory when Atlas is unavailable. |
| `OPEN_METEO_API_KEY` | Optional [Open-Meteo customer API key](https://open-meteo.com/en/pricing). |
| `VISION_PROVIDER` | Select `ollama` or `gemini`. The standard Compose stack defaults to Gemini. |
| `OLLAMA_BASE_URL` | Ollama's server URL. The Linux host override defaults to `http://127.0.0.1:11434`. |
| `OLLAMA_MODEL` | Optional exact tag from `ollama list`. When empty, WeatherCast looks for an installed model that supports images. |
| `OLLAMA_TIMEOUT_MS` | Maximum time for an Ollama inference request. Defaults to 120000 ms. |
| `OLLAMA_KEEP_ALIVE` | How long Ollama keeps the model loaded. Leave blank for the server default or use `0s` to release memory immediately after a response. |
| `OLLAMA_FORECAST_MODEL` | Optional exact tag for hourly Discord summaries. Leave blank for automatic text-model selection. |
| `WEATHERCAST_PORT` | App port in the Linux host override. Defaults to 3000. Use an unused loopback port when other services already occupy it. |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | [Google AI Studio API key](https://aistudio.google.com/docs/api-key) and the vision-capable model ID. Defaults to [Gemini 3.5 Flash-Lite](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite). |
| `GEMINI_DAILY_LIMIT` | Limits new Gemini requests per running server per UTC day. Defaults to 20. Google sets its own [pricing and quotas](https://aistudio.google.com/docs/pricing). |
| `DISCORD_WEBHOOK_URL` | Channel webhook URL. Leave empty to disable alerts. |
| `DISCORD_HOURLY_ENABLED` | Send one next-hour forecast message each hour. Defaults to `true`. |
| `DISCORD_RAIN_ALERTS_ENABLED` | Also send a heavy-rain alert when the forecast meets the configured threshold. Defaults to `false`. |
| `DISCORD_RAIN_THRESHOLD_MM` | One-hour precipitation total that triggers an alert. Defaults to 10 mm. Accepted range is 0.1–300 mm. |
| `DISCORD_LOOKAHEAD_HOURS` | Forecast window for Discord alerts. Defaults to 6 hours. Accepted range is 1–23 hours. |
| `DISCORD_CHECK_INTERVAL_MINUTES` | Time between alert checks. Defaults to 30 minutes. Accepted range is 5–120 minutes. |

## Deploy to an Oracle Cloud Always Free VM

1. Create an Always Free-eligible Ampere A1 Flex instance in your OCI home region with an Ubuntu Arm64 image and a public IP. Install Docker Engine and the Compose plugin. [OCI Always Free compute](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) · [Docker installation for Ubuntu](https://docs.docker.com/engine/install/ubuntu/)
2. Allow inbound TCP port 80 in the VM's OCI network security group or subnet security list and in any host firewall. Allow TCP port 443 for HTTPS. The Next.js port stays on the Compose network. [OCI security rules](https://docs.oracle.com/en-us/iaas/Content/Network/Concepts/securityrules.htm)
3. Create a MongoDB Atlas Free cluster and a database user with read/write access to your app database. Add the VM's outbound public IP to the Atlas project access list. Save the driver URI in `.env`, with any special characters in the username or password URL-encoded. [Atlas driver connection guide](https://www.mongodb.com/docs/atlas/driver-connection/)
4. Copy the project to the VM and fill in `.env`. For HTTPS, point your domain at the VM and set `SITE_ADDRESS` to that hostname. Caddy provisions and renews its certificate. [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https)
5. Start the stack with `docker compose up -d --build`. Check it with `docker compose ps` and `docker compose logs --tail=100 weathercast proxy`.

## Use Ollama already running on the VM

On the Linux VM, check the installed models with `ollama list`. When Ollama is reachable at `127.0.0.1:11434`, use the host-network override below. It binds WeatherCast to loopback on `WEATHERCAST_PORT` and leaves ports 80 and 443 available to the VM's existing nginx. You can set `OLLAMA_MODEL` in `.env` to choose a specific installed vision model. [Docker host networking](https://docs.docker.com/engine/network/drivers/host/) · [Ollama vision API](https://docs.ollama.com/capabilities/vision)

```sh
docker compose -f compose.yaml -f compose.ollama-host.yaml up -d --build weathercast
```

Check the provider from the VM with `curl --fail http://127.0.0.1:3000/api/analysis`, substituting your chosen port. When using nginx, put this location in the server block that should serve WeatherCast. Match the upstream port to `WEATHERCAST_PORT` and increase `proxy_read_timeout` if you increase the Ollama timeout.

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 150s;
}
```

## Saved forecasts and Discord reports

WeatherCast refreshes the Colombo forecast and regional precipitation grid through Open-Meteo once every four hours. The `weather_snapshots` collection keeps the latest successful copy of each. Dashboard requests, map changes, and Discord checks read those snapshots. The forecast view advances through the saved hours between updates. If a refresh fails, the last successful snapshot retains its original timestamp.

To receive a next-hour forecast in Discord, create a webhook for your channel and set `DISCORD_WEBHOOK_URL` and `MONGODB_URI` in `.env`. Configure the Ollama server as described above. The message shows the hour in Sri Lanka time, the forecast readings, and a short Ollama summary. If Ollama is unavailable, the message shows the saved forecast readings with a notice. Atlas tracks delivery for each webhook and forecast hour. Apply configuration changes by running the Compose command for your deployment again. [Create a Discord webhook](https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks)

Set `DISCORD_RAIN_ALERTS_ENABLED=true` to also send heavy-rain alerts. The threshold uses the saved one-hour precipitation total. Check `docker compose logs weathercast` for delivery results.

## Develop locally

Use Node.js 24 or later.

```sh
npm ci
npm run dev
```

Open `http://localhost:3000`. Run `npm run lint`, `npm run typecheck`, and `npm run build` to verify changes. To run the production build outside Docker, use `npm start`.

| Endpoint | Response |
| --- | --- |
| `GET /api/health` | App liveness |
| `GET /api/weather` | Current, hourly, and daily forecasts, plus timestamps for map frames |
| `GET /api/weather/map?at=<encoded timestamp>` | PNG forecast map at a timestamp listed in `mapTimes` |
| `GET /api/analysis` | Availability, provider, and model for image analysis |
| `POST /api/analysis` | Image interpretation for the forecast timestamp in the JSON field `at` |
