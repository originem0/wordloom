import { aiCardsResponseSchema, aiDeepLayerSchema } from "../../shared/validation.js";
import {
  Semaphore,
  formatFetchError,
  getRelayConfig,
  runWithModelFallback,
  runJsonCall,
  runTextCall,
  acquireSemaphore,
  type JsonCall,
  type StreamCall,
  type ParsedCard,
  type RelaySlot,
} from "./ai-shared.js";
import { parseJsonLenient, normalizeCardsPayload, withCoreSchema } from "./ai-normalize.js";
import {
  CARDS_PROMPT,
  DEEP_PROMPT,
  getExplanationLanguageInstruction,
} from "./ai-prompts.js";
import { readSSE } from "../../shared/sse.js";

// ---------------------------------------------------------------------------
// Semaphores — independent from Gemini, split by route to avoid starvation
// ---------------------------------------------------------------------------

const openaiSemaphore = new Semaphore(3);      // cards, utility
const openaiDeepSemaphore = new Semaphore(2);   // deep analysis only

function slotModelKeys(slot: RelaySlot, route: string, kind: "primary" | "fallback"): string[] {
  if (slot === "openai") {
    return kind === "primary" ? [`${route}_openai_model`] : [`${route}_openai_fallback_model`];
  }
  return kind === "primary" ? [`${route}_model`] : [`${route}_fallback_model`];
}

function slotDirectModelKeys(slot: RelaySlot, route: string): string[] {
  if (slot === "openai") return [`${route}_openai_model`, "cards_openai_model"];
  return [`${route}_model`, "cards_model"];
}

function slotDirectFallbackKeys(slot: RelaySlot, route: string): string[] {
  if (slot === "openai") return [`${route}_openai_fallback_model`, "cards_openai_fallback_model"];
  return [`${route}_fallback_model`, "cards_fallback_model"];
}

// ---------------------------------------------------------------------------
// Core HTTP helper
// ---------------------------------------------------------------------------

/**
 * Build an OpenAI-compatible endpoint URL from a configured base URL.
 * Recognizes existing versioned / OpenAI-scoped suffixes (`/v1`, `/v2`, `/v3`,
 * `/v4`, `/v1beta/openai`, `/openai`) instead of blindly appending `/v1`.
 */
export function buildOpenaiEndpoint(
  baseUrlRaw: string,
  resource: "chat/completions" | "models",
): string {
  const baseUrl = baseUrlRaw.trim().replace(/\/+$/, "");
  // Strip accidentally pasted leaf paths so users pasting full chat/models URLs still work.
  const stripped = baseUrl.replace(/\/(chat\/completions|models)$/i, "");
  const hasVersionOrScope = /\/(?:v\d+(?:alpha\d*|beta\d*)?(?:\/openai)?|openai)$/i.test(stripped);
  return hasVersionOrScope ? `${stripped}/${resource}` : `${stripped}/v1/${resource}`;
}

/** Relays proxying Claude/Gemini over OpenAI format may emit `end_turn` or `STOP`. */
export function isOpenaiStopReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  const normalized = reason.trim().toLowerCase();
  return normalized === "stop" || normalized === "end_turn";
}

function parseSseTextFallback(raw: string): {
  assembled: string;
  reasoning: string;
  finishReason: string;
  sawDone: boolean;
  errorMessage: string;
} {
  let assembled = "";
  let reasoning = "";
  let finishReason = "";
  let sawDone = false;
  const chunks = raw.split(/\r?\n\r?\n/);
  for (const chunk of chunks) {
    const dataLines = chunk
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""));
    if (!dataLines.length) continue;
    const data = dataLines.join("\n");
    if (data === "[DONE]") {
      sawDone = true;
      break;
    }
    let packet: {
      error?: { message?: unknown };
      choices?: {
        delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown };
        message?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown };
        finish_reason?: unknown;
      }[];
    };
    try {
      packet = JSON.parse(data);
    } catch {
      continue;
    }
    if (packet.error) {
      const msg = typeof packet.error.message === "string" ? packet.error.message : "Provider stream failed";
      return { assembled, reasoning, finishReason, sawDone, errorMessage: msg };
    }
    const choice = packet.choices?.[0];
    const delta = choice?.delta?.content ?? choice?.message?.content;
    const deltaReason = choice?.delta?.reasoning_content ?? choice?.delta?.reasoning;
    if (typeof delta === "string" && delta) assembled += delta;
    if (typeof deltaReason === "string" && deltaReason) reasoning += deltaReason;
    if (typeof choice?.finish_reason === "string" && choice.finish_reason) {
      finishReason = choice.finish_reason;
    }
  }
  return { assembled, reasoning, finishReason, sawDone, errorMessage: "" };
}

async function getOpenaiConfig(slot: RelaySlot = "openai"): Promise<{ apiKey: string; chatUrl: string }> {
  const { apiKey, baseUrl: address } = await getRelayConfig(slot);
  if (!apiKey)
    throw new Error("OpenAI-compatible API Key not configured. Set it in AI Providers.");

  const baseUrl = address.replace(/\/+$/, "");
  if (!baseUrl)
    throw new Error("OpenAI-compatible Base URL not configured. Set it in AI Providers.");

  const chatUrl = buildOpenaiEndpoint(baseUrl, "chat/completions");

  return { apiKey, chatUrl };
}

/**
 * Sends an OpenAI-compatible chat completion using SSE streaming so relays and
 * reverse proxies keep the connection alive while reasoning models think, then
 * reassembles the visible `content` deltas. Falls back seamlessly when a relay
 * ignores `stream: true` and replies with a regular JSON envelope (or omits
 * `text/event-stream` on an SSE response).
 */
async function openaiChat(opts: {
  slot?: RelaySlot;
  model: string;
  messages: Array<{ role: string; content: string }>;
  /** Required on purpose: a call site that forgets it cannot be cancelled. */
  signal: AbortSignal;
}): Promise<string> {
  const { apiKey, chatUrl } = await getOpenaiConfig(opts.slot ?? "openai");

  let res: Response;
  try {
    res = await fetch(chatUrl, {
      redirect: "error",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: opts.model,
        stream: true,
        messages: opts.messages,
      }),
      signal: opts.signal,
    });
  } catch (err) {
    if (opts.signal.aborted) throw err;
    throw new Error(formatFetchError(err), { cause: err });
  }

  if (!res.ok) {
    const text = await res.text();
    let errMsg = `HTTP ${res.status}`;
    try {
      const body = JSON.parse(text);
      const code = [body?.error?.code, body?.error?.type].filter((s) => typeof s === "string").join(" ");
      if (/quota|billing|exceeded|insufficient/i.test(code)) errMsg = `Quota exhausted (HTTP ${res.status})`;
      else if (/auth|invalid.api.key/i.test(code)) errMsg = `Unauthorized (HTTP ${res.status})`;
      else if (body?.error?.message) errMsg = body.error.message;
    } catch {
      if (text.length < 300) errMsg += `: ${text}`;
    }
    throw new Error(errMsg);
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream") && res.body) {
    let assembled = "";
    let finishReason = "";
    let sawDone = false;
    for await (const frame of readSSE(res.body)) {
      opts.signal.throwIfAborted();
      if (frame.data === "[DONE]") {
        sawDone = true;
        break;
      }
      let packet: {
        error?: { message?: unknown };
        choices?: {
          delta?: { content?: unknown };
          message?: { content?: unknown };
          finish_reason?: unknown;
        }[];
      };
      try {
        packet = JSON.parse(frame.data);
      } catch {
        continue;
      }
      if (packet.error) {
        const msg = typeof packet.error.message === "string" ? packet.error.message : "Provider stream failed";
        throw new Error(msg);
      }
      const choice = packet.choices?.[0];
      const delta = choice?.delta?.content ?? choice?.message?.content;
      if (typeof delta === "string" && delta) assembled += delta;
      if (typeof choice?.finish_reason === "string" && choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
    }
    if (finishReason.toLowerCase() === "length") {
      throw new Error("OpenAI stream truncated (finish_reason=length)");
    }
    if (!assembled) {
      throw new Error(sawDone || finishReason ? "OpenAI stream returned empty content" : "OpenAI stream ended early");
    }
    return assembled;
  }

  const text = await res.text();
  const trimmed = text.trimStart();
  if (!contentType.includes("application/json") && (trimmed.startsWith("data:") || trimmed.startsWith(":"))) {
    const parsedSse = parseSseTextFallback(text);
    if (parsedSse.errorMessage) throw new Error(parsedSse.errorMessage);
    if (parsedSse.finishReason.toLowerCase() === "length") {
      throw new Error("OpenAI stream truncated (finish_reason=length)");
    }
    if (!parsedSse.assembled) {
      throw new Error(
        parsedSse.sawDone || parsedSse.finishReason
          ? "OpenAI stream returned empty content"
          : "OpenAI stream ended early",
      );
    }
    return parsedSse.assembled;
  }

  const body = JSON.parse(text);
  const choice = body?.choices?.[0];
  if (typeof choice?.finish_reason === "string" && choice.finish_reason.toLowerCase() === "length") {
    throw new Error("OpenAI response truncated (finish_reason=length)");
  }
  const content = choice?.message?.content;
  if (typeof content !== "string") {
    throw new Error("OpenAI response missing choices[0].message.content");
  }
  return content;
}

// ---------------------------------------------------------------------------
// openaiGenerateCards
// ---------------------------------------------------------------------------

export async function openaiGenerateCards(
  words: string[], signal?: AbortSignal, slot: RelaySlot = "openai",
): Promise<{ success: ParsedCard[]; failed: { word: string; error: string }[] }> {
  await acquireSemaphore(openaiSemaphore);
  try {
    const languageInstruction = await getExplanationLanguageInstruction();
    return await runWithModelFallback({
      primaryKeys: slotModelKeys(slot, "cards", "primary"),
      primaryFallback: "",
      fallbackKeys: slotModelKeys(slot, "cards", "fallback"),
      label: "generateCards (OpenAI)", signal,
      run: async (model, signal) => {
        const text = await openaiChat({
          slot,
          signal,
          model,
          messages: [
            {
              role: "system",
              content: `${CARDS_PROMPT}\n\nLanguage preference: ${languageInstruction}\n\nRespond in JSON only. No markdown fences, no explanation — just the JSON array.`,
            },
            {
              role: "user",
              content: `Words to analyze: ${JSON.stringify(words)}`,
            },
          ],
        });

        let parsed: unknown;
        try {
          parsed = parseJsonLenient(text);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          throw new Error(`Failed to parse OpenAI JSON response: ${msg}`);
        }

        parsed = normalizeCardsPayload(parsed);

        const result = aiCardsResponseSchema.safeParse(parsed);
        if (result.success) {
          return { success: result.data as ParsedCard[], failed: [] };
        }

        const rawArray = Array.isArray(parsed) ? parsed : [];
        const success: ParsedCard[] = [];
        const failed: { word: string; error: string }[] = [];

        for (const item of rawArray) {
          const single = aiCardsResponseSchema.element.safeParse(item);
          if (single.success) {
            success.push(single.data as ParsedCard);
          } else {
            const word =
              typeof item === "object" && item !== null && "word" in item
                ? String((item as { word: unknown }).word)
                : "unknown";
            failed.push({ word, error: "Validation failed" });
          }
        }

        const returnedWords = new Set(
          [...success.map((c) => c.word), ...failed.map((f) => f.word)].map(
            (w) => w.toLowerCase(),
          ),
        );
        for (const w of words) {
          if (!returnedWords.has(w.toLowerCase())) {
            failed.push({ word: w, error: "Not returned by AI" });
          }
        }

        return { success, failed };
      },
    });
  } finally {
    openaiSemaphore.release();
  }
}

// ---------------------------------------------------------------------------
// openaiGenerateDeepLayer
// ---------------------------------------------------------------------------

export async function openaiGenerateDeepLayer(
  word: string, signal?: AbortSignal, slot: RelaySlot = "openai",
): Promise<{
  familyComparison: unknown[];
  familyBoundaryNote?: string;
  familyAxes?: string;
  familyChoiceRule?: string;
  schemaAnalysis?: unknown;
  boundaryTests: unknown[];
}> {
  await acquireSemaphore(openaiDeepSemaphore);
  try {
    const languageInstruction = await getExplanationLanguageInstruction();
    return await runWithModelFallback({
      primaryKeys: slotModelKeys(slot, "deep", "primary"),
      primaryFallback: "",
      fallbackKeys: slotModelKeys(slot, "deep", "fallback"),
      label: "generateDeepLayer (OpenAI)", signal,
      timeoutMultiplier: 2,
      // Deep analysis already gets 2× the base timeout; if a slow model exhausts
      // the entire budget, switch straight to the fallback instead of waiting 3×.
      retryOnTimeout: false,
      run: async (model, signal) => {
        const text = await openaiChat({
          slot,
          signal,
          model,
          messages: [
            {
              role: "system",
              content: `${DEEP_PROMPT}\n\nLanguage preference: ${languageInstruction}\n\nRespond in JSON only. No markdown fences, no explanation — just the JSON object.`,
            },
            {
              role: "user",
              content: `Word: "${word}"`,
            },
          ],
        });

        let parsed: unknown;
        try {
          parsed = parseJsonLenient(text);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          throw new Error(`Failed to parse deep layer JSON: ${msg}`);
        }

        const result = aiDeepLayerSchema.safeParse(parsed);
        if (!result.success) {
          throw new Error(`Deep layer validation failed for "${word}"`);
        }

        return withCoreSchema(result.data);
      },
    });
  } finally {
    openaiDeepSemaphore.release();
  }
}

// ---------------------------------------------------------------------------
// openaiExtractWords
// ---------------------------------------------------------------------------

export async function openaiExtractWords(text: string, slot: RelaySlot = "openai"): Promise<string[]> {
  await acquireSemaphore(openaiSemaphore);
  try {
    return await runWithModelFallback({
      primaryKeys: slotModelKeys(slot, "utility", "primary"),
      primaryFallback: "",
      fallbackKeys: slotModelKeys(slot, "utility", "fallback"),
      label: "extractWords (OpenAI)",
      run: async (model, signal) => {
        const raw = await openaiChat({
          slot,
          signal,
          model,
          messages: [
            {
              role: "user",
              content: `Extract English words worth studying from the following text. Exclude common/simple words (the, is, a, it, etc.). Focus on vocabulary useful for intermediate-to-advanced English learners.

Return a JSON array of strings (just the words). No explanation, just the JSON array.

Text:
${text}`,
            },
          ],
        });

        let parsed: unknown;
        try {
          parsed = parseJsonLenient(raw);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          throw new Error(`Failed to parse extracted words JSON: ${msg}`);
        }

        if (!Array.isArray(parsed)) return [];
        return parsed.filter((w): w is string => typeof w === "string");
      },
    });
  } finally {
    openaiSemaphore.release();
  }
}

// ---------------------------------------------------------------------------
// openaiJson — one attempt; the task that asked validates the answer
// ---------------------------------------------------------------------------

export async function openaiJson(opts: JsonCall, slot: RelaySlot = "openai"): Promise<unknown> {
  return runJsonCall({
    semaphore: openaiSemaphore,
    modelKeys: slotDirectModelKeys(slot, opts.route),
    fallbackKeys: slotDirectFallbackKeys(slot, opts.route),
    defaultModel: "",
    label: `${opts.label} (OpenAI)`,
    signal: opts.signal,
    retryFast: opts.retryFast,
    run: (model, signal) =>
      openaiChat({
        slot,
        signal,
        model,
        messages: [
          {
            role: "system",
            content: `${opts.system}\n\nRespond in JSON only. No markdown fences, no explanation — just the JSON object.`,
          },
          { role: "user", content: opts.user },
        ],
      }),
  });
}

/** Uses the same provider, model and slot as the JSON path, without buffering
 *  a whole reply. Once a delta has arrived a retry would repeat visible words. */
export async function openaiTextStream(opts: StreamCall, slot: RelaySlot = "openai"): Promise<string> {
  let received = false;
  return runTextCall({
    semaphore: openaiSemaphore,
    modelKeys: slotDirectModelKeys(slot, opts.route),
    fallbackKeys: slotDirectFallbackKeys(slot, opts.route),
    defaultModel: "",
    label: `${opts.label} (OpenAI)`,
    signal: opts.signal,
    retryFast: opts.retryFast,
    canRetry: () => !received,
    run: async (model, signal) => {
      const { apiKey, chatUrl } = await getOpenaiConfig(slot);
      let res: Response;
      try {
        res = await fetch(chatUrl, {
          redirect: "error",
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model, stream: true, messages: [{ role: "system", content: opts.system }, { role: "user", content: opts.user }] }),
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw err;
        throw new Error(formatFetchError(err), { cause: err });
      }
      if (!res.ok) {
        // Preserve only a fixed error class. A quota 429 is not transient,
        // and an upstream message may quote the learner's private words.
        const body = await res.json().catch(() => null) as { error?: { code?: unknown; type?: unknown } } | null;
        const code = [body?.error?.code, body?.error?.type].filter((s) => typeof s === "string").join(" ");
        if (/quota|billing|exceeded|insufficient/i.test(code)) throw new Error(`Quota exhausted (HTTP ${res.status})`);
        if (/auth|invalid.api.key/i.test(code)) throw new Error(`Unauthorized (HTTP ${res.status})`);
        throw new Error(`HTTP ${res.status}`);
      }
      if (!res.body) throw new Error("Missing response stream");
      let text = "";
      let finished = false;
      // Some compatible gateways ignore stream:true and return the normal
      // envelope. It is still the same call and model, just one complete delta.
      if (res.headers.get("content-type")?.includes("application/json")) {
        const body = await res.json() as { choices?: { finish_reason?: string; message?: { content?: string } }[] };
        if (!isOpenaiStopReason(body.choices?.[0]?.finish_reason)) throw new Error("Incomplete reply");
        const content = body.choices?.[0]?.message?.content;
        if (typeof content !== "string" || !content.trim()) throw new Error("Missing reply");
        if (content.length > 8000) throw new Error("Reply too long");
        received = true;
        await opts.onDelta(content);
        return content;
      }
      for await (const frame of readSSE(res.body)) {
        signal.throwIfAborted();
        if (frame.data === "[DONE]") { finished = true; break; }
        let packet: { error?: unknown; choices?: { delta?: { content?: unknown }; message?: { content?: unknown }; finish_reason?: string | null }[] };
        try {
          packet = JSON.parse(frame.data) as typeof packet;
        } catch {
          continue;
        }
        if (packet.error) throw new Error("Provider stream failed");
        const choice = packet.choices?.[0];
        if (choice?.finish_reason && !isOpenaiStopReason(choice.finish_reason)) throw new Error("Incomplete reply");
        if (choice?.finish_reason) finished = true;
        const delta = choice?.delta?.content ?? choice?.message?.content;
        if (typeof delta !== "string" || !delta) continue;
        received = true;
        text += delta;
        if (text.length > 8000) throw new Error("Reply too long");
        await opts.onDelta(delta);
      }
      if (!finished || !text.trim()) throw new Error("Reply stream ended early");
      return text;
    },
  });
}
