export async function register() {
  if (
    process.env.NEXT_RUNTIME !== "nodejs" ||
    process.env.NEXT_PHASE === "phase-production-build"
  ) {
    return;
  }

  const { startWeatherRefresh } = await import("./lib/weather-refresh");
  startWeatherRefresh();

  if (process.env.NODE_ENV === "production" && process.env.DISCORD_WEBHOOK_URL?.trim()) {
    const { startDiscordAlerts } = await import("./lib/discord");
    startDiscordAlerts();
  }
}
