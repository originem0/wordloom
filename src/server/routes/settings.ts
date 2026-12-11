import { z } from "zod";
import { randomUUID } from "node:crypto";
import { providerOrigin } from "../services/ai-shared.js";
import { Hono } from "hono";
import { db } from "../db/index.js";
import { settings } from "../db/schema.js";
import { updateSettingsSchema } from "../../shared/validation.js";
import { authMiddleware } from "../middleware/auth.js";
import { settingTestRoutes } from "./settingsTest.js";
import { rimeSettingsRoutes } from "./expressions-speech.js";
import { conversationPrompts } from "../services/conversation-prompts.js";
import { cancelActiveJobs } from "../services/jobs.js";

export const settingRoutes = new Hono();

// Matched by suffix, not by a list of names: rows outlive the feature that
// wrote them (image_api_key is still in the table after image generation was
// removed), and a key that fell off a list would be served in the clear.
const isApiKey = (key: string) => key.endsWith("_api_key");
const isBaseUrl = (key: string) => key.endsWith("_base_url");

// Settings whose change invalidates any in-flight deep analysis job.
// Cancelling them on save frees the dedup workKey and aborts the stale upstream
// request so the user's next click immediately uses the newly chosen model.
const DEEP_AFFECTING_KEYS = new Set([
  "gemini_api_key", "gemini_base_url", "gemini_protocol",
  "openai_api_key", "openai_base_url", "openai_protocol",
  "deep_provider", "deep_model", "deep_fallback_model",
  "deep_openai_model", "deep_openai_fallback_model",
  "general_model", "general_fallback_model",
  "api_timeout_ms", "api_max_retries", "explanation_language",
]);

// GET / — read all settings. Admin only (the API guard does not list it as
// public). Even so a stored key never travels back to a browser: the admin
// gets to know that one is set, not what it is.
settingRoutes.get("/", async (c) => {
  const rows = await db.select().from(settings).all();

  const result: Record<string, string> = {};
  for (const row of rows) {
    result[row.key] = isApiKey(row.key) ? (row.value ? "configured" : "") : row.value;
  }

  return c.json(result);
});

// PUT / — upsert a setting. The API guard already refuses visitors; this route
// writes credentials, so it keeps a check of its own as well.
settingRoutes.put("/", authMiddleware, async (c) => {
  const body = await c.req.json();
  const batch = z.object({ changes: z.array(updateSettingsSchema).min(1).max(80), expectedRevision: z.string().optional() });
  const parsed = z.union([batch, updateSettingsSchema]).safeParse(body);
  if (!parsed.success) return c.json({ error: "Invalid request", code: "VALIDATION_ERROR" }, 400);
  const changes = "changes" in parsed.data ? parsed.data.changes : [parsed.data];
  const expected = "changes" in parsed.data ? parsed.data.expectedRevision : undefined;
  if (changes.some(({ key }) => key === "_revision") || new Set(changes.map((p) => p.key)).size !== changes.length) return c.json({ error: "Invalid setting", code: "VALIDATION_ERROR" }, 400);
  if (changes.some(({ key, value }) => (isBaseUrl(key) || isApiKey(key)) && value.trim() === "configured")) return c.json({ error: "Masked placeholder", code: "MASKED_LITERAL" }, 400);
  let deepConfigChanged = false;
  const response = await db.transaction(async (tx) => {
    const stored = Object.fromEntries((await tx.select().from(settings)).map(({ key, value }) => [key, value]));
    if (expected !== undefined && expected !== (stored._revision ?? "")) return c.json({ error: "Settings changed. Reload before saving.", code: "SETTINGS_CONFLICT" }, 409);
    const edits = Object.fromEntries(changes.map(({ key, value }) => [key, value]));
    for (const slot of ["gemini", "openai"] as const) {
      const url = slot + "_base_url", key = slot + "_api_key", protoKey = slot + "_protocol";
      if (!(url in edits)) continue;
      const rawProto = (edits[protoKey] ?? stored[protoKey] ?? "").trim().toLowerCase();
      const protocol = rawProto === "openai" || rawProto === "gemini" ? rawProto : slot;
      const oldProto = (stored[protoKey] ?? "").trim().toLowerCase();
      const prevProtocol = oldProto === "openai" || oldProto === "gemini" ? oldProto : slot;
      const next = providerOrigin(protocol, edits[url]);
      if (next === null) return c.json({ error: "Invalid service URL", code: "INVALID_URL" }, 400);
      if (stored[key] && next !== providerOrigin(prevProtocol, stored[url] ?? "") && !(key in edits)) return c.json({ error: "Enter a key for the new service origin", code: "NEW_ORIGIN_KEY_REQUIRED" }, 400);
    }
    deepConfigChanged = changes.some(
      ({ key, value }) => DEEP_AFFECTING_KEYS.has(key) && value !== (stored[key] ?? ""),
    );
    const revision = randomUUID();
    for (const { key, value } of [...changes, { key: "_revision", value: revision }]) await tx.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    return c.json({ ok: true, revision });
  });
  if (deepConfigChanged) {
    await cancelActiveJobs(["deep", "deep-batch"], "Cancelled because AI settings changed");
  }
  return response;
});

// POST /test — connectivity and model-capability probes (see settingsTest.ts)
settingRoutes.route("/", settingTestRoutes);
settingRoutes.route("/rime", rimeSettingsRoutes);
settingRoutes.get("/conversation-prompts", (c) => c.json(conversationPrompts));
