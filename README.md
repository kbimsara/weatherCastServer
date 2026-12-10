# WeatherCast Colombo

WeatherCast is a Next.js and Tailwind dashboard for Colombo, Sri Lanka. It shows model-derived current conditions, 24 hourly forecasts, a seven-day outlook, and an interactive precipitation map. Gemini can interpret the selected PNG forecast frame, and MongoDB Atlas stores recent analyses and tracks Discord alert deliveries.

The app reads the DWD ICON Global forecast through Open-Meteo and renders its own regional map of one-hour precipitation totals. Each frame is labeled with the end of that hour in Sri Lanka time. The dashboard links to the original Zoom Earth Colombo map. Zoom Earth restricts automated access. [Open-Meteo DWD ICON API](https://open-meteo.com/en/docs/dwd-api) · [Zoom Earth Colombo map](https://zoom.earth/places/sri-lanka/colombo/#map=precipitation/model=icon) · [Zoom Earth terms of service](https://zoom.earth/legal/terms/)

Use the public Open-Meteo endpoint for non-commercial projects. Configure a customer API key for commercial use. [Open-Meteo terms](https://open-meteo.com/en/terms)

## Run with Docker Compose

Copy the environment template and fill in the integrations you want to enable.

```sh
cp .env.example .env
docker compose up -d --build
```

On Windows PowerShell, use `Copy-Item .env.example .env` for the first line. Open `http://localhost` locally or `http://YOUR_VM_PUBLIC_IP` when the stack is running on your VM. The forecast and map work with the default environment. The optional image analysis and Discord features require credentials.

| Variable | What it controls |
| --- | --- |
| `SITE_ADDRESS` | Defaults to `:80` for HTTP. Set a public DNS name to enable HTTPS through Caddy. |
| `MONGODB_URI`, `MONGODB_DATABASE` | [Atlas application connection string](https://www.mongodb.com/docs/atlas/driver-connection/) and database name. Defaults to the `weathercast` database. AI analyses use memory when Atlas is unavailable. |
| `OPEN_METEO_API_KEY` | Optional [Open-Meteo customer API key](https://open-meteo.com/en/pricing). |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | [Google AI Studio API key](https://aistudio.google.com/docs/api-key) and the vision-capable model ID. Defaults to [Gemini 3.5 Flash-Lite](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite). |
| `GEMINI_DAILY_LIMIT` | Limits new Gemini requests per running server per UTC day. Defaults to 20. Google sets its own [pricing and quotas](https://aistudio.google.com/docs/pricing). |
| `DISCORD_WEBHOOK_URL` | Channel webhook URL. Leave empty to disable alerts. |
| `DISCORD_RAIN_THRESHOLD_MM` | One-hour precipitation total that triggers an alert. Defaults to 10 mm. Accepted range is 0.1–300 mm. |
| `DISCORD_LOOKAHEAD_HOURS` | Forecast window for Discord alerts. Defaults to 6 hours. Accepted range is 1–23 hours. |
| `DISCORD_CHECK_INTERVAL_MINUTES` | Time between alert checks. Defaults to 30 minutes. Accepted range is 5–120 minutes. |

## Deploy to an Oracle Cloud Always Free VM

1. Create an Always Free-eligible Ampere A1 Flex instance in your OCI home region with an Ubuntu Arm64 image and a public IP. Install Docker Engine and the Compose plugin. [OCI Always Free compute](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) · [Docker installation for Ubuntu](https://docs.docker.com/engine/install/ubuntu/)
2. Allow inbound TCP port 80 in the VM's OCI network security group or subnet security list and in any host firewall. Allow TCP port 443 for HTTPS. The Next.js port stays on the Compose network. [OCI security rules](https://docs.oracle.com/en-us/iaas/Content/Network/Concepts/securityrules.htm)
3. Create a MongoDB Atlas Free cluster and a database user with read/write access to your app database. Add the VM's outbound public IP to the Atlas project access list. Save the driver URI in `.env`, with any special characters in the username or password URL-encoded. [Atlas driver connection guide](https://www.mongodb.com/docs/atlas/driver-connection/)
4. Copy the project to the VM and fill in `.env`. For HTTPS, point your domain at the VM and set `SITE_ADDRESS` to that hostname. Caddy provisions and renews its certificate. [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https)
5. Start the stack with `docker compose up -d --build`. Check it with `docker compose ps` and `docker compose logs --tail=100 weathercast proxy`.

## Discord rain alerts

Create a webhook for your chosen Discord channel, copy its URL into `DISCORD_WEBHOOK_URL`, and set `MONGODB_URI` in `.env`. Run `docker compose up -d` to apply changes to the container environment. [Create a Discord webhook](https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks)

The production server checks shortly after startup and at each configured interval, including when nobody has the dashboard open. When the forecast reaches the threshold, it sends the expected one-hour total and time for the heaviest qualifying hour. Atlas uses the webhook and Colombo forecast date to deduplicate recorded deliveries across checks and restarts. Check `docker compose logs weathercast` for results.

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
| `GET /api/analysis` | Whether Gemini is configured |
| `POST /api/analysis` | Gemini interpretation for the forecast timestamp in the JSON field `at` |
