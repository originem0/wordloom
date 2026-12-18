import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db, readSnapshot } from "../db/index.js";
import { encounters, expressionPassageNotes, expressions } from "../db/schema.js";
import { failureReason } from "../services/ai-shared.js";
import { annotate, pick } from "../services/expressions-ai.js";
import {
  coachTalkTurn,
  dropThread,
  hasThread,
  normalize,
  readThread,
  reviewThread,
  talk,
  threads,
  updateThreadFocus,
} from "../services/expressions-talk.js";
import { expressionSpeechRoutes } from "./expressions-speech.js";
import {
  attemptResponse,
  judgeAttempt,
  loadAttempt,
  overturn,
  practiceParagraph,
  recordAttempt,
  sceneOf,
  stats,
  tryBatch,
} from "../services/expressions-try.js";
import { currentState, loadEntry, loadLibrary, toDetail, toDuplicate, toSummary } from "../services/expressions-view.js";
import {
  attemptRequestSchema,
  batchStatusRequestSchema,
  captureRequestSchema,
  encounterRequestSchema,
  expressionPatchSchema,
  overturnRequestSchema,
  passageNoteChangeSchema,
  pickRequestSchema,
  practiceRequestSchema,
  talkFocusRequestSchema,
  talkRequestSchema,
} from "../../shared/validation.js";
import type {
  BatchStatusResponse,
  CaptureRequest,
  DuplicateResponse,
  EncounterSource,
  ExpressionListResponse,
  PassageNoteContent,
  PickResponse,
  TalkFailure,
  TalkListResponse,
  TalkThreadResponse,
  TryResponse,
} from "../../shared/expressions.js";

// The admin's private text. Nothing here logs it or puts it in an error: a log
// line carries an id and a reason from a fixed list, and an error that escapes
// a handler is logged by the app without its message. No route takes private
// text in a query string either, because the request logger prints the URL.
export const expressionRoutes = new Hono();
expressionRoutes.route("/", expressionSpeechRoutes);

const invalid = (c: Context) => c.json({ error: "Invalid request", code: "VALIDATION_ERROR" }, 400);
const notFound = (c: Context, what = "Expression") => c.json({ error: `${what} not found`, code: "NOT_FOUND" }, 404);
const blank = (s: string | null | undefined) => (s && s.trim() ? s : null);
const oldestFirst = [asc(encounters.createdAt), asc(encounters.id)];

/** One entry with its full detail and timeline. */
async function detailOf(id: number) {
  return readSnapshot(async (tx) => {
    const entry = await loadEntry(id, tx);
    return entry && toDetail(entry, tx);
  });
}

/** The scene an entry came from. Capture writes it, so it is the oldest. */
const firstMet = (id: number, from: Pick<typeof db, "select"> = db) =>
  from
    .select()
    .from(encounters)
    .where(and(eq(encounters.expressionId, id), eq(encounters.kind, "met")))
    .orderBy(...oldestFirst)
    .get();

const metRow = (
  expressionId: number,
  text: string,
  source: EncounterSource,
  now: number,
  found?: CaptureRequest["found"],
) => ({
  expressionId,
  kind: "met",
  text, // verbatim, like the entry's own
  textBefore: blank(found ? found.need : source.textBefore),
  myAttempt: blank(found?.attempt),
  sourceType: found ? "find" : (source.sourceType ?? null),
  sourceTitle: blank(source.sourceTitle),
  sourceLocator: blank(source.sourceLocator),
  occurredAt: source.occurredAt ?? now,
  createdAt: now,
});

// Tracks background annotations fired by capture/activation so clients
// attaching via POST /:id/annotate?join=1 wait on the same model call instead
// of duplicating it, while direct manual retries (POST /:id/annotate without
// join=1) always run cleanly even if an earlier background call hung.
const backgroundAnnotations = new Map<number, Promise<void>>();

/** Fills whichever of gloss, ai_intent and next_scene are still empty. */
async function annotateEntry(id: number): Promise<void> {
  const row = await db.select().from(expressions).where(eq(expressions.id, id)).get();
  if (!row || (row.gloss != null && row.aiIntent != null && row.nextScene != null)) return;
  const met = await firstMet(id);
  const out = await annotate({ text: row.text, focus: row.focus, textBefore: met?.textBefore ?? null });
  await db
    .update(expressions)
    .set({
      gloss: sql`coalesce(${expressions.gloss}, ${out.gloss})`,
      aiIntent: sql`coalesce(${expressions.aiIntent}, ${out.aiIntent})`,
      nextScene: sql`coalesce(${expressions.nextScene}, ${out.scene})`,
    })
    .where(and(eq(expressions.id, id), eq(expressions.targetVersion, row.targetVersion)));
}

function startBackgroundAnnotate(id: number): Promise<void> {
  const existing = backgroundAnnotations.get(id);
  if (existing) return existing;
  const work = annotateEntry(id).finally(() => {
    if (backgroundAnnotations.get(id) === work) backgroundAnnotations.delete(id);
  });
  backgroundAnnotations.set(id, work);
  return work;
}

const annotateFailed = (id: number, err: unknown) =>
  console.warn(`[expressions] annotate #${id} failed: ${failureReason(err)}`);

/** Fire-and-forget background annotation for newly activated entries so
 *  practice scenes are ready before the user opens Practice. Runs sequentially
 *  on a small cap to avoid flooding slow relays during batch activation. */
function kickOffBackgroundAnnotate(ids: number[]) {
  const batch = ids.slice(0, 5);
  if (!batch.length) return;
  void (async () => {
    for (const id of batch) {
      try {
        await startBackgroundAnnotate(id);
      } catch (err) {
        annotateFailed(id, err);
      }
    }
  })();
}

// GET / — every entry, newest first
expressionRoutes.get("/", async (c) => {
  const library = await loadLibrary();
  const now = Date.now();
  return c.json({ expressions: library.map((e) => toSummary(e, now)) } satisfies ExpressionListResponse);
});

// POST / — capture. The entry is stored before the model hears of it.
expressionRoutes.post("/", async (c) => {
  const parsed = captureRequestSchema.safeParse(await c.req.json());
  if (!parsed.success) return invalid(c);
  const { text, force, found } = parsed.data;
  const focus = blank(parsed.data.focusRange ? parsed.data.focus : parsed.data.focus?.trim());
  const norm = normalize(focus ?? text);
  const intent = blank(parsed.data.intent);
  const intentBy = intent ? (parsed.data.intentBy ?? "self") : null;
  const status = parsed.data.status ?? "seen";

  const now = Date.now();
  const activeSince = status === "active" ? now : null;
  const range = parsed.data.focusRange;
  if (range && (!focus || text.slice(range.start, range.end) !== focus || range.end > text.length)) return invalid(c);
  const result = await db.transaction(async (tx) => {
    if (!force) {
      const matches = await tx
        .select({ id: expressions.id })
        .from(expressions)
        .where(eq(expressions.norm, norm))
        .orderBy(desc(expressions.createdAt), desc(expressions.id));
      if (matches.length) {
        const existing = await Promise.all(matches.map(async ({ id }) => toDuplicate((await loadEntry(id, tx))!)));
        return { existing };
      }
    }
    const [row] = await tx
      .insert(expressions)
      .values({
        text,
        norm,
        focus,
        focusStart: range?.start,
        intent,
        intentBy,
        status,
        activeSince,
        createdAt: now,
        updatedAt: now,
        learningHistory: [{ at: now, status, activeSince, focus, version: 0 }],
      })
      .returning({ id: expressions.id });
    await tx.insert(encounters).values(metRow(row.id, text, parsed.data, now, found));
    return { id: row.id };
  });
  if (result.existing) {
    return c.json({ error: "Already saved", code: "DUPLICATE", existing: result.existing } satisfies DuplicateResponse, 409);
  }
  const id = result.id!;
  const detail = await detailOf(id);
  // Not awaited, and not a job: a job row would keep the sentence as its input.
  void startBackgroundAnnotate(id).catch((err) => annotateFailed(id, err));
  return c.json(detail, 201);
});

// POST /batch-status — move multiple entries between seen / active / retired in one transaction
expressionRoutes.post("/batch-status", async (c) => {
  const parsed = batchStatusRequestSchema.safeParse(await c.req.json());
  if (!parsed.success) return invalid(c);
  const uniqueIds = [...new Set(parsed.data.ids)];
  const { status } = parsed.data;
  const now = Date.now();
  const { changedIds, needAnnotate } = await db.transaction(async (tx) => {
    const rows = await tx.select().from(expressions).where(inArray(expressions.id, uniqueIds)).all();
    const updated: number[] = [];
    const missing: number[] = [];
    for (const row of rows) {
      if (row.status === status) continue;
      const activeSince = status === "active" ? now : null;
      const set: Partial<typeof expressions.$inferInsert> = {
        status,
        activeSince,
        updatedAt: Math.max(now, row.updatedAt + 1),
        ...(status !== "active" ? { snoozedUntil: null } : {}),
        learningHistory: [
          ...(row.learningHistory ?? [{ ...currentState(row), estimated: true }]),
          {
            at: now,
            status,
            activeSince,
            focus: row.focus,
            version: row.targetVersion,
          },
        ],
      };
      await tx.update(expressions).set(set).where(eq(expressions.id, row.id));
      updated.push(row.id);
      if (status === "active" && (row.gloss == null || row.aiIntent == null || row.nextScene == null)) {
        missing.push(row.id);
      }
    }
    return { changedIds: updated, needAnnotate: missing };
  });
  kickOffBackgroundAnnotate(needAnnotate);
  return c.json({ updated: changedIds.length, ids: changedIds } satisfies BatchStatusResponse);
});

// GET /:id — one entry with its timeline
expressionRoutes.get("/:id{[0-9]+}", async (c) => {
  const detail = await detailOf(Number(c.req.param("id")));
  return detail ? c.json(detail) : notFound(c);
});

// PATCH /:id — the user's own edits. None is an event: no timeline row.
expressionRoutes.patch("/:id{[0-9]+}", async (c) => {
  const id = Number(c.req.param("id"));
  const parsed = expressionPatchSchema.safeParse(await c.req.json());
  if (!parsed.success) return invalid(c);
  const patch = parsed.data;
  const outcome = await db.transaction(async (tx) => {
    const row = await tx.select().from(expressions).where(eq(expressions.id, id)).get();
    if (!row) return { kind: "not_found" as const };
    if (patch.expectedUpdatedAt != null && row.updatedAt !== patch.expectedUpdatedAt) {
      return { kind: "conflict" as const };
    }
    const now = Date.now();
    const set: Partial<typeof expressions.$inferInsert> = { updatedAt: Math.max(now, row.updatedAt + 1) };
    if (patch.note !== undefined) set.note = blank(patch.note);
    if (patch.snoozedUntil !== undefined) set.snoozedUntil = patch.snoozedUntil;

    const focus = patch.focus === undefined ? row.focus : blank(patch.focusRange ? patch.focus : patch.focus?.trim());
    const start =
      patch.focusRange === undefined ? (focus === row.focus ? row.focusStart : null) : patch.focusRange?.start ?? null;
    if (
      patch.focusRange &&
      (!focus || patch.focusRange.end > row.text.length || row.text.slice(start!, patch.focusRange.end) !== focus)
    ) {
      return { kind: "invalid" as const };
    }
    const changed = focus !== row.focus || start !== row.focusStart;
    if (changed) {
      Object.assign(set, {
        focus,
        focusStart: start,
        norm: normalize(focus ?? row.text),
        targetVersion: row.targetVersion + 1,
        gloss: null,
        aiIntent: null,
        nextScene: null,
      });
    }
    if (patch.intent !== undefined) {
      set.intent = blank(patch.intent);
      set.intentBy = set.intent ? (patch.intentBy ?? "self") : null;
    }
    const status = patch.status ?? row.status;
    const activatedNow = status === "active" && row.status !== "active";
    if (changed || status !== row.status) {
      set.status = status;
      set.activeSince = status === "active" ? now : null;
      if (status !== "active" && patch.snoozedUntil === undefined) set.snoozedUntil = null;
      set.learningHistory = [
        ...(row.learningHistory ?? [{ ...currentState(row), estimated: true }]),
        {
          at: now,
          status: status as ReturnType<typeof currentState>["status"],
          activeSince: set.activeSince,
          focus,
          version: set.targetVersion ?? row.targetVersion,
        },
      ];
    }
    await tx.update(expressions).set(set).where(eq(expressions.id, id));
    if (patch.occurredAt !== undefined) {
      const met = await firstMet(id, tx);
      if (met) await tx.update(encounters).set({ occurredAt: patch.occurredAt }).where(eq(encounters.id, met.id));
    }
    const needsAnnotate =
      (activatedNow || (changed && status === "active")) &&
      (changed || row.gloss == null || row.aiIntent == null || row.nextScene == null);
    return { kind: "ok" as const, detail: await toDetail((await loadEntry(id, tx))!, tx), needsAnnotate };
  });
  if (outcome.kind === "not_found") return notFound(c);
  if (outcome.kind === "conflict") {
    return c.json({ error: "Entry changed. Reopen it before saving.", code: "EDIT_CONFLICT" }, 409);
  }
  if (outcome.kind === "invalid") return invalid(c);
  if (outcome.needsAnnotate) kickOffBackgroundAnnotate([id]);
  return c.json(outcome.detail);
});

const sameContent = (a: PassageNoteContent | null, b: PassageNoteContent | null) =>
  a?.body === b?.body && a?.examples?.[0] === b?.examples?.[0] && a?.examples?.[1] === b?.examples?.[1];

// Native browser selections count UTF-16 code units. Keep those offsets even
// across repeated words and line breaks, without accepting half an emoji.
const splitsSurrogate = (text: string, at: number) =>
  /[\uD800-\uDBFF]/.test(text.charAt(at - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(at));

expressionRoutes.patch("/:id{[0-9]+}/passage-notes", async (c) => {
  const parsed = passageNoteChangeSchema.safeParse(await c.req.json());
  if (!parsed.success) return invalid(c);
  const id = Number(c.req.param("id"));
  const { start, end, before, after } = parsed.data;
  return db.transaction(async (tx) => {
    const entry = await loadEntry(id, tx);
    if (!entry) return notFound(c);
    const { text } = entry.row;
    if (end > text.length || !text.slice(start, end).trim() || splitsSurrogate(text, start) || splitsSurrogate(text, end)) {
      return invalid(c);
    }

    const notes = expressionPassageNotes;
    const key = and(eq(notes.expressionId, id), eq(notes.start, start), eq(notes.end, end));
    const saved = (await tx.select().from(notes).where(key).get()) ?? null;
    if (!sameContent(saved, after)) {
      if (!sameContent(saved, before)) return c.json({ error: "Passage note changed", code: "PASSAGE_NOTE_CHANGED" }, 409);
      if (after) {
        await tx
          .insert(notes)
          .values({ expressionId: id, start, end, ...after })
          .onConflictDoUpdate({ target: [notes.expressionId, notes.start, notes.end], set: after });
      } else {
        await tx.delete(notes).where(key);
      }
      entry.row.updatedAt = Math.max(Date.now(), entry.row.updatedAt + 1);
      await tx.update(expressions).set({ updatedAt: entry.row.updatedAt }).where(eq(expressions.id, id));
    }
    return c.json(await toDetail(entry, tx));
  });
});

// DELETE /:id — permanent removal, unlike moving an entry to retired.
expressionRoutes.delete("/:id{[0-9]+}", async (c) => {
  const [deleted] = await db
    .delete(expressions)
    .where(eq(expressions.id, Number(c.req.param("id"))))
    .returning({ id: expressions.id });
  return deleted ? c.body(null, 204) : notFound(c);
});

// POST /:id/encounters — met again
expressionRoutes.post("/:id{[0-9]+}/encounters", async (c) => {
  const id = Number(c.req.param("id"));
  const parsed = encounterRequestSchema.safeParse(await c.req.json());
  if (!parsed.success) return invalid(c);
  const row = await db.select({ id: expressions.id }).from(expressions).where(eq(expressions.id, id)).get();
  if (!row) return notFound(c);
  await db.insert(encounters).values(metRow(id, parsed.data.text, parsed.data, Date.now()));
  return c.json(await detailOf(id), 201);
});

// POST /:id/annotate — the retry for an entry whose annotation never arrived.
// With ?join=1 (used right after capture to track the background annotation),
// waits on the already-running background call rather than starting a second one.
expressionRoutes.post("/:id{[0-9]+}/annotate", async (c) => {
  const id = Number(c.req.param("id"));
  const join = c.req.query("join") === "1";
  try {
    const existing = join ? backgroundAnnotations.get(id) : undefined;
    await (existing ?? annotateEntry(id));
  } catch (err) {
    annotateFailed(id, err);
    return c.json({ error: "Annotation failed", code: "ANNOTATE_FAILED", reason: failureReason(err) }, 502);
  }
  const detail = await detailOf(id);
  return detail ? c.json(detail) : notFound(c);
});

// GET /:id/scene — optional context hint with focus blanked out; reading it writes nothing
expressionRoutes.get("/:id{[0-9]+}/scene", async (c) => {
  const entry = await loadEntry(Number(c.req.param("id")));
  if (!entry) return notFound(c);
  const scene = sceneOf(entry);
  return scene ? c.json(scene) : c.json({ error: "No scene to show", code: "NO_SCENE" }, 404);
});

// GET /try?exclude=1,2 — what to ask now. Ids are all the query string holds.
expressionRoutes.get("/try", async (c) => {
  const exclude = new Set((c.req.query("exclude") ?? "").split(",").map(Number));
  return c.json(tryBatch(await loadLibrary(db, true), Date.now(), exclude) satisfies TryResponse);
});

/** The attempt row as it stands now, in the shape all three routes answer with. */
async function attemptOf(c: Context, encounterId: number, status: 200 | 201 = 200) {
  const attempt = await loadAttempt(encounterId);
  return attempt ? c.json(attemptResponse(attempt), status) : notFound(c, "Attempt");
}

// POST /:id/attempts — a sentence for an active entry, stored and then judged
expressionRoutes.post("/:id{[0-9]+}/attempts", async (c) => {
  const id = Number(c.req.param("id"));
  const parsed = attemptRequestSchema.safeParse(await c.req.json());
  if (!parsed.success) return invalid(c);
  const entry = await loadEntry(id);
  if (!entry) return notFound(c);
  if (parsed.data.targetVersion != null && parsed.data.targetVersion !== entry.row.targetVersion) {
    return c.json({ error: "Practice target changed", code: "TARGET_CHANGED" }, 409);
  }
  if (entry.row.status !== "active") {
    return c.json({ error: "Not in active practice", code: "NOT_ACTIVE" }, 409);
  }
  const row = await recordAttempt(id, parsed.data, entry.row.targetVersion);
  if (!row) return c.json({ error: "Practice target changed", code: "TARGET_CHANGED" }, 409);
  await judgeAttempt({ entry, row });
  return attemptOf(c, row.id, 201);
});

// POST /attempts/:encounterId/judge — the retry, on the same row
expressionRoutes.post("/attempts/:encounterId{[0-9]+}/judge", async (c) => {
  const encounterId = Number(c.req.param("encounterId"));
  const attempt = await loadAttempt(encounterId);
  if (attempt && attempt.row.outcome == null) await judgeAttempt(attempt);
  return attemptOf(c, encounterId);
});

// POST /attempts/:encounterId/overturn — the user's verdict replaces the model's
expressionRoutes.post("/attempts/:encounterId{[0-9]+}/overturn", async (c) => {
  const encounterId = Number(c.req.param("encounterId"));
  const parsed = overturnRequestSchema.safeParse(await c.req.json());
  if (!parsed.success) return invalid(c);
  const attempt = await loadAttempt(encounterId);
  if (!attempt) return notFound(c, "Attempt");
  if (attempt.row.outcome == null) return c.json({ error: "Not judged yet", code: "NOT_JUDGED" }, 409);
  await overturn(attempt.row, parsed.data.outcome);
  return attemptOf(c, encounterId);
});

// POST /practice — micro-output paragraph weaving 1–3 active expressions
expressionRoutes.post("/practice", async (c) => {
  const parsed = practiceRequestSchema.safeParse(await c.req.json());
  if (!parsed.success) return invalid(c);
  const result = await practiceParagraph(parsed.data, c.req.raw.signal);
  if ("error" in result) {
    if (result.error === "NOT_FOUND") return notFound(c);
    if (result.error === "NOT_ACTIVE") return c.json({ error: "Not in active practice", code: "NOT_ACTIVE" }, 409);
    return c.json({ error: "Practice evaluation failed", code: "PRACTICE_FAILED" }, 502);
  }
  return c.json(result, 201);
});

// POST /talk — one turn of 对谈: fast streaming reply + spontaneous usage detection
expressionRoutes.post("/talk", async (c) => {
  const parsed = talkRequestSchema.safeParse(await c.req.json());
  if (!parsed.success) return invalid(c);
  if (/text\/event-stream/i.test(c.req.header("accept") ?? "")) {
    if (parsed.data.thread != null && !(await hasThread(parsed.data.thread))) return notFound(c, "Conversation");
    c.header("X-Accel-Buffering", "no");
    const controller = new AbortController();
    const response = streamSSE(c, async (stream) => {
      stream.onAbort(() => controller.abort());
      try {
        const turn = await talk(parsed.data, {
          signal: AbortSignal.any([controller.signal, c.req.raw.signal]),
          onDelta: (text) => stream.writeSSE({ event: "delta", data: JSON.stringify({ text }) }),
        });
        if (controller.signal.aborted) return;
        const failure = !turn
          ? { error: "Conversation not found", code: "NOT_FOUND" }
          : "failed" in turn
            ? { error: "No answer", code: "TALK_FAILED", reason: turn.failed }
            : null;
        await stream.writeSSE({ event: failure ? "error" : "done", data: JSON.stringify(failure ?? { turn }) });
      } catch (err) {
        if (controller.signal.aborted) return;
        const reason = failureReason(err);
        console.warn(`[expressions] stream failed: ${reason}`);
        await stream.writeSSE({
          event: "error",
          data: JSON.stringify({ error: "Reply interrupted", code: "STREAM_FAILED", reason }),
        });
      }
    });
    // Hono's SSE helper sets no-cache, overriding the private-route header.
    c.header("Cache-Control", "no-store");
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  const turn = await talk(parsed.data);
  if (!turn) return notFound(c, "Conversation");
  if (!("failed" in turn)) return c.json(turn, 201);
  return c.json({ error: "No answer", code: "TALK_FAILED", reason: turn.failed } satisfies TalkFailure, 502);
});

// POST /talk/turn/:id/coach — on-demand coaching breakdown for one saved turn
expressionRoutes.post("/talk/turn/:id{[0-9]+}/coach", async (c) => {
  const result = await coachTalkTurn(Number(c.req.param("id")), c.req.raw.signal);
  if (!result) return notFound(c, "Turn");
  if ("failed" in result) {
    return c.json({ error: "Coaching failed", code: "COACH_FAILED", reason: result.failed } satisfies TalkFailure, 502);
  }
  return c.json(result);
});

// GET /talk — every conversation, the latest first
expressionRoutes.get("/talk", async (c) => c.json({ threads: await threads() } satisfies TalkListResponse));

// GET /talk/:thread — turns, active focus expressions, and review
expressionRoutes.get("/talk/:thread{[0-9]+}", async (c) => {
  const data = await readThread(Number(c.req.param("thread")));
  return data ? c.json(data satisfies TalkThreadResponse) : notFound(c, "Conversation");
});

// PATCH /talk/:thread/focus — update active focus expressions carried on the thread
expressionRoutes.patch("/talk/:thread{[0-9]+}/focus", async (c) => {
  const parsed = talkFocusRequestSchema.safeParse(await c.req.json());
  if (!parsed.success) return invalid(c);
  const focus = await updateThreadFocus(Number(c.req.param("thread")), parsed.data.focusIds);
  return focus ? c.json({ focus }) : notFound(c, "Conversation");
});

// POST /talk/:thread/review — end-of-thread review extracting gaps, takeaways, and memo suggestion
expressionRoutes.post("/talk/:thread{[0-9]+}/review", async (c) => {
  const result = await reviewThread(Number(c.req.param("thread")), c.req.raw.signal);
  if (!result) return notFound(c, "Conversation");
  if ("failed" in result) {
    return c.json({ error: "Review failed", code: "REVIEW_FAILED", reason: result.failed } satisfies TalkFailure, 502);
  }
  return c.json({ review: result });
});

// DELETE /talk/:thread — forget a conversation; what it wrote on the timelines stays
expressionRoutes.delete("/talk/:thread{[0-9]+}", async (c) => {
  await dropThread(Number(c.req.param("thread")));
  return c.body(null, 204);
});

// POST /pick — what in a pasted conversation is worth saving; stores nothing
expressionRoutes.post("/pick", async (c) => {
  const parsed = pickRequestSchema.safeParse(await c.req.json());
  if (!parsed.success) return invalid(c);
  try {
    return c.json({ picks: await pick(parsed.data.text) } satisfies PickResponse);
  } catch (err) {
    console.warn(`[expressions] pick failed: ${failureReason(err)}`);
    return c.json({ error: "Picking failed", code: "PICK_FAILED" }, 502);
  }
});

// GET /stats — library practice summary
expressionRoutes.get("/stats", async (c) => c.json(await stats()));
