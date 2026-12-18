import { setTimeout as delay } from "node:timers/promises";
import { db } from "../db/index.js";
import { settings } from "../db/schema.js";
import { eq, inArray } from "drizzle-orm";
import { Semaphore } from "./semaphore.js";
import { parseJsonLenient } from "./ai-normalize.js";
import { DEFAULT_API_MAX_RETRIES, DEFAULT_API_TIMEOUT_MS } from "../../shared/defaults.js";

// Re-export so providers can create their own instances
export { Semaphore };

// ---------------------------------------------------------------------------
// Unified error code — replaces provider-specific "GEMINI_BUSY" etc.
// ---------------------------------------------------------------------------

export const AI_BUSY = "AI_BUSY";

// ---------------------------------------------------------------------------
// Settings helpers
// ---------------------------------------------------------------------------

export type RelaySlot = "gemini" | "openai";
export type RelayProtocol = "openai" | "gemini";

export async function getSetting(key: string): Promise<string> {
  const row = await db
    .select()
    .from(settings)
    .where(eq(settings.key, key))
    .get();
  return row?.value ?? "";
}

export async function getProviderCredentials(provider: RelaySlot) {
  const key = provider + "_api_key";
  const url = provider + "_base_url";
  const rows = await db.select().from(settings).where(inArray(settings.key, [key, url])).all();
  const values = Object.fromEntries(rows.map((row) => [row.key, row.value.trim()]));
  return { apiKey: values[key] ?? "", baseUrl: values[url] ?? "" };
}

/**
 * Resolve credentials and wire protocol for a relay slot.
 * Slot 1 stores under `gemini_*` and Slot 2 under `openai_*` for seamless
 * backwards compatibility, while either slot can run OpenAI-compatible or
 * Gemini-native protocol via `${slot}_protocol`.
 */
export async function getRelayConfig(slot: RelaySlot): Promise<{
  slot: RelaySlot;
  apiKey: string;
  baseUrl: string;
  protocol: RelayProtocol;
  name: string;
}> {
  const keyCol = `${slot}_api_key`;
  const urlCol = `${slot}_base_url`;
  const protoCol = `${slot}_protocol`;
  const nameCol = `${slot}_name`;
  const rows = await db
    .select()
    .from(settings)
    .where(inArray(settings.key, [keyCol, urlCol, protoCol, nameCol]))
    .all();
  const values = Object.fromEntries(rows.map((row) => [row.key, row.value.trim()]));
  const rawProto = (values[protoCol] ?? "").toLowerCase();
  const protocol: RelayProtocol =
    rawProto === "openai" || rawProto === "gemini"
      ? rawProto
      : slot === "gemini"
        ? "gemini"
        : "openai";
  return {
    slot,
    apiKey: values[keyCol] ?? "",
    baseUrl: values[urlCol] ?? "",
    protocol,
    name: values[nameCol] ?? "",
  };
}

export function providerOrigin(protocolOrSlot: string, base: string): string | null {
  if (!base.trim()) return protocolOrSlot === "gemini" ? "https://generativelanguage.googleapis.com" : "";
  try {
    const url = new URL(base);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.origin : null;
  } catch { return null; }
}

export async function getFirstSetting(keys: string[]): Promise<string> {
  for (const key of keys) {
    const value = (await getSetting(key)).trim();
    if (value) return value;
  }
  return "";
}

export function parsePositiveInt(raw: string, fallback: number, min: number, max: number): number {
  // An unset setting reads as "", and Number("") is 0, not NaN: taken for a
  // number it would be clamped up to `min` instead of falling back.
  if (!raw.trim()) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export async function getRuntimeSettings(): Promise<{ timeoutMs: number; maxRetries: number }> {
  return {
    timeoutMs: parsePositiveInt(await getSetting("api_timeout_ms"), DEFAULT_API_TIMEOUT_MS, 5_000, 300_000),
    maxRetries: parsePositiveInt(await getSetting("api_max_retries"), DEFAULT_API_MAX_RETRIES, 1, 6),
  };
}

// ---------------------------------------------------------------------------
// Environment proxy detection & network error formatting
// ---------------------------------------------------------------------------

export interface EnvProxyStatus {
  configured: boolean;
  enabled: boolean;
  hostLabel: string | null;
}

/**
 * Inspect whether an outbound HTTP(S) proxy is configured in the environment
 * and whether Node's built-in fetch is actually using it. Never exposes proxy
 * credentials — only `host:port` is returned for logs/hints.
 */
export function getEnvProxyStatus(
  env: NodeJS.ProcessEnv = process.env,
  execArgv: string[] = process.execArgv,
): EnvProxyStatus {
  const raw = (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || "").trim();
  if (!raw) return { configured: false, enabled: false, hostLabel: null };
  let hostLabel: string | null = null;
  try {
    const parsed = new URL(raw);
    hostLabel = parsed.host || null;
  } catch {
    hostLabel = null;
  }
  const enabled = env.NODE_USE_ENV_PROXY === "1" || execArgv.includes("--use-env-proxy");
  return { configured: true, enabled, hostLabel };
}

/** Unwrap undici's opaque "fetch failed" into its root cause + proxy hint if relevant. */
export function formatFetchError(err: unknown): string {
  const base = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined;
  const causeObj = cause && typeof cause === "object" ? (cause as { code?: unknown; message?: unknown }) : null;
  const code = typeof causeObj?.code === "string" ? causeObj.code : "";
  const detail = code && !base.includes(code) ? `${base} (${code})` : base;
  if (/fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|terminated/i.test(detail)) {
    const proxy = getEnvProxyStatus();
    if (proxy.configured && !proxy.enabled) {
      const target = proxy.hostLabel ? ` (${proxy.hostLabel})` : "";
      return `${detail} — proxy env var detected${target} but NODE_USE_ENV_PROXY=1 is not enabled; start with pnpm start or NODE_USE_ENV_PROXY=1`;
    }
  }
  return detail;
}

// ---------------------------------------------------------------------------
// Retry with exponential back-off
// ---------------------------------------------------------------------------

export async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  maxRetries = 3,
  initialDelay = 2000,
  signal?: AbortSignal,
  opts: { retryOnTimeout?: boolean } = {},
): Promise<T> {
  const { retryOnTimeout = true } = opts;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    signal?.throwIfAborted();
    try {
      return await fn();
    } catch (error: unknown) {
      signal?.throwIfAborted();
      lastError = error;
      const msg =
        error instanceof Error ? error.message : String(error);
      const isTimeout = /^timeout after \d+ms$/i.test(msg);
      if (isTimeout && !retryOnTimeout) throw error;
      // Only retry on transient errors (including mid-stream `terminated` disconnects)
      const shouldRetry =
        /502|503|504|524|overloaded|429|rate.limit|UNAVAILABLE|network|timeout|fetch|ECONNRESET|terminated|socket|SSL|TLS|eof|abort|getoxsrf|stream ended early/i.test(
          msg,
        );
      // Never retry on quota/billing/auth errors
      const noRetry =
        /exceeded|quota|billing|insufficient|unauthorized|forbidden|invalid.api.key|RPD|RPM|TPM|TPD/i.test(msg);
      if (!shouldRetry || noRetry || attempt === maxRetries - 1) throw error;
      const delayMs = initialDelay * Math.pow(2, attempt);
      console.log(`Retry ${attempt + 1}/${maxRetries} in ${delayMs}ms — ${msg.slice(0, 200)}`);
      await delay(delayMs, undefined, { signal });
    }
  }
  throw lastError;
}

// ---------------------------------------------------------------------------
// Timeout wrapper
// ---------------------------------------------------------------------------

// The deadline does not just stop waiting — it aborts the work. A bare
// Promise.race left the upstream request running (and billing) after we gave
// up on it, and each retry then stacked another live request on top, so the
// semaphore's concurrency cap stopped meaning anything.
export async function withTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<T> {
  callerSignal?.throwIfAborted();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`timeout after ${timeoutMs}ms`);
      controller.abort(err);
      reject(err);
    }, timeoutMs);
    cancel = () => {
      const err = callerSignal?.reason ?? new DOMException("Aborted", "AbortError");
      controller.abort(err);
      reject(err);
    };
    if (callerSignal?.aborted) cancel();
    else callerSignal?.addEventListener("abort", cancel, { once: true });
  });
  try {
    controller.signal.throwIfAborted();
    return await Promise.race([work(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
    if (cancel) callerSignal?.removeEventListener("abort", cancel);
  }
}

export async function runWithRetries<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMultiplier = 1,
  signal?: AbortSignal,
  opts: { retryOnTimeout?: boolean } = {},
): Promise<T> {
  const { timeoutMs, maxRetries } = await getRuntimeSettings();
  const effectiveTimeout = Math.round(timeoutMs * timeoutMultiplier);
  return await retryWithBackoff(
    () => withTimeout(fn, effectiveTimeout, signal),
    maxRetries, 2000, signal, opts,
  );
}

// ---------------------------------------------------------------------------
// Model preference + fallback runner
// ---------------------------------------------------------------------------

export async function getModelPreference(
  primaryKeys: string[],
  primaryFallback: string,
  fallbackKeys: string[],
): Promise<{ primary: string; fallback: string | null }> {
  const primary = ((await getFirstSetting(primaryKeys)) || primaryFallback).trim();
  const fallback = (await getFirstSetting(fallbackKeys)).trim();
  return {
    primary,
    fallback: fallback && fallback !== primary ? fallback : null,
  };
}

export async function runWithModelFallback<T>(opts: {
  primaryKeys: string[];
  primaryFallback: string;
  fallbackKeys: string[];
  label: string;
  /** `signal` aborts when this attempt times out — pass it to the HTTP call. */
  run: (model: string, signal: AbortSignal) => Promise<T>;
  timeoutMultiplier?: number;
  /** Set false for long single-shot calls (e.g. deep analysis) so a full timeout fails over to the fallback model instead of repeating 3 × 120s. */
  retryOnTimeout?: boolean;
  signal?: AbortSignal;
}): Promise<T> {
  const pref = await getModelPreference(opts.primaryKeys, opts.primaryFallback, opts.fallbackKeys);
  const mult = opts.timeoutMultiplier ?? 1;
  const retryOpts = { retryOnTimeout: opts.retryOnTimeout ?? true };

  if (!pref.primary) {
    throw new Error(`No model configured for ${opts.label}. Set it in AI Providers.`);
  }

  try {
    return await runWithRetries((signal) => opts.run(pref.primary, signal), mult, opts.signal, retryOpts);
  } catch (primaryError) {
    opts.signal?.throwIfAborted();
    if (!pref.fallback) throw primaryError;
    const pMsg = primaryError instanceof Error ? primaryError.message : String(primaryError);
    console.warn(`${opts.label}: primary model ${pref.primary} failed (${pMsg.slice(0, 150)}), trying fallback ${pref.fallback}`);
    try {
      return await runWithRetries((signal) => opts.run(pref.fallback!, signal), mult, opts.signal, retryOpts);
    } catch (fallbackError) {
      const p = primaryError instanceof Error ? primaryError.message : String(primaryError);
      const f = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      throw new Error(`${opts.label} failed on primary (${pref.primary}): ${p}; fallback (${pref.fallback}): ${f}`);
    }
  }
}

// ---------------------------------------------------------------------------
// One attempt — for calls an HTTP request is waiting on
// ---------------------------------------------------------------------------

/** A call that returns whatever JSON the model wrote; the caller validates it. */
export interface JsonCall {
  /** Settings prefix. Keys left empty fall back to the cards route's. */
  route: string;
  system: string;
  user: string;
  label: string;
  signal?: AbortSignal;
  /** Opted into only by conversations, before any output has been shown. */
  retryFast?: boolean;
}

export interface StreamCall extends JsonCall {
  onDelta: (text: string) => Promise<void>;
}

// The request waiting on this sits behind a reverse proxy, and nginx gives up
// after 60 s by default. This leaves room for the server to answer cleanly
// instead of the proxy cutting the connection in half. When a fallback model
// is configured, the primary gets a bounded first slice so the fallback still
// has room to answer inside the same 45 s budget.
const JSON_CALL_TIMEOUT_MS = 45_000;
const DIRECT_PRIMARY_SLICE_MS = 25_000;

interface DirectCall {
  semaphore: Semaphore;
  modelKeys: string[];
  fallbackKeys?: string[];
  defaultModel: string;
  label: string;
  run: (model: string, signal: AbortSignal) => Promise<string>;
  signal?: AbortSignal;
  retryFast?: boolean;
  canRetry?: () => boolean;
}

/** A shared slot and deadline for JSON and streaming calls, with optional
 *  failover to a configured fallback model before any output has streamed. */
export async function runTextCall(opts: DirectCall): Promise<string> {
  const model = (await getFirstSetting(opts.modelKeys)) || opts.defaultModel;
  if (!model) throw new Error(`No model configured for ${opts.label}. Set it in AI Providers.`);
  const rawFallback = opts.fallbackKeys?.length ? (await getFirstSetting(opts.fallbackKeys)).trim() : "";
  const fallback = rawFallback && rawFallback !== model ? rawFallback : null;

  // The wait for a slot runs on the same clock as the call. Taken before the
  // clock started, a call queued behind a batch of cards could hold its
  // request for the queue's 30 s and then for the full 45 s on top.
  return withTimeout(async (signal) => {
    await acquireSemaphore(opts.semaphore);
    try {
      signal.throwIfAborted();
      const isPermanent = (err: unknown) => {
        const message = err instanceof Error ? err.message : "";
        return (
          err instanceof SyntaxError
          || /\bHTTP 40[013]\b/.test(message)
          || /quota|billing|exceeded|insufficient|unauthorized|forbidden|invalid.api.key/i.test(message)
        );
      };
      const isTransient = (err: unknown) => {
        const message = err instanceof Error ? err.message : "";
        return /\b(?:404|408|429|500|502|503|504|520|522|524)\b|timeout|network|fetch|ECONNRESET|terminated|socket|eof|stream failed|ended early|Missing reply|no channel|unavailable|overloaded/i.test(message);
      };

      if (!fallback) {
        const started = Date.now();
        try {
          return await opts.run(model, signal);
        } catch (err) {
          if (
            !opts.retryFast
            || signal.aborted
            || Date.now() - started >= 5000
            || !isTransient(err)
            || isPermanent(err)
            || opts.canRetry?.() === false
          ) {
            throw err;
          }
          return await opts.run(model, signal);
        }
      }

      try {
        // Cap the primary model so a stalled relay still leaves room for the fallback model.
        return await withTimeout((primarySignal) => opts.run(model, primarySignal), DIRECT_PRIMARY_SLICE_MS, signal);
      } catch (primaryErr) {
        // Never fail over if the outer deadline/caller aborted, output has already streamed,
        // or the failure is permanent / non-transient.
        if (opts.signal?.aborted || signal.aborted || opts.canRetry?.() === false) throw primaryErr;
        if (isPermanent(primaryErr) || !isTransient(primaryErr)) throw primaryErr;
        console.warn(`${opts.label}: primary model ${model} failed (${failureReason(primaryErr)}), trying fallback ${fallback}`);
        return await opts.run(fallback, signal);
      }
    } finally {
      opts.semaphore.release();
    }
  }, JSON_CALL_TIMEOUT_MS, opts.signal);
}

export async function runJsonCall(opts: DirectCall): Promise<unknown> {
  const text = await runTextCall(opts);
  try {
    return parseJsonLenient(text);
  } catch {
    // parseJsonLenient quotes the output in its message, and the output of
    // these calls can quote the private text they were given.
    throw new Error(`${opts.label}: model output was not JSON`);
  }
}

/** Why a call failed, from a fixed list. This is what to log for a call that
 *  carried private text: an upstream error's own message can quote its input. */
export function failureReason(err: unknown): string {
  const msg = err instanceof Error ? err.message : "";
  if (msg === AI_BUSY) return "busy";
  return /timeout/i.test(msg) ? "timeout" : /configured/i.test(msg) ? "not configured" : "failed";
}

// ---------------------------------------------------------------------------
// Semaphore acquire helper — throws AI_BUSY on queue full/timeout
// ---------------------------------------------------------------------------

export async function acquireSemaphore(semaphore: Semaphore): Promise<void> {
  try {
    await semaphore.acquire();
  } catch (err) {
    if (err instanceof Error && (err.message === "QUEUE_FULL" || err.message === "QUEUE_TIMEOUT")) {
      throw new Error(AI_BUSY);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ParsedCard {
  word: string;
  ipa?: string;
  pos?: string;
  cefr?: string;
  cefrConfidence?: string;
  coreMeaning?: string;
  wad?: number;
  wap?: number;
  etymology?: string;
  collocations: string[];
  examples: { level: string; sentence: string; translation: string }[];
  contextLadder: { level: number; sentence: string; context: string }[];
  phrases: string[];
  synonyms: string[];
  antonyms: string[];
  minPair?: string;
}
