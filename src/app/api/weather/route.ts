import { getForecast, WeatherUpstreamError } from "@/lib/weather";

export const runtime = "nodejs";

export async function GET() {
  try {
    const forecast = await getForecast();
    return Response.json(forecast, {
      headers: { "Cache-Control": "public, max-age=60" },
    });
  } catch (error) {
    console.error("Colombo forecast failed", error instanceof Error ? error.message : error);
    return Response.json(
      { error: "The Colombo forecast is temporarily unavailable." },
      { status: error instanceof WeatherUpstreamError ? 502 : 500 },
    );
  }
}
