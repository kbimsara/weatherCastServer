import { ForecastFrameNotFoundError, getForecastFrame } from "@/lib/weather-map";
import { analyzeForecastFrame, getVisionConfiguration, VisionError } from "@/lib/vision";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const COLOMBO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::00)?\+05:30$/;
const NO_STORE = { "cache-control": "no-store" };

function errorResponse(message: string, status: number, retryAfter?: number) {
  const headers = new Headers(NO_STORE);
  if (retryAfter !== undefined) headers.set("retry-after", String(retryAfter));
  return Response.json({ error: message }, { status, headers });
}

async function readFrameTime(request: Request): Promise<string | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 256) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    const body: { at?: unknown } | null = JSON.parse(text + decoder.decode());
    const at = body?.at;
    return typeof at === "string" && COLOMBO_TIMESTAMP.test(at) && Number.isFinite(Date.parse(at)) ? at : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export async function GET() {
  const config = await getVisionConfiguration();
  const model = config.settings?.model ?? null;
  const reason = config.settings ? undefined : config.message;
  return Response.json({ available: config.settings !== null, provider: config.provider, model, reason }, { headers: NO_STORE });
}

export async function POST(request: Request) {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") return errorResponse("Send a JSON forecast time.", 415);

  const at = await readFrameTime(request);
  if (!at) return errorResponse("Choose an available forecast frame in Sri Lanka time.", 400);

  const config = await getVisionConfiguration();
  if (!config.settings) return errorResponse(config.message, 503);

  try {
    const frame = await getForecastFrame(at);
    const analysis = await analyzeForecastFrame(frame, config.settings);
    return Response.json(analysis, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof ForecastFrameNotFoundError) {
      return errorResponse("This forecast frame has expired. Refresh the forecast and choose another time.", 404);
    }
    if (error instanceof VisionError) return errorResponse(error.message, error.status, error.retryAfter);
    if (error instanceof Error && error.name === "TimeoutError") {
      return errorResponse("Image analysis timed out. Try again shortly.", 504);
    }
    return errorResponse("Image analysis is temporarily unavailable. Try again later.", 502);
  }
}
