import { GenerateContentResponse } from "@google/genai";
import { readSSE } from "../../shared/sse.js";
import { formatFetchError } from "./ai-shared.js";

export const GEMINI_API_VERSION = "v1beta";

/** Strip leading `models/` returned by Gemini's ListModels API before embedding in a URL. */
export function normalizeGeminiModel(model: string): string {
  return model.trim().replace(/^models\//i, "");
}

/**
 * Extract text parts from a Gemini candidate payload.
 * Skips thinking parts (`part.thought === true`) unless `includeThoughts` is set
 * (e.g. first-token liveness probes that only care whether the channel responds).
 */
export function extractGeminiPartsText(
  payload: unknown,
  opts: { includeThoughts?: boolean } = {},
): string {
  if (!payload || typeof payload !== "object") return "";
  const candidates = (payload as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return "";
  const content = (candidates[0] as { content?: unknown } | null)?.content;
  const parts = content && typeof content === "object" ? (content as { parts?: unknown }).parts : undefined;
  if (!Array.isArray(parts)) return "";
  let out = "";
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const p = part as { text?: unknown; thought?: unknown };
    if (!opts.includeThoughts && p.thought === true) continue;
    if (typeof p.text === "string") out += p.text;
  }
  return out;
}

export function buildRequestRoot(baseUrlRaw: string): { requestRoot: string; warnings: string[] } {
  const warnings: string[] = [];
  const trimmed = baseUrlRaw.trim();

  const base = trimmed || "https://generativelanguage.googleapis.com";

  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new Error(
      `Invalid Base URL: "${baseUrlRaw}" (expected something like https://x666.me or leave empty)`
    );
  }

  // Mirror @google/genai behavior: baseUrl + /{apiVersion}
  const normalizedBase = url.toString().replace(/\/+$/, "");
  if (/\/v1(beta)?\/?$/i.test(normalizedBase)) {
    warnings.push(
      `Base URL already ends with /v1 or /v1beta. In WordLoom, Base URL should NOT include the version (otherwise it becomes /v1beta/v1beta).`
    );
  }

  return {
    requestRoot: `${normalizedBase}/${GEMINI_API_VERSION}`,
    warnings,
  };
}

type RequestData = {
  model: string;
  contents: string;
  config: { abortSignal: AbortSignal; responseMimeType?: string; systemInstruction?: string };
};

// The SDK's Models client follows redirects without a public override. Use
// Gemini's content endpoints directly so a redirect can never forward x-goog-api-key.
export function geminiTransport(apiKey: string, baseUrl: string) {
  const { requestRoot } = buildRequestRoot(baseUrl);
  async function request({ model, contents, config }: RequestData, stream: boolean) {
    const name = normalizeGeminiModel(model);
    const method = stream ? "streamGenerateContent?alt=sse" : "generateContent";
    const url = `${requestRoot}/models/${encodeURIComponent(name)}:${method}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST", redirect: "error", signal: config.abortSignal,
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: contents }] }],
          systemInstruction: config.systemInstruction ? { parts: [{ text: config.systemInstruction }] } : undefined,
          generationConfig: config.responseMimeType ? { responseMimeType: config.responseMimeType } : undefined,
        }),
      });
    } catch (err) {
      if (config.abortSignal.aborted) throw err;
      throw new Error(formatFetchError(err), { cause: err });
    }
    if (!response.ok) {
      const details = await response.json().catch(() => null) as { error?: { status?: string; message?: string } } | null;
      const quota = details?.error?.status === "RESOURCE_EXHAUSTED" && /quota|billing|exceeded/i.test(details.error.message ?? "");
      throw new Error(quota ? "Quota exhausted" : `Gemini HTTP ${response.status}`);
    }
    return response;
  }

  async function* iterateParts(response: Response, signal: AbortSignal): AsyncGenerator<GenerateContentResponse> {
    const contentType = response.headers.get("content-type") ?? "";
    // Some Gemini relays ignore streamGenerateContent?alt=sse and return a plain JSON body.
    if (contentType.includes("application/json")) {
      const payload = await response.json() as unknown;
      if (Array.isArray(payload)) {
        for (const item of payload) {
          signal.throwIfAborted();
          if (item && typeof item === "object" && "error" in item && (item as { error?: unknown }).error) {
            throw new Error("Gemini stream failed");
          }
          yield Object.assign(new GenerateContentResponse(), item);
        }
        return;
      }
      if (payload && typeof payload === "object" && "error" in payload && (payload as { error?: unknown }).error) {
        throw new Error("Gemini stream failed");
      }
      yield Object.assign(new GenerateContentResponse(), payload);
      return;
    }

    if (!response.body) throw new Error("Missing response stream");
    for await (const frame of readSSE(response.body)) {
      signal.throwIfAborted();
      if (frame.data === "[DONE]") break;
      let part: { error?: unknown };
      try {
        part = JSON.parse(frame.data) as { error?: unknown };
      } catch {
        continue;
      }
      if (part.error) throw new Error("Gemini stream failed");
      yield Object.assign(new GenerateContentResponse(), part);
    }
  }

  return {
    /**
     * Uses SSE streaming under the hood so relays and proxies keep the connection
     * alive while thinking models reason, then reassembles visible text parts.
     */
    async generateContent(data: RequestData): Promise<GenerateContentResponse> {
      const response = await request(data, true);
      let assembled = "";
      let finishReason: string | undefined;
      for await (const part of iterateParts(response, data.config.abortSignal)) {
        const text = part.text;
        if (typeof text === "string" && text) assembled += text;
        const reason = part.candidates?.[0]?.finishReason;
        if (reason) finishReason = String(reason);
      }
      if (finishReason === "MAX_TOKENS" && !assembled) {
        throw new Error("Gemini output truncated (MAX_TOKENS)");
      }
      const synthetic = new GenerateContentResponse();
      synthetic.candidates = [
        {
          content: { role: "model", parts: assembled ? [{ text: assembled }] : [] },
          ...(finishReason ? { finishReason } : {}),
        },
      ] as GenerateContentResponse["candidates"];
      return synthetic;
    },
    async *generateContentStream(data: RequestData): AsyncGenerator<GenerateContentResponse> {
      const response = await request(data, true);
      yield* iterateParts(response, data.config.abortSignal);
    },
  };
}
