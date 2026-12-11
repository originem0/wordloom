import { Hono } from "hono";
import { buildRequestRoot, GEMINI_API_VERSION } from "../services/gemini-transport.js";
import { z } from "zod";
import {
  formatFetchError,
  getSetting,
  getRelayConfig,
  getRuntimeSettings,
  providerOrigin,
  type RelayProtocol,
  type RelaySlot,
} from "../services/ai-shared.js";
import { extractJsonCandidate, normalizeCardsPayload } from "../services/ai-normalize.js";
import { authMiddleware } from "../middleware/auth.js";
import { readSSE } from "../../shared/sse.js";

// Connectivity / model-capability probes behind the AI Providers page.
// Mounted by settings.ts, so the URL stays POST /api/settings/test.
export const settingTestRoutes = new Hono();

export type ModelProbeReason = "ok" | "no_channel" | "timeout" | "auth" | "rate_limit" | "error";
export interface ModelProbeStatus {
  ok: boolean;
  latencyMs?: number;
  reason?: ModelProbeReason;
  detail?: string;
}

const NON_GEMINI_CHAT_RE = /embed|tts|audio|speech|tuning|aqa|imagen|veo/i;
const NON_OPENAI_CHAT_RE = /embed|tts|audio|speech|whisper|dall-e|moderation|rerank|safety-guard|guard-|parse|recraft|voice|flux|imagen|sora|midjourney/i;
const VERIFY_MODEL_LIMIT = 40;

async function fetchJson(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<{ status: number; json: unknown; text: string }> {
  const { timeoutMs = 20000, ...rest } = init;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...rest, redirect: "error", signal: controller.signal });
    const text = await res.text();
    let json: unknown = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = {};
    }
    return { status: res.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends a streaming OpenAI chat completion and reassembles `delta.content`
 * (keeping the connection alive while reasoning models emit thinking deltas).
 * Falls back cleanly when a relay or test double replies with regular JSON.
 */
async function fetchOpenaiChatStream(
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<{
  status: number;
  content: string;
  reasoning: string;
  finishReason: string;
  errorMessage: string;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ ...body, stream: true }),
      signal: controller.signal,
    });

    if (res.status >= 400) {
      const text = await res.text();
      let json: unknown = {};
      try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
      const msg = asString(dig(json, "error", "message")) || `HTTP ${res.status}: ${text.slice(0, 200)}`;
      return { status: res.status, content: "", reasoning: "", finishReason: "", errorMessage: msg };
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream") && res.body) {
      let content = "";
      let reasoning = "";
      let finishReason = "";
      for await (const frame of readSSE(res.body)) {
        if (frame.data === "[DONE]") break;
        let packet: unknown;
        try { packet = JSON.parse(frame.data); } catch { continue; }
        const errMsg = asString(dig(packet, "error", "message"));
        if (errMsg) return { status: 502, content: "", reasoning: "", finishReason: "", errorMessage: errMsg };
        const choice = dig(packet, "choices", 0);
        const deltaText = asString(dig(choice, "delta", "content")) || asString(dig(choice, "message", "content"));
        const deltaReason = asString(dig(choice, "delta", "reasoning_content")) || asString(dig(choice, "delta", "reasoning"));
        if (deltaText) content += deltaText;
        if (deltaReason) reasoning += deltaReason;
        const fr = asString(dig(choice, "finish_reason"));
        if (fr) finishReason = fr;
      }
      return { status: res.status, content, reasoning, finishReason, errorMessage: "" };
    }

    const text = await res.text();
    let json: unknown = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
    const choice = dig(json, "choices", 0);
    return {
      status: res.status,
      content: asString(dig(choice, "message", "content")),
      reasoning: asString(dig(choice, "message", "reasoning_content")) || asString(dig(choice, "message", "reasoning")),
      finishReason: asString(dig(choice, "finish_reason")),
      errorMessage: "",
    };
  } finally {
    clearTimeout(timer);
  }
}

function dig(value: unknown, ...path: (string | number)[]): unknown {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string | number, unknown>)[key];
  }
  return current;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function extractGeminiText(payload: unknown): string {
  const parts = dig(payload, "candidates", 0, "content", "parts");
  if (!Array.isArray(parts)) return "";
  return parts.map((p: unknown) => asString(dig(p, "text"))).join("");
}

function extractUpstreamError(payload: unknown): { message?: string; code?: unknown; type?: unknown } {
  const err = dig(payload, "error");
  if (!err || typeof err !== "object") return {};
  const message = dig(err, "message");
  return {
    message: typeof message === "string" ? message : undefined,
    code: dig(err, "code"),
    type: dig(err, "type"),
  };
}

function classifyFailure(status: number, message: string): ModelProbeReason {
  const m = message.toLowerCase();
  if (status === 401 || status === 403 || /invalid.api.key|unauthorized|invalid token/i.test(m)) return "auth";
  if (status === 429 || /rate.limit|too many requests|rpm|tpm/i.test(m)) return "rate_limit";
  if (
    status === 404 ||
    status === 503 ||
    /no available channel|not configured for any group|distributor|model_not_found|does not exist|无可用渠道/i.test(m)
  ) {
    return "no_channel";
  }
  return "error";
}

function buildHint(msg: string, warnings: string[], target: string): string | undefined {
  const m = msg.toLowerCase();
  if (warnings.length) return warnings[0];
  if (m.includes("no active api keys")) return "Upstream reports no active keys for this model group (provider-side issue).";
  if (m.includes("distributor") || msg.includes("无可用渠道")) return "This relay has no available channel/distributor for that model.";
  if (m.includes("invalid base url") || m.includes("failed to fetch") || m.includes("econn") || m.includes("timeout")) return "Base URL may be unreachable, blocked, or misconfigured.";
  if (target === "generalModel" && (m.includes("parse") || m.includes("json"))) return "This model did not return valid JSON for responseMimeType=application/json.";
  return undefined;
}

const settingTestSchema = z
  .object({
    target: z.enum([
      "apiKey",
      "baseUrl",
      "listModels",
      "cardsModel",
      "deepModel",
      "utilityModel",
      "generalModel",
      "openaiListModels",
      "openaiBaseUrl",
    ]),
    apiKey: z.string().optional(),
    baseUrl: z.string().optional(),
    model: z.string().optional(),
    provider: z.enum(["gemini", "openai"]).optional(),
    slot: z.enum(["gemini", "openai"]).optional(),
    protocol: z.enum(["gemini", "openai"]).optional(),
    verify: z.boolean().optional(),
    models: z.array(z.string().min(1)).max(80).optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Fast streaming liveness probes — abort as soon as the first token arrives
// (content OR reasoning), so slow thinking models verify in seconds.
// ---------------------------------------------------------------------------

async function runPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let idx = 0;
  let running = 0;
  await new Promise<void>((resolve) => {
    function next() {
      if (idx >= items.length && running === 0) { resolve(); return; }
      while (running < concurrency && idx < items.length) {
        const i = idx++;
        running++;
        worker(items[i], i)
          .then((r) => { results[i] = r; })
          .finally(() => { running--; next(); });
      }
    }
    next();
  });
  return results;
}

async function probeOpenaiModelStream(
  model: string,
  chatUrl: string,
  apiKey: string,
  timeoutMs = 15_000,
): Promise<ModelProbeStatus> {
  const started = Date.now();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const res = await fetch(chatUrl, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        stream: true,
        messages: [{ role: "user", content: "Reply OK" }],
      }),
      signal: controller.signal,
    });

    if (res.status >= 400) {
      const text = await res.text().catch(() => "");
      let json: unknown = {};
      try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
      const detail = asString(dig(json, "error", "message")) || `HTTP ${res.status}`;
      return { ok: false, latencyMs: Date.now() - started, reason: classifyFailure(res.status, detail), detail: detail.slice(0, 120) };
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream") && res.body) {
      for await (const frame of readSSE(res.body)) {
        if (frame.data === "[DONE]") break;
        let packet: unknown;
        try { packet = JSON.parse(frame.data); } catch { continue; }
        const errMsg = asString(dig(packet, "error", "message"));
        if (errMsg) {
          controller.abort();
          return { ok: false, latencyMs: Date.now() - started, reason: classifyFailure(502, errMsg), detail: errMsg.slice(0, 120) };
        }
        const choice = dig(packet, "choices", 0);
        const token =
          asString(dig(choice, "delta", "content")) ||
          asString(dig(choice, "delta", "reasoning_content")) ||
          asString(dig(choice, "delta", "reasoning")) ||
          asString(dig(choice, "message", "content"));
        if (token.length > 0) {
          controller.abort();
          return { ok: true, latencyMs: Date.now() - started, reason: "ok" };
        }
      }
      return { ok: false, latencyMs: Date.now() - started, reason: "error", detail: "Empty stream" };
    }

    const text = await res.text();
    let json: unknown = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
    const choice = dig(json, "choices", 0);
    const token =
      asString(dig(choice, "message", "content")) ||
      asString(dig(choice, "message", "reasoning_content")) ||
      asString(dig(choice, "message", "reasoning"));
    if (token.trim().length > 0) {
      return { ok: true, latencyMs: Date.now() - started, reason: "ok" };
    }
    return { ok: false, latencyMs: Date.now() - started, reason: "error", detail: "Empty response" };
  } catch (e) {
    if (timedOut) return { ok: false, latencyMs: Date.now() - started, reason: "timeout", detail: "Timed out waiting for first token" };
    const detail = e instanceof Error ? e.message : String(e);
    return { ok: false, latencyMs: Date.now() - started, reason: "error", detail: detail.slice(0, 120) };
  } finally {
    clearTimeout(timer);
  }
}

async function probeGeminiModelStream(
  model: string,
  requestRoot: string,
  headers: Record<string, string>,
  timeoutMs = 15_000,
): Promise<ModelProbeStatus> {
  const started = Date.now();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const url = `${requestRoot}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
  try {
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Reply OK" }] }] }),
      signal: controller.signal,
    });

    if (res.status >= 400) {
      const text = await res.text().catch(() => "");
      let json: unknown = {};
      try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
      const detail = extractUpstreamError(json).message || `HTTP ${res.status}`;
      return { ok: false, latencyMs: Date.now() - started, reason: classifyFailure(res.status, detail), detail: detail.slice(0, 120) };
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream") && res.body) {
      for await (const frame of readSSE(res.body)) {
        if (frame.data === "[DONE]") break;
        let packet: unknown;
        try { packet = JSON.parse(frame.data); } catch { continue; }
        const errMsg = extractUpstreamError(packet).message;
        if (errMsg) {
          controller.abort();
          return { ok: false, latencyMs: Date.now() - started, reason: classifyFailure(502, errMsg), detail: errMsg.slice(0, 120) };
        }
        if (extractGeminiText(packet).length > 0) {
          controller.abort();
          return { ok: true, latencyMs: Date.now() - started, reason: "ok" };
        }
      }
      return { ok: false, latencyMs: Date.now() - started, reason: "error", detail: "Empty stream" };
    }

    const text = await res.text();
    let json: unknown = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
    const errMsg = extractUpstreamError(json).message;
    if (errMsg) return { ok: false, latencyMs: Date.now() - started, reason: classifyFailure(502, errMsg), detail: errMsg.slice(0, 120) };
    if (extractGeminiText(json).trim().length > 0) {
      return { ok: true, latencyMs: Date.now() - started, reason: "ok" };
    }
    return { ok: false, latencyMs: Date.now() - started, reason: "error", detail: "Empty response" };
  } catch (e) {
    if (timedOut) return { ok: false, latencyMs: Date.now() - started, reason: "timeout", detail: "Timed out waiting for first token" };
    const detail = e instanceof Error ? e.message : String(e);
    return { ok: false, latencyMs: Date.now() - started, reason: "error", detail: detail.slice(0, 120) };
  } finally {
    clearTimeout(timer);
  }
}

// POST /test — test connectivity/model capability using current (or provided) settings.
settingTestRoutes.post("/test", authMiddleware, async (c) => {
  const started = Date.now();

  let body: unknown = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  const parsed = settingTestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({
      ok: false,
      error: "Invalid request",
      code: "VALIDATION_ERROR",
      issues: parsed.error.issues,
    });
  }

  const { target } = parsed.data;
  const modelTestTargets = ["cardsModel", "deepModel", "utilityModel", "generalModel"];
  const isModelProbe = modelTestTargets.includes(target);

  // Derive which credential slot to read. For legacy targets without `slot`,
  // keep strict target-owned binding so a conflicting `provider` field cannot
  // redirect a Gemini probe to OpenAI's stored key (or vice versa).
  const slot: RelaySlot = parsed.data.slot
    ?? (target.startsWith("openai")
      ? "openai"
      : isModelProbe && parsed.data.provider === "openai"
        ? "openai"
        : "gemini");

  const stored = await getRelayConfig(slot);

  // Protocol can be explicitly overridden by the page (e.g. while testing an
  // unsaved protocol switch); otherwise honor the slot's stored protocol, or
  // the legacy target's implied protocol when `slot` wasn't specified.
  const protocol: RelayProtocol = parsed.data.protocol
    ?? (parsed.data.slot
      ? stored.protocol
      : target.startsWith("openai")
        ? "openai"
        : isModelProbe
          ? stored.protocol
          : "gemini");

  const base = (parsed.data.baseUrl ?? stored.baseUrl).trim();
  const origin = providerOrigin(protocol, base);
  if (origin === null) return c.json({ ok: false, target, error: { message: "Invalid service URL" } });
  const reachability = target === "baseUrl" || target === "openaiBaseUrl";
  if (!reachability && stored.apiKey && !parsed.data.apiKey?.trim() && origin !== providerOrigin(stored.protocol, stored.baseUrl)) {
    return c.json({ ok: false, target, error: { code: "NEW_ORIGIN_KEY_REQUIRED", message: "Enter a new API key for this service origin." } });
  }
  const credential = (parsed.data.apiKey ?? stored.apiKey).trim();
  const { timeoutMs: configuredTimeoutMs } = await getRuntimeSettings();
  const probeTimeoutMs = Math.min(Math.max(configuredTimeoutMs, 20_000), 60_000);

  // =========================================================================
  // OpenAI-compatible protocol
  // =========================================================================
  if (protocol === "openai") {
    const openaiKey = credential;
    const openaiBase = base.replace(/\/+$/, "");

    // --- OpenAI-compatible model probes ---
    if (isModelProbe) {
      const model = (parsed.data.model ?? "").trim();
      if (!openaiKey) return c.json({ ok: false, target, latencyMs: Date.now() - started, error: { message: "OpenAI API Key not configured." } });
      if (!openaiBase) return c.json({ ok: false, target, latencyMs: Date.now() - started, error: { message: "OpenAI Base URL not configured." } });
      if (!model) return c.json({ ok: false, target, latencyMs: Date.now() - started, error: { message: "No model specified." } });

      const chatPath = /\/v1\/?$/i.test(openaiBase) ? "chat/completions" : "v1/chat/completions";
      const chatUrl = `${openaiBase}/${chatPath}`;

      let messages: Array<{ role: string; content: string }>;
      let expectJson = false;
      let validateShape: ((parsed: unknown) => string | null) | null = null;
      const testTimeoutMs = target === "deepModel" ? Math.max(probeTimeoutMs, 60_000) : probeTimeoutMs;
      let maxTokens = 2048;

      if (target === "cardsModel") {
        maxTokens = 4096;
        messages = [
          { role: "user", content: 'Return JSON only, no markdown fences. Generate a word card for "signal": [{"word":"signal","coreMeaning":"信号","collocations":["signal to"],"examples":[{"level":"B1","sentence":"She gave the signal.","translation":"她发出了信号。"}],"contextLadder":[{"level":1,"sentence":"A signal.","context":"basic"}],"phrases":["signal fire"],"synonyms":["sign"],"antonyms":[]}]' },
        ];
        expectJson = true;
        validateShape = (p) => {
          const normalized = normalizeCardsPayload(p);
          const arr = Array.isArray(normalized) ? normalized : null;
          if (!arr || arr.length === 0) return "Expected JSON array, got " + typeof p;
          const first = arr[0];
          if (!first || typeof first !== "object") return "Array element is not an object";
          if (!("word" in first)) return "Missing 'word' field";
          if (!("coreMeaning" in first)) return "Missing 'coreMeaning' field";
          return null;
        };
      } else if (target === "deepModel") {
        maxTokens = 6000;
        messages = [
          { role: "user", content: 'Return JSON only, no markdown fences. This is a wiring test, NOT a real analysis: reproduce EXACTLY this JSON structure for the word "diverge" — same fields, at most ONE item per array, every string under 8 words: {"schemaAnalysis":{"coreSchema":"path","coreImageText":"branching road","metaphoricalExtensions":["opinions diverge"],"registerVariation":"formal","etymologyChain":["dis-","vergere"],"sceneActivation":["two roads"]},"familyComparison":[{"word":"diverge","pos":"verb","meaning":"to separate"}],"boundaryTests":[{"pair":"diverge vs deviate","distinction":"diverge implies gradual separation"}]}' },
        ];
        expectJson = true;
        validateShape = (p) => {
          if (!p || typeof p !== "object") return "Expected JSON object, got " + typeof p;
          const obj = p as Record<string, unknown>;
          if (!obj.schemaAnalysis) return "Missing 'schemaAnalysis'";
          if (!obj.familyComparison) return "Missing 'familyComparison'";
          if (!obj.boundaryTests) return "Missing 'boundaryTests'";
          const sa = obj.schemaAnalysis as Record<string, unknown>;
          if (!sa.coreSchema) return "schemaAnalysis missing 'coreSchema'";
          return null;
        };
      } else {
        messages = [
          { role: "user", content: "Translate to Simplified Chinese, output plain text only: A red kite hangs above a quiet field." },
        ];
      }

      try {
        const res = await fetchOpenaiChatStream(chatUrl, openaiKey, { model, messages, max_tokens: maxTokens }, testTimeoutMs);
        if (res.status >= 400 || res.errorMessage) {
          return c.json({ ok: false, target, latencyMs: Date.now() - started, model, error: { message: res.errorMessage || `HTTP ${res.status}` } });
        }
        const truncatedByLength = res.finishReason === "length";
        if (truncatedByLength && (expectJson || !res.content)) {
          const detail = !res.content && res.reasoning
            ? "reasoning tokens exhausted the test budget before final content"
            : "the model needs a bigger test budget (verbose or reasoning model)";
          return c.json({
            ok: false,
            target,
            latencyMs: Date.now() - started,
            model,
            error: { message: `Output truncated at max_tokens=${maxTokens} (finish_reason=length) — ${detail}; live generation is uncapped and unaffected.` },
          });
        }
        if (!res.content) {
          return c.json({ ok: false, target, latencyMs: Date.now() - started, model, error: { message: "Empty response" } });
        }
        if (expectJson) {
          let parsedJson: unknown;
          try {
            const candidate = extractJsonCandidate(res.content);
            parsedJson = JSON.parse(candidate);
          } catch {
            return c.json({ ok: false, target, latencyMs: Date.now() - started, model, error: { message: "Invalid JSON response" } });
          }
          if (validateShape) {
            const shapeErr = validateShape(parsedJson);
            if (shapeErr) {
              return c.json({ ok: false, target, latencyMs: Date.now() - started, model, error: { message: `Schema: ${shapeErr}` } });
            }
          }
        }
        return c.json({ ok: true, target, latencyMs: Date.now() - started, model, result: { sample: res.content.slice(0, 120) } });
      } catch (e) {
        const msg = formatFetchError(e);
        return c.json({ ok: false, target, latencyMs: Date.now() - started, model, error: { message: msg } });
      }
    }

    // --- OpenAI-compatible reachability & model listing / streaming verification ---
    if (!openaiBase) {
      return c.json({
        ok: false,
        target,
        latencyMs: Date.now() - started,
        error: { message: "OpenAI Base URL not configured.", hint: "Set the Base URL in AI Providers first." },
      });
    }

    const modelsUrl = /\/v1\/?$/i.test(openaiBase)
      ? `${openaiBase}/models`
      : `${openaiBase}/v1/models`;

    if (reachability) {
      try {
        const res = await fetchJson(modelsUrl, { method: "GET", timeoutMs: 15000 });
        if (res.status === 200 || res.status === 401 || res.status === 403) {
          return c.json({
            ok: true,
            target,
            latencyMs: Date.now() - started,
            requestUrl: modelsUrl,
            result: {
              status: res.status,
              note: res.status === 200 ? "Base URL reachable." : "Base URL reachable (auth required).",
            },
          });
        }
        return c.json({
          ok: false, target, latencyMs: Date.now() - started, requestUrl: modelsUrl,
          error: { message: `HTTP ${res.status}: ${res.text.slice(0, 200)}` },
        });
      } catch (e) {
        return c.json({
          ok: false, target, latencyMs: Date.now() - started, requestUrl: modelsUrl,
          error: { message: formatFetchError(e) },
        });
      }
    }

    if (!openaiKey) {
      return c.json({
        ok: false, target, latencyMs: Date.now() - started,
        error: { message: "OpenAI API Key not configured.", hint: "Set the API key in AI Providers first." },
      });
    }

    try {
      let listed: string[];
      if (parsed.data.verify && parsed.data.models && parsed.data.models.length > 0) {
        listed = [...new Set(parsed.data.models)];
      } else {
        const res = await fetchJson(modelsUrl, {
          method: "GET",
          headers: { "Authorization": `Bearer ${openaiKey}` },
          timeoutMs: 15000,
        });
        if (res.status >= 400) {
          const msg = asString(dig(res.json, "error", "message")) || `HTTP ${res.status}: ${res.text.slice(0, 200)}`;
          return c.json({
            ok: false, target, latencyMs: Date.now() - started, requestUrl: modelsUrl,
            error: { message: msg },
          });
        }
        const data = dig(res.json, "data");
        listed = Array.isArray(data)
          ? [...new Set(data.map((m: unknown) => asString(dig(m, "id"))).filter(Boolean))]
          : [];
      }

      const chatCandidates = listed.filter((m) => !NON_OPENAI_CHAT_RE.test(m));
      const filteredOut = listed.length - chatCandidates.length;
      const shouldVerify = parsed.data.verify === true;

      if (!shouldVerify) {
        return c.json({
          ok: true,
          target,
          latencyMs: Date.now() - started,
          requestUrl: modelsUrl,
          result: {
            modelCount: chatCandidates.length,
            models: chatCandidates,
            allModels: chatCandidates,
            filteredOut,
            truncated: false,
            totalListed: listed.length,
            verified: false,
          },
        });
      }

      const chatPath = /\/v1\/?$/i.test(openaiBase) ? "chat/completions" : "v1/chat/completions";
      const chatUrl = `${openaiBase}/${chatPath}`;
      const toProbe = chatCandidates.slice(0, VERIFY_MODEL_LIMIT);
      const probeResults = await runPool(toProbe, 6, (m) => probeOpenaiModelStream(m, chatUrl, openaiKey));
      const statuses: Record<string, ModelProbeStatus> = {};
      const verifiedModels: string[] = [];
      for (let i = 0; i < toProbe.length; i++) {
        statuses[toProbe[i]] = probeResults[i];
        if (probeResults[i].ok) verifiedModels.push(toProbe[i]);
      }

      return c.json({
        ok: true,
        target,
        latencyMs: Date.now() - started,
        requestUrl: modelsUrl,
        result: {
          modelCount: verifiedModels.length,
          models: verifiedModels,
          allModels: chatCandidates,
          statuses,
          filteredOut,
          truncated: chatCandidates.length > VERIFY_MODEL_LIMIT,
          totalListed: listed.length,
          verified: true,
        },
      });
    } catch (e) {
      return c.json({
        ok: false, target, latencyMs: Date.now() - started, requestUrl: modelsUrl,
        error: { message: formatFetchError(e) },
      });
    }
  }

  // =========================================================================
  // Gemini-native protocol
  // =========================================================================
  const apiKey = credential;
  const baseUrlRaw = base;

  let requestRoot = "";
  let warnings: string[] = [];
  try {
    const built = buildRequestRoot(baseUrlRaw);
    requestRoot = built.requestRoot;
    warnings = built.warnings;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return c.json({
      ok: false,
      target,
      warnings,
      latencyMs: Date.now() - started,
      request: { baseUrl: baseUrlRaw, apiVersion: GEMINI_API_VERSION, requestRoot: null },
      error: { message: msg, hint: buildHint(msg, warnings, target) },
    });
  }

  const baseRequest = {
    target,
    warnings,
    latencyMs: 0,
    request: { baseUrl: baseUrlRaw, apiVersion: GEMINI_API_VERSION, requestRoot },
  };

  async function fail(msg: string, extra: Record<string, unknown> = {}) {
    const isProd = process.env.NODE_ENV === "production";
    const safeExtra = isProd
      ? Object.fromEntries(Object.entries(extra).filter(([k]) => k !== "upstream" && k !== "rawText"))
      : extra;
    return c.json({
      ok: false,
      ...baseRequest,
      latencyMs: Date.now() - started,
      ...safeExtra,
      error: {
        message: msg,
        hint: buildHint(msg, warnings, target),
        ...(isProd ? {} : extra["upstream"] ? { upstream: extra["upstream"] } : {}),
      },
    });
  }

  if (reachability) {
    const url = `${requestRoot}/models`;
    try {
      const res = await fetchJson(url, { method: "GET", timeoutMs: 15000 });
      const upstream = extractUpstreamError(res.json);
      if (res.status === 200 || res.status === 401 || res.status === 403) {
        const isProd = process.env.NODE_ENV === "production";
        const result: Record<string, unknown> = {
          status: res.status,
          note: res.status === 200 ? "Base URL reachable." : "Base URL reachable (auth required).",
        };
        if (!isProd) result.upstream = upstream;
        return c.json({ ok: true, ...baseRequest, latencyMs: Date.now() - started, requestUrl: url, result });
      }
      const msg = upstream.message || `HTTP ${res.status}: ${res.text.slice(0, 200)}`;
      return fail(msg, { status: res.status, requestUrl: url, upstream });
    } catch (e) {
      return fail(formatFetchError(e), { requestUrl: url, code: "NETWORK_ERROR" });
    }
  }

  if (!apiKey) {
    return c.json({
      ok: false,
      ...baseRequest,
      latencyMs: Date.now() - started,
      error: { message: "Gemini API Key not configured.", hint: "Set the API key in AI Providers first." },
    });
  }

  const headers = {
    "Content-Type": "application/json",
    "x-goog-api-key": apiKey,
  };

  if (target === "apiKey" || target === "listModels" || target === "openaiListModels") {
    const url = `${requestRoot}/models`;
    try {
      let names: string[];
      if (parsed.data.verify && parsed.data.models && parsed.data.models.length > 0) {
        names = [...new Set(parsed.data.models)];
      } else {
        const res = await fetchJson(url, { headers, method: "GET", timeoutMs: 15000 });
        const upstream = extractUpstreamError(res.json);
        if (res.status >= 400 || upstream.message) {
          const msg = upstream.message || `HTTP ${res.status}: ${res.text.slice(0, 200)}`;
          return fail(msg, { status: res.status, requestUrl: url, upstream });
        }
        const models = dig(res.json, "models");
        names = Array.isArray(models)
          ? [...new Set(models.map((m: unknown) => asString(dig(m, "name"))).filter(Boolean))]
          : [];
      }

      const isListTarget = target === "listModels" || target === "openaiListModels";
      const chatCandidates = isListTarget ? names.filter((m) => !NON_GEMINI_CHAT_RE.test(m)) : names.slice(0, 20);
      const filteredOut = isListTarget ? names.length - chatCandidates.length : 0;
      const shouldVerify = parsed.data.verify === true && isListTarget;

      if (shouldVerify) {
        const toProbe = chatCandidates.slice(0, VERIFY_MODEL_LIMIT);
        const probeResults = await runPool(toProbe, 6, (m) => probeGeminiModelStream(m, requestRoot, headers));
        const statuses: Record<string, ModelProbeStatus> = {};
        const verifiedModels: string[] = [];
        for (let i = 0; i < toProbe.length; i++) {
          statuses[toProbe[i]] = probeResults[i];
          if (probeResults[i].ok) verifiedModels.push(toProbe[i]);
        }
        return c.json({
          ok: true,
          ...baseRequest,
          latencyMs: Date.now() - started,
          requestUrl: url,
          result: {
            modelCount: verifiedModels.length,
            models: verifiedModels,
            allModels: chatCandidates,
            statuses,
            filteredOut,
            truncated: chatCandidates.length > VERIFY_MODEL_LIMIT,
            totalListed: names.length,
            verified: true,
          },
        });
      }

      const isProd = process.env.NODE_ENV === "production";
      const result = isListTarget
        ? {
            modelCount: chatCandidates.length,
            models: chatCandidates,
            allModels: chatCandidates,
            filteredOut,
            truncated: false,
            totalListed: names.length,
            verified: false,
          }
        : isProd
          ? { modelCount: names.length }
          : { modelCount: names.length, models: chatCandidates, truncated: chatCandidates.length !== names.length };
      return c.json({ ok: true, ...baseRequest, latencyMs: Date.now() - started, requestUrl: url, result });
    } catch (e) {
      return fail(formatFetchError(e), { requestUrl: url, code: "NETWORK_ERROR" });
    }
  }

  const resolveModel = async (keys: string[], fallback: string) => {
    const override = (parsed.data.model ?? "").trim();
    if (override) return override;
    for (const key of keys) {
      const storedVal = (await getSetting(key)).trim();
      if (storedVal) return storedVal;
    }
    return fallback;
  };

  if (target === "generalModel") {
    const model = await resolveModel(["general_model"], "gemini-2.5-flash");
    const url = `${requestRoot}/models/${encodeURIComponent(model)}:generateContent`;
    const payload = {
      contents: [{ role: "user", parts: [{ text: 'Return JSON only: {"ok": true, "n": 1}' }] }],
      generationConfig: { responseMimeType: "application/json" },
    };
    try {
      const res = await fetchJson(url, { headers, method: "POST", body: JSON.stringify(payload), timeoutMs: probeTimeoutMs });
      const upstream = extractUpstreamError(res.json);
      if (res.status >= 400 || upstream.message) {
        return fail(upstream.message || `HTTP ${res.status}: ${res.text.slice(0, 200)}`, { status: res.status, requestUrl: url, model, upstream });
      }
      const text = extractGeminiText(res.json);
      let parsedJson: unknown;
      try { parsedJson = JSON.parse(extractJsonCandidate(text)); } catch (e) {
        return fail(`JSON.parse failed: ${e instanceof Error ? e.message : String(e)}`, { requestUrl: url, model, rawText: text.slice(0, 220) });
      }
      const isProd = process.env.NODE_ENV === "production";
      const parsedType = Array.isArray(parsedJson) ? "array" : typeof parsedJson;
      return c.json({
        ok: true,
        ...baseRequest,
        latencyMs: Date.now() - started,
        requestUrl: url,
        model,
        result: isProd ? { parsedType } : { rawText: text.slice(0, 220), parsedType, parsedJson },
      });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e), { requestUrl: url, model, code: "NETWORK_ERROR" });
    }
  }

  if (target === "utilityModel") {
    const model = await resolveModel(slot === "openai" ? ["utility_openai_model"] : ["utility_model", "general_model"], "gemini-2.5-flash");
    const url = `${requestRoot}/models/${encodeURIComponent(model)}:generateContent`;
    const payload = {
      contents: [{ role: "user", parts: [{ text: "Translate to Simplified Chinese, output plain text only: A red kite hangs above a quiet field." }] }],
    };
    try {
      const res = await fetchJson(url, { headers, method: "POST", body: JSON.stringify(payload), timeoutMs: probeTimeoutMs });
      const upstream = extractUpstreamError(res.json);
      if (res.status >= 400 || upstream.message) {
        return fail(upstream.message || `HTTP ${res.status}: ${res.text.slice(0, 200)}`, { status: res.status, requestUrl: url, model, upstream });
      }
      const text = extractGeminiText(res.json).trim();
      if (!text) return fail("Model returned empty text.", { requestUrl: url, model });
      return c.json({ ok: true, ...baseRequest, latencyMs: Date.now() - started, requestUrl: url, model, result: { mode: "plain-text", sample: text.slice(0, 120) } });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e), { requestUrl: url, model, code: "NETWORK_ERROR" });
    }
  }

  if (target === "cardsModel") {
    const model = await resolveModel(slot === "openai" ? ["cards_openai_model"] : ["cards_model", "general_model"], "gemini-2.5-flash");
    const url = `${requestRoot}/models/${encodeURIComponent(model)}:generateContent`;
    const payload = {
      contents: [{ role: "user", parts: [{ text: 'Return JSON only: [{"word":"signal","coreMeaning":"信号","collocations":[],"examples":[],"contextLadder":[],"phrases":[],"synonyms":[],"antonyms":[]}]' }] }],
      generationConfig: { responseMimeType: "application/json" },
    };
    try {
      const res = await fetchJson(url, { headers, method: "POST", body: JSON.stringify(payload), timeoutMs: probeTimeoutMs });
      const upstream = extractUpstreamError(res.json);
      if (res.status >= 400 || upstream.message) {
        return fail(upstream.message || `HTTP ${res.status}: ${res.text.slice(0, 200)}`, { status: res.status, requestUrl: url, model, upstream });
      }
      const text = extractGeminiText(res.json);
      let parsedJson: unknown;
      try { parsedJson = JSON.parse(extractJsonCandidate(text)); } catch (e) {
        return fail(`JSON.parse failed: ${e instanceof Error ? e.message : String(e)}`, { requestUrl: url, model, rawText: text.slice(0, 220) });
      }
      const normalized = normalizeCardsPayload(parsedJson);
      const first = Array.isArray(normalized) ? normalized[0] : null;
      if (!first || typeof first !== "object" || !("word" in (first as object))) {
        return fail("Cards probe returned unexpected JSON shape.", { requestUrl: url, model, rawText: text.slice(0, 220) });
      }
      return c.json({ ok: true, ...baseRequest, latencyMs: Date.now() - started, requestUrl: url, model, result: { mode: "json-cards", stableJson: true } });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e), { requestUrl: url, model, code: "NETWORK_ERROR" });
    }
  }

  if (target === "deepModel") {
    const model = await resolveModel(slot === "openai" ? ["deep_openai_model"] : ["deep_model", "general_model"], "gemini-2.5-flash");
    const url = `${requestRoot}/models/${encodeURIComponent(model)}:generateContent`;
    const payload = {
      contents: [{ role: "user", parts: [{ text: 'Return JSON only with keys familyComparison, schemaAnalysis, boundaryTests for word "diverge". schemaAnalysis must contain coreSchema and coreImageText.' }] }],
      generationConfig: { responseMimeType: "application/json" },
    };
    try {
      const res = await fetchJson(url, { headers, method: "POST", body: JSON.stringify(payload), timeoutMs: Math.max(probeTimeoutMs, 60_000) });
      const upstream = extractUpstreamError(res.json);
      if (res.status >= 400 || upstream.message) {
        return fail(upstream.message || `HTTP ${res.status}: ${res.text.slice(0, 200)}`, { status: res.status, requestUrl: url, model, upstream });
      }
      const text = extractGeminiText(res.json);
      let parsedJson: unknown;
      try { parsedJson = JSON.parse(extractJsonCandidate(text)); } catch (e) {
        return fail(`JSON.parse failed: ${e instanceof Error ? e.message : String(e)}`, { requestUrl: url, model, rawText: text.slice(0, 220) });
      }
      const okShape = dig(parsedJson, "schemaAnalysis") && dig(parsedJson, "familyComparison") !== undefined && dig(parsedJson, "boundaryTests") !== undefined;
      if (!okShape) {
        return fail("Deep probe returned incomplete JSON structure.", { requestUrl: url, model, rawText: text.slice(0, 220) });
      }
      return c.json({ ok: true, ...baseRequest, latencyMs: Date.now() - started, requestUrl: url, model, result: { mode: "json-deep", hasSchemaAnalysis: true } });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e), { requestUrl: url, model, code: "NETWORK_ERROR" });
    }
  }

  return c.json({
    ok: false,
    ...baseRequest,
    latencyMs: Date.now() - started,
    error: { message: `Unsupported test target: ${target}` },
  });
});
