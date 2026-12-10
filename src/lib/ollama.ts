type ListedModel = {
  name?: string;
  model?: string;
  size?: number;
  remote_host?: string;
  remote_model?: string;
};

type DiscoveryResult = { model: string; message?: never } | { model?: never; message: string };

type DiscoveryCache = {
  baseUrl: string;
  expiresAt: number;
  result: Promise<DiscoveryResult>;
};

export type OllamaCapability = "completion" | "vision";
type DiscoveryState = Partial<Record<OllamaCapability, DiscoveryCache>>;

const DISCOVERY_TIMEOUT_MS = 5_000;
const SUCCESS_TTL_MS = 5 * 60_000;
const FAILURE_TTL_MS = 30_000;
const ollamaState = globalThis as typeof globalThis & { weatherCastOllamaDiscovery?: DiscoveryState };
const discoveryState = ollamaState.weatherCastOllamaDiscovery ??= {};

export function parseOllamaBaseUrl(baseUrl: string): URL | null {
  const url = URL.parse(baseUrl);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    return null;
  }
  // Resolve API paths below the base URL, including when a proxy uses a path prefix.
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  return url;
}

function discoveryFailure(response: Response): DiscoveryResult {
  void response.body?.cancel().catch(() => undefined);
  if (response.status === 401 || response.status === 403) {
    return { message: "Ollama denied access to model discovery. Check the Ollama endpoint permissions." };
  }
  return { message: "Ollama model discovery failed. Check the Ollama server address and model API." };
}

async function findInstalledModel(baseUrl: URL, capability: OllamaCapability): Promise<DiscoveryResult> {
  const options = {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  } as const;
  const listing = await fetch(new URL("api/tags", baseUrl), options);
  if (!listing.ok) return discoveryFailure(listing);

  const body: { models?: ListedModel[] } | null = await listing.json();
  if (!Array.isArray(body?.models)) {
    return { message: "Ollama returned an invalid model list. Check the configured server address." };
  }
  const models = body.models.flatMap((model) => {
    const name = model?.name || model?.model;
    if (typeof name !== "string" || !name || model.remote_host || model.remote_model || /[:-]cloud$/i.test(name)) return [];
    const size = typeof model.size === "number" && model.size > 0 ? model.size : Infinity;
    return [{ name, size }];
  }).sort((first, second) => first.size - second.size);

  const showUrl = new URL("api/show", baseUrl);
  for (const { name } of models) {
    const response = await fetch(showUrl, {
      ...options,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: name }),
    });
    if (response.status === 404) {
      void response.body?.cancel().catch(() => undefined);
      continue;
    }
    if (!response.ok) return discoveryFailure(response);

    const metadata: { capabilities?: string[] } | null = await response.json();
    if (Array.isArray(metadata?.capabilities) && metadata.capabilities.includes(capability)) return { model: name };
  }

  return {
    message: capability === "vision"
      ? "Ollama has no installed vision model that WeatherCast could discover. Install a vision model or set OLLAMA_MODEL."
      : "Ollama has no installed text generation model that WeatherCast could discover. Install a text model or set OLLAMA_FORECAST_MODEL.",
  };
}

export function discoverOllamaModel(baseUrl: URL, capability: OllamaCapability): Promise<DiscoveryResult> {
  const url = baseUrl.href;
  const cached = discoveryState[capability];
  if (cached?.baseUrl === url && Date.now() < cached.expiresAt) return cached.result;

  const entry: DiscoveryCache = {
    baseUrl: url,
    expiresAt: Infinity,
    result: findInstalledModel(baseUrl, capability)
      .catch((error: unknown): DiscoveryResult => ({
        message: error instanceof Error && error.name === "TimeoutError"
          ? "Ollama model discovery timed out. Try again shortly."
          : "WeatherCast could not discover Ollama models. Check the server address and network connection.",
      }))
      .then((result) => {
        entry.expiresAt = Date.now() + (result.model ? SUCCESS_TTL_MS : FAILURE_TTL_MS);
        return result;
      }),
  };
  discoveryState[capability] = entry;
  return entry.result;
}
