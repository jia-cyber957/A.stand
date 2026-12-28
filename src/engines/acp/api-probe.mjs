export async function fetchProviderModels({ baseUrl, apiKey }) {
  const t0 = Date.now();
  const cleanBase = (baseUrl || "").replace(/\/+$/, "");
  if (!cleanBase) return { ok: false, latencyMs: 0, models: [], error: "Base URL is required" };
  if (!apiKey) return { ok: false, latencyMs: 0, models: [], error: "API Key is required" };
  try {
    const res = await fetch(`${cleanBase}/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(12_000),
    });
    const latencyMs = Date.now() - t0;
    if (!res.ok) {
      const msg =
        res.status === 401
          ? "HTTP 401 (API Key invalid or unauthorized)"
          : `HTTP ${res.status}`;
      return { ok: false, latencyMs, models: [], error: msg };
    }
    const json = await res.json();
    const rawList = Array.isArray(json?.data)
      ? json.data
      : Array.isArray(json?.models)
      ? json.models
      : [];
    const seen = new Set();
    const models = [];
    for (const item of rawList) {
      const id = typeof item === "string" ? item.trim() : String(item?.id || item?.name || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      models.push({
        id,
        ownedBy: typeof item === "object" ? String(item?.owned_by || "") : "",
      });
    }
    models.sort((a, b) => a.id.localeCompare(b.id));
    return { ok: true, latencyMs, models: models.slice(0, 300) };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      models: [],
      error: err?.message || String(err),
    };
  }
}

export async function testApiConnection({ baseUrl, apiKey, modelName }) {
  const t0 = Date.now();
  const cleanBase = (baseUrl || "").replace(/\/+$/, "");
  if (!cleanBase) return { ok: false, error: "Base URL is required", latencyMs: 0 };
  if (!apiKey) return { ok: false, error: "API Key is required", latencyMs: 0 };

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };

  try {
    const res = await fetch(`${cleanBase}/models`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    const latencyMs = Date.now() - t0;
    if (res.ok) {
      let modelFound = null;
      try {
        const json = await res.json();
        if (modelName && Array.isArray(json?.data)) {
          modelFound = json.data.some((m) => m.id === modelName);
        }
      } catch {}
      return {
        ok: true,
        latencyMs,
        httpStatus: res.status,
        modelFound,
      };
    }
    // Fallback: some OpenAI-compatible endpoints restrict /models; try minimal chat completion
    if (res.status === 404 && modelName) {
      const res2 = await fetch(`${cleanBase}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: modelName,
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(12_000),
      });
      return {
        ok: res2.ok,
        latencyMs: Date.now() - t0,
        httpStatus: res2.status,
        error: res2.ok ? undefined : `HTTP ${res2.status}`,
      };
    }
    return {
      ok: false,
      latencyMs,
      httpStatus: res.status,
      error:
        res.status === 401
          ? "HTTP 401 (API Key invalid or unauthorized)"
          : `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      error: err?.message || String(err),
    };
  }
}
