import { describe, it, expect, vi, afterEach } from "vitest";
import { Hono } from "hono";

// Characterization tests: they pin what POST /settings/test answers for the
// branches that read untyped upstream JSON, so the handler can be moved and
// re-typed without changing what the AI Providers page sees.

import { settingRoutes } from "../settings.js";

type TestResult = {
  ok: boolean;
  model?: string;
  error?: { message: string };
  result?: Record<string, unknown>;
};

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

type FetchLike = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

function upstream(body: unknown, status = 200) {
  const fn = vi.fn<FetchLike>(async () => new Response(JSON.stringify(body), { status }));
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}

async function run(payload: Record<string, unknown>): Promise<TestResult> {
  const app = new Hono();
  app.route("/settings", settingRoutes);
  const res = await app.request("/settings/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return (await res.json()) as TestResult;
}

const gemini = { baseUrl: "https://relay.example.com", apiKey: "k" };
const openai = { provider: "openai", baseUrl: "https://gw.example.com/v1", apiKey: "k", model: "m" };
const geminiText = (text: string) => ({ candidates: [{ content: { parts: [{ text }] } }] });
const chat = (content: unknown, finish = "stop") => ({ choices: [{ message: { content }, finish_reason: finish }] });

describe("Gemini listModels", () => {
  it("returns the model names, skipping entries without a string name", async () => {
    upstream({ models: [{ name: "models/a" }, { name: 42 }, {}, { name: "models/b" }] });
    const body = await run({ target: "listModels", ...gemini });
    expect(body.ok).toBe(true);
    expect(body.result).toMatchObject({ modelCount: 2, models: ["models/a", "models/b"], totalListed: 2 });
  });

  it("reports zero models when the payload has no models array", async () => {
    upstream({ models: "nope" });
    const body = await run({ target: "listModels", ...gemini });
    expect(body.result).toMatchObject({ modelCount: 0, models: [] });
  });

  it("surfaces the upstream error message on failure", async () => {
    upstream({ error: { message: "API key not valid", code: 400 } }, 400);
    const body = await run({ target: "listModels", ...gemini });
    expect(body.ok).toBe(false);
    expect(body.error?.message).toContain("API key not valid");
  });
});

describe("Gemini model probes", () => {
  it("utilityModel passes on a JSON word array and strips leading models/ prefix from the URL", async () => {
    const fn = upstream(geminiText('["vibrant","lingered","tranquil"]'));
    expect((await run({ target: "utilityModel", ...gemini, model: "models/gemini-2.5-flash" })).ok).toBe(true);
    expect(String(fn.mock.calls[0][0])).toContain("/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse");
    expect(String(fn.mock.calls[0][0])).not.toContain("models%2F");
  });

  it("deepModel passes on a complete deep structure and ignores thought parts", async () => {
    upstream({
      candidates: [{
        content: {
          parts: [
            { text: '{"fake": "thinking scratchpad"}', thought: true },
            { text: '{"schemaAnalysis":{"coreSchema":"path"},"familyComparison":[],"boundaryTests":[]}' },
          ],
        },
      }],
    });
    expect((await run({ target: "deepModel", ...gemini, model: "g" })).ok).toBe(true);
  });

  it("cardsModel accepts a single-card JSON object returned by json_object relays", async () => {
    upstream(geminiText('{"word":"signal","coreMeaning":"信号","collocations":[],"examples":[]}'));
    expect((await run({ target: "cardsModel", ...gemini, model: "g" })).ok).toBe(true);
  });

  it("deepModel fails on an incomplete structure and on a JSON null", async () => {
    upstream(geminiText('{"schemaAnalysis":{"coreSchema":"path"}}'));
    expect((await run({ target: "deepModel", ...gemini, model: "g" })).ok).toBe(false);
    upstream(geminiText("null"));
    expect((await run({ target: "deepModel", ...gemini, model: "g" })).ok).toBe(false);
  });

  it("listModels with verify strips leading models/ prefix when probing Gemini models", async () => {
    const seenUrls: string[] = [];
    const mock = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      seenUrls.push(s);
      if (s.endsWith("/models")) {
        return new Response(JSON.stringify({ models: [{ name: "models/gemini-2.5-flash" }] }), { status: 200 });
      }
      const sse = 'data: {"candidates":[{"content":{"parts":[{"text":"thinking","thought":true}]}}]}\n\n';
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    globalThis.fetch = mock as unknown as typeof fetch;
    const body = await run({ target: "listModels", ...gemini, verify: true });
    expect(body.ok).toBe(true);
    expect(body.result).toMatchObject({ models: ["models/gemini-2.5-flash"], verified: true });
    expect(seenUrls[1]).toContain("/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse");
    expect(seenUrls[1]).not.toContain("models%2F");
  });
});

describe("OpenAI-compatible probes", () => {
  it("openaiListModels returns ids, skipping entries without a string id", async () => {
    upstream({ data: [{ id: "gpt-a" }, { id: null }, {}, { id: "gpt-b" }] });
    const body = await run({ target: "openaiListModels", baseUrl: openai.baseUrl, apiKey: "k" });
    expect(body.ok).toBe(true);
    expect(body.result).toMatchObject({ modelCount: 2, models: ["gpt-a", "gpt-b"], totalListed: 2 });
  });

  it("openaiListModels supports versioned non-/v1 base URLs (/v3, /v4, /v1beta/openai)", async () => {
    const fn = upstream({ data: [{ id: "glm-4.5" }] });
    await run({ target: "openaiListModels", baseUrl: "https://open.bigmodel.cn/api/paas/v4", apiKey: "k" });
    expect(String(fn.mock.calls[0][0])).toBe("https://open.bigmodel.cn/api/paas/v4/models");

    fn.mockClear();
    await run({ target: "openaiListModels", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKey: "k" });
    expect(String(fn.mock.calls[0][0])).toBe("https://generativelanguage.googleapis.com/v1beta/openai/models");
  });

  it("openaiListModels surfaces the upstream error message", async () => {
    upstream({ error: { message: "Invalid token" } }, 401);
    const body = await run({ target: "openaiListModels", baseUrl: openai.baseUrl, apiKey: "k" });
    expect(body.ok).toBe(false);
    expect(body.error?.message).toBe("Invalid token");
  });

  it("openaiListModels falls back to the HTTP status when the error body has no message", async () => {
    upstream({ nope: true }, 502);
    const body = await run({ target: "openaiListModels", baseUrl: openai.baseUrl, apiKey: "k" });
    expect(body.error?.message).toMatch(/^HTTP 502/);
  });

  it("a model probe echoes a sample of the reply", async () => {
    upstream(chat('["vibrant","tranquil"]'));
    const body = await run({ target: "utilityModel", ...openai });
    expect(body.ok).toBe(true);
    expect(body.result).toEqual({ sample: '["vibrant","tranquil"]' });
  });

  it("a model probe reports an empty reply", async () => {
    upstream(chat(""));
    expect((await run({ target: "utilityModel", ...openai })).error?.message).toBe("Empty response");
    upstream({ choices: [] });
    expect((await run({ target: "utilityModel", ...openai })).error?.message).toBe("Empty response");
  });

  it("a model probe reports reasoning-token truncation instead of Empty response", async () => {
    upstream({ choices: [{ message: { content: "", reasoning_content: "thinking..." }, finish_reason: "length" }] });
    const body = await run({ target: "utilityModel", ...openai });
    expect(body.ok).toBe(false);
    expect(body.error?.message).toContain("finish_reason=length");
    expect(body.error?.message).toContain("reasoning");
  });

  it("openaiListModels with verify filters out non-chat models before slicing and omits max_tokens", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const nonChat = Array.from({ length: 12 }, (_, i) => ({ id: `nemotron-embed-${i}` }));
    const mock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/models")) {
        return new Response(JSON.stringify({ data: [...nonChat, { id: "recraft-v4" }, { id: "llama-safety-guard-8b" }, { id: "grok-chat" }] }), { status: 200 });
      }
      seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify(chat("OK")), { status: 200 });
    });
    globalThis.fetch = mock as unknown as typeof fetch;
    const body = await run({ target: "openaiListModels", baseUrl: openai.baseUrl, apiKey: "k", verify: true });
    expect(body.ok).toBe(true);
    expect(body.result).toMatchObject({ models: ["grok-chat"], modelCount: 1, totalListed: 15, verified: true, truncated: false });
    expect(seenBodies).toHaveLength(1);
    expect(seenBodies[0]).toMatchObject({ model: "grok-chat" });
    expect(seenBodies[0]).not.toHaveProperty("max_tokens");
  });

  it("openaiListModels with verify uses SSE first-token probing, classifies no_channel, and keeps allModels", async () => {
    const mock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "thinker-pro" }, { id: "dead-model" }] }), { status: 200 });
      }
      const req = JSON.parse(String(init?.body ?? "{}")) as { model?: string; stream?: boolean };
      expect(req.stream).toBe(true);
      if (req.model === "thinker-pro") {
        const sse = 'data: {"choices":[{"delta":{"reasoning_content":"step 1"}}]}\n\n';
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(JSON.stringify({ error: { message: "No available channel for model dead-model" } }), { status: 503 });
    });
    globalThis.fetch = mock as unknown as typeof fetch;

    const body = await run({ target: "openaiListModels", slot: "gemini", protocol: "openai", baseUrl: openai.baseUrl, apiKey: "k", verify: true });
    expect(body.ok).toBe(true);
    expect(body.result).toMatchObject({
      models: ["thinker-pro"],
      allModels: ["thinker-pro", "dead-model"],
      modelCount: 1,
      verified: true,
    });
    const statuses = (body.result as { statuses: Record<string, { ok: boolean; reason?: string }> }).statuses;
    expect(statuses["thinker-pro"].ok).toBe(true);
    expect(statuses["dead-model"]).toMatchObject({ ok: false, reason: "no_channel" });
  });

  it("a model probe surfaces the upstream error message", async () => {
    upstream({ error: { message: "model not found" } }, 404);
    expect((await run({ target: "utilityModel", ...openai })).error?.message).toBe("model not found");
  });

  it("a model probe falls back to the HTTP status when the error body has no message", async () => {
    upstream({}, 503);
    expect((await run({ target: "utilityModel", ...openai })).error?.message).toMatch(/^HTTP 503/);
  });

  it("verify streams init/probe/done SSE events, prioritizes selected models, and distinguishes 503 overload from no_channel", async () => {
    const probedOrder: string[] = [];
    const mock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
      probedOrder.push(req.model ?? "");
      if (req.model === "zzz-pinned") {
        return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(JSON.stringify({ error: { message: "Service temporarily overloaded" } }), { status: 503 });
    });
    globalThis.fetch = mock as unknown as typeof fetch;

    const app = new Hono();
    app.route("/settings", settingRoutes);
    const res = await app.request("/settings/test", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({
        target: "openaiListModels",
        baseUrl: openai.baseUrl,
        apiKey: "k",
        verify: true,
        models: ["aaa-busy", "zzz-pinned"],
        priorityModels: ["zzz-pinned"],
      }),
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    const sseText = await res.text();
    expect(sseText).toContain("event: init");
    expect(sseText).toContain("event: probe");
    expect(sseText).toContain("event: done");
    expect(probedOrder[0]).toBe("zzz-pinned");
    // Transient 503 overload without a channel error must be "error", not "no_channel".
    expect(sseText).toContain('"model":"aaa-busy"');
    expect(sseText).toContain('"reason":"error"');
  });

  it("verify short-circuits remaining model probes after an auth failure", async () => {
    const mock = vi.fn(async () => new Response(JSON.stringify({ error: { message: "Invalid API key" } }), { status: 401 }));
    globalThis.fetch = mock as unknown as typeof fetch;
    const models = Array.from({ length: 20 }, (_, i) => `model-${i}`);
    const body = await run({ target: "openaiListModels", baseUrl: openai.baseUrl, apiKey: "bad", verify: true, models });
    expect(body.ok).toBe(true);
    expect(body.result).toMatchObject({ authAborted: true, modelCount: 0 });
    // Concurrency is 4, so stopping on auth must prevent probing all 20 models.
    expect(mock.mock.calls.length).toBeLessThan(models.length);
  });
});
