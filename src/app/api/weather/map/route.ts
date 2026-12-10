import { getForecastFrame, getWeatherBasemap, ForecastFrameNotFoundError } from "@/lib/weather-map";
import { FORECAST_HOURS, WeatherUpstreamError } from "@/lib/weather";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const base = params.get("base") === "1";
  const at = params.get("at");
  const hourParam = params.get("hour");
  const hour = Number(hourParam ?? 0);
  const invalidHour = hourParam !== null && (!/^\d{1,2}$/.test(hourParam) || hour >= FORECAST_HOURS);

  if (!base && (at === "" || (at !== null && hourParam !== null) || invalidHour)) {
    return Response.json({ error: "Choose one forecast time or an hour from 0 to 23." }, { status: 400 });
  }

  try {
    const image = base ? await getWeatherBasemap() : (await getForecastFrame(at ?? undefined, hour)).png;
    return new Response(new Uint8Array(image), {
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": base ? "public, max-age=86400" : "public, max-age=120",
      },
    });
  } catch (error) {
    if (error instanceof ForecastFrameNotFoundError) {
      return Response.json({ error: error.message }, { status: 404 });
    }
    console.error("Precipitation map failed", error instanceof Error ? error.message : error);
    return Response.json(
      { error: "The precipitation map is temporarily unavailable." },
      { status: error instanceof WeatherUpstreamError ? 502 : 500 },
    );
  }
}
