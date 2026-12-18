import { geminiTransport } from "./gemini-transport.js";
import { aiCardsResponseSchema, aiDeepLayerSchema } from "../../shared/validation.js";
import {
  Semaphore,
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

// ---------------------------------------------------------------------------
// Semaphores — limits concurrent Gemini API calls
// ---------------------------------------------------------------------------

const geminiSemaphore = new Semaphore(3);       // cards, utility
const geminiDeepSemaphore = new Semaphore(2);   // deep analysis only

// ---------------------------------------------------------------------------
// Gemini client
// ---------------------------------------------------------------------------

function geminiSlotModelKeys(slot: RelaySlot, route: string, kind: "primary" | "fallback"): string[] {
  if (slot === "openai") {
    return kind === "primary" ? [`${route}_openai_model`] : [`${route}_openai_fallback_model`];
  }
  return kind === "primary"
    ? [`${route}_model`, "general_model"]
    : [`${route}_fallback_model`, "general_fallback_model"];
}

function geminiSlotDirectKeys(slot: RelaySlot, route: string): string[] {
  if (slot === "openai") return [`${route}_openai_model`, "cards_openai_model"];
  return [`${route}_model`, "cards_model", "general_model"];
}

function geminiSlotDirectFallbackKeys(slot: RelaySlot, route: string): string[] {
  if (slot === "openai") return [`${route}_openai_fallback_model`, "cards_openai_fallback_model"];
  return [`${route}_fallback_model`, "cards_fallback_model", "general_fallback_model"];
}

async function getClient(slot: RelaySlot = "gemini") {
  const { apiKey, baseUrl } = await getRelayConfig(slot);
  if (!apiKey)
    throw new Error("Gemini API Key not configured. Set it in AI Providers.");
  return geminiTransport(apiKey, baseUrl);
}

// ---------------------------------------------------------------------------
// geminiGenerateCards — surface + middle layers
// ---------------------------------------------------------------------------

export async function geminiGenerateCards(
  words: string[], signal?: AbortSignal, slot: RelaySlot = "gemini",
): Promise<{ success: ParsedCard[]; failed: { word: string; error: string }[] }> {
  await acquireSemaphore(geminiSemaphore);
  try {
    const languageInstruction = await getExplanationLanguageInstruction();
    return await runWithModelFallback({
      primaryKeys: geminiSlotModelKeys(slot, "cards", "primary"),
      primaryFallback: "gemini-2.5-flash",
      fallbackKeys: geminiSlotModelKeys(slot, "cards", "fallback"),
      label: "generateCards", signal,
      run: async (model, signal) => {
        const ai = await getClient(slot);
        const response = await ai.generateContent({
          model,
          contents: `${CARDS_PROMPT}\n\nLanguage preference: ${languageInstruction}\n\nWords to analyze: ${JSON.stringify(words)}`,
          config: {
            abortSignal: signal,
            responseMimeType: "application/json",
          },
        });

        const text = response.text ?? "[]";
        let parsed: unknown;
        try {
          parsed = parseJsonLenient(text);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          throw new Error(`Failed to parse Gemini JSON response: ${msg}`);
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
    geminiSemaphore.release();
  }
}

// ---------------------------------------------------------------------------
// geminiGenerateDeepLayer
// ---------------------------------------------------------------------------

export async function geminiGenerateDeepLayer(
  word: string, signal?: AbortSignal, slot: RelaySlot = "gemini",
): Promise<{
  familyComparison: unknown[];
  familyBoundaryNote?: string;
  familyAxes?: string;
  familyChoiceRule?: string;
  schemaAnalysis?: unknown;
  boundaryTests: unknown[];
}> {
  await acquireSemaphore(geminiDeepSemaphore);
  try {
    const languageInstruction = await getExplanationLanguageInstruction();
    return await runWithModelFallback({
      primaryKeys: geminiSlotModelKeys(slot, "deep", "primary"),
      primaryFallback: "gemini-2.5-flash",
      fallbackKeys: geminiSlotModelKeys(slot, "deep", "fallback"),
      label: "generateDeepLayer", signal,
      timeoutMultiplier: 2,
      // Deep analysis already gets 2× the base timeout; if a slow model exhausts
      // the entire budget, switch straight to the fallback instead of waiting 3×.
      retryOnTimeout: false,
      run: async (model, signal) => {
        const ai = await getClient(slot);
        const response = await ai.generateContent({
          model,
          contents: `${DEEP_PROMPT}\n\nLanguage preference: ${languageInstruction}\n\nWord: "${word}"`,
          config: {
            abortSignal: signal,
            responseMimeType: "application/json",
          },
        });

        const text = response.text ?? "{}";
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
    geminiDeepSemaphore.release();
  }
}

// ---------------------------------------------------------------------------
// geminiExtractWords
// ---------------------------------------------------------------------------

export async function geminiExtractWords(text: string, slot: RelaySlot = "gemini"): Promise<string[]> {
  await acquireSemaphore(geminiSemaphore);
  try {
    return await runWithModelFallback({
      primaryKeys: geminiSlotModelKeys(slot, "utility", "primary"),
      primaryFallback: "gemini-2.5-flash",
      fallbackKeys: geminiSlotModelKeys(slot, "utility", "fallback"),
      label: "extractWords",
      run: async (model, signal) => {
        const ai = await getClient(slot);
        const response = await ai.generateContent({
          model,
          contents: `Extract English words worth studying from the following text. Exclude common/simple words (the, is, a, it, etc.). Focus on vocabulary useful for intermediate-to-advanced English learners.

Return a JSON array of strings (just the words).

Text:
${text}`,
          config: {
            abortSignal: signal,
            responseMimeType: "application/json",
          },
        });

        const raw = response.text ?? "[]";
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
    geminiSemaphore.release();
  }
}

// ---------------------------------------------------------------------------
// geminiJson — one attempt; the task that asked validates the answer
// ---------------------------------------------------------------------------

export async function geminiJson(opts: JsonCall, slot: RelaySlot = "gemini"): Promise<unknown> {
  return runJsonCall({
    semaphore: geminiSemaphore,
    modelKeys: geminiSlotDirectKeys(slot, opts.route),
    fallbackKeys: geminiSlotDirectFallbackKeys(slot, opts.route),
    defaultModel: "gemini-2.5-flash",
    label: opts.label,
    signal: opts.signal,
    retryFast: opts.retryFast,
    run: async (model, signal) => {
      const ai = await getClient(slot);
      const response = await ai.generateContent({
        model,
        contents: opts.user,
        config: { abortSignal: signal, responseMimeType: "application/json", systemInstruction: opts.system },
      });
      return response.text ?? "";
    },
  });
}

export async function geminiTextStream(opts: StreamCall, slot: RelaySlot = "gemini"): Promise<string> {
  let received = false;
  return runTextCall({
    semaphore: geminiSemaphore,
    modelKeys: geminiSlotDirectKeys(slot, opts.route),
    fallbackKeys: geminiSlotDirectFallbackKeys(slot, opts.route),
    defaultModel: "gemini-2.5-flash",
    label: opts.label,
    signal: opts.signal,
    retryFast: opts.retryFast,
    canRetry: () => !received,
    run: async (model, signal) => {
      const ai = await getClient(slot);
      const stream = await ai.generateContentStream({ model, contents: opts.user, config: { abortSignal: signal, systemInstruction: opts.system } });
      let text = "";
      let finished = false;
      for await (const part of stream) {
        signal.throwIfAborted();
        const reason = String(part.candidates?.[0]?.finishReason ?? "");
        if (reason === "STOP") finished = true;
        if (reason && reason !== "STOP" && reason !== "FINISH_REASON_UNSPECIFIED") throw new Error("Incomplete reply");
        if (!part.text) continue;
        received = true;
        text += part.text;
        if (text.length > 8000) throw new Error("Reply too long");
        await opts.onDelta(part.text);
      }
      if (!finished || !text.trim()) throw new Error("Incomplete reply");
      return text;
    },
  });
}
