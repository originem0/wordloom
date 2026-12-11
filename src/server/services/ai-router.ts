import { getFirstSetting, getRelayConfig, type JsonCall, type StreamCall, type ParsedCard, type RelayProtocol, type RelaySlot } from "./ai-shared.js";
import {
  geminiGenerateCards,
  geminiGenerateDeepLayer,
  geminiExtractWords,
  geminiJson,
  geminiTextStream,
} from "./gemini.js";
import {
  openaiGenerateCards,
  openaiGenerateDeepLayer,
  openaiExtractWords,
  openaiJson,
  openaiTextStream,
} from "./openai-compat.js";

// ---------------------------------------------------------------------------
// Relay slot & protocol resolution
// ---------------------------------------------------------------------------

/** `borrow` names a route whose relay slot is used while this one has none. */
async function getSlot(route: string, borrow?: string): Promise<RelaySlot> {
  const keys = [`${route}_provider`, ...(borrow ? [`${borrow}_provider`] : [])];
  const val = (await getFirstSetting(keys)).toLowerCase();
  return val === "openai" ? "openai" : "gemini";
}

async function resolveRoute(route: string, borrow?: string): Promise<{ slot: RelaySlot; protocol: RelayProtocol }> {
  const slot = await getSlot(route, borrow);
  const { protocol } = await getRelayConfig(slot);
  return { slot, protocol };
}

// ---------------------------------------------------------------------------
// Routed exports — same signatures as before, now protocol-independent per slot
// ---------------------------------------------------------------------------

export async function generateCards(
  words: string[], signal?: AbortSignal,
): Promise<{ success: ParsedCard[]; failed: { word: string; error: string }[] }> {
  const { slot, protocol } = await resolveRoute("cards");
  if (protocol === "openai") {
    return openaiGenerateCards(words, signal, slot);
  }
  return geminiGenerateCards(words, signal, slot);
}

export async function generateDeepLayer(
  word: string, signal?: AbortSignal,
): Promise<{
  familyComparison: unknown[];
  familyBoundaryNote?: string;
  familyAxes?: string;
  familyChoiceRule?: string;
  schemaAnalysis?: unknown;
  boundaryTests: unknown[];
}> {
  const { slot, protocol } = await resolveRoute("deep");
  if (protocol === "openai") {
    return openaiGenerateDeepLayer(word, signal, slot);
  }
  return geminiGenerateDeepLayer(word, signal, slot);
}

export async function extractWords(text: string): Promise<string[]> {
  const { slot, protocol } = await resolveRoute("utility");
  if (protocol === "openai") {
    return openaiExtractWords(text, slot);
  }
  return geminiExtractWords(text, slot);
}

/**
 * One attempt for a task that brings its own prompt and validates the answer.
 * A route with no settings of its own runs on the cards route's.
 */
export async function generateJson(route: string, opts: Omit<JsonCall, "route">): Promise<unknown> {
  const { slot, protocol } = await resolveRoute(route, "cards");
  return protocol === "openai" ? openaiJson({ route, ...opts }, slot) : geminiJson({ route, ...opts }, slot);
}

export async function generateTextStream(route: string, opts: Omit<StreamCall, "route">): Promise<string> {
  const { slot, protocol } = await resolveRoute(route, "cards");
  return protocol === "openai" ? openaiTextStream({ route, ...opts }, slot) : geminiTextStream({ route, ...opts }, slot);
}
