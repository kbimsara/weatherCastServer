export async function register() {
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    process.env.NODE_ENV === "production" &&
    process.env.NEXT_PHASE !== "phase-production-build" &&
    process.env.DISCORD_WEBHOOK_URL?.trim()
  ) {
    const { startDiscordAlerts } = await import("./lib/discord");
    startDiscordAlerts();
  }
}
