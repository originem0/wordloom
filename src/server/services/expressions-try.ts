import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { encounters, expressions } from "../db/schema.js";
import { failureReason } from "./ai-shared.js";
import { judge, judgePractice } from "./expressions-ai.js";
import { phrasePattern } from "./expressions-talk.js";
import {
  attemptFeedback,
  didRowPromote,
  loadEntry,
  loadLibrary,
  testableAt,
  type EncounterRow,
  type Entry,
} from "./expressions-view.js";
import type {
  AttemptFeedback,
  AttemptRequest,
  AttemptResponse,
  Outcome,
  PracticeItemResult,
  PracticeRequest,
  PracticeResponse,
  SceneResponse,
  StatsResponse,
  TryItem,
} from "../../shared/expressions.js";

// Practice & micro-output (v4): what is due, how single attempts and
// multi-expression micro-output paragraphs are recorded and judged, and how
// library stats are summarized.

const BLANK = "____";

/** Optional context hint: where the entry was first met, with the focus blanked
 *  out. Null when there is no focus, when that sentence does not have it, or
 *  when nothing but the blank would be left. */
export function sceneOf(e: Entry): SceneResponse | null {
  const met = e.timeline.find((r) => r.kind === "met");
  if (!met || !e.row.focus?.trim()) return null;
  const focus = new RegExp(phrasePattern(e.row.focus), "giu");
  const scene = met.text.replace(focus, BLANK);
  const before = met.textBefore?.replace(focus, BLANK) ?? null;
  if (scene === met.text || !/\p{L}/u.test(scene + (before ?? ""))) return null;
  return { scene, before };
}

/** Up to three active, non-graduated entries that are due, longest overdue first. */
export function tryItems(library: Entry[], now: number, exclude: Set<number>): TryItem[] {
  return tryBatch(library, now, exclude).items;
}

/** Up to three due entries plus the total remaining due count (excluding `exclude`). */
export function tryBatch(
  library: Entry[],
  now: number,
  exclude: Set<number>,
): { items: TryItem[]; totalDue: number } {
  const due = testableAt(library, now).filter((e) => !exclude.has(e.row.id));
  const items = due.slice(0, 3).map((e) => {
    const intent = e.row.intent ?? "";
    const scene = e.row.nextScene ?? null;
    // Never fall back to raw English e.row.text as the recall prompt — an
    // unannotated entry has no cue yet and the UI offers one-click generation.
    const prompt = scene || intent || e.row.aiIntent || "";
    const cue: TryItem["cue"] = intent || e.row.aiIntent || scene ? "need" : "none";
    return {
      id: e.row.id,
      ...(e.row.targetVersion && { targetVersion: e.row.targetVersion }),
      prompt,
      cue,
      scene,
      intent,
      aiIntent: e.row.aiIntent,
      text: e.row.text,
      focus: e.row.focus,
      gloss: e.row.gloss,
      level: e.folded.level,
      dueAt: Number.isFinite(e.folded.dueAt) ? e.folded.dueAt : null,
      hasScene: sceneOf(e) != null,
    };
  });
  return { items, totalDue: due.length };
}

export interface Attempt {
  entry: Entry;
  row: EncounterRow;
}

/** An attempt row and the entry it answers, as stored now. */
export async function loadAttempt(encounterId: number): Promise<Attempt | null> {
  const row = await db
    .select()
    .from(encounters)
    .where(and(eq(encounters.id, encounterId), eq(encounters.kind, "attempt")))
    .get();
  if (!row?.expressionId) return null;
  const entry = await loadEntry(row.expressionId);
  return entry ? { entry, row } : null;
}

function attemptTarget({ entry, row }: Attempt) {
  if (row.targetVersion === entry.row.targetVersion) return entry.row;
  const previous = entry.row.learningHistory?.find((state) => state.version === row.targetVersion);
  return { ...entry.row, focus: previous?.focus ?? null, gloss: null, intent: null };
}

/** Stores a single practice attempt (not yet judged) and returns its row. */
export function recordAttempt(
  expressionId: number,
  { text, cue, prompt }: AttemptRequest,
  version?: number,
): Promise<EncounterRow | null> {
  return db.transaction(async (tx) => {
    const current = await tx.select().from(expressions).where(eq(expressions.id, expressionId)).get();
    if (!current || current.status !== "active" || (version != null && current.targetVersion !== version)) return null;
    const now = Date.now();
    const feedback: AttemptFeedback = { prompt, status: "pending", activeSince: current.activeSince };
    const [row] = await tx
      .insert(encounters)
      .values({
        expressionId,
        kind: "attempt",
        text,
        cue,
        targetVersion: current.targetVersion,
        feedback: JSON.stringify(feedback),
        createdAt: now,
      })
      .returning();
    if (current.nextScene && current.nextScene === prompt) {
      await tx
        .update(expressions)
        .set({ nextScene: null })
        .where(and(eq(expressions.id, expressionId), eq(expressions.nextScene, prompt)));
    }
    return row;
  });
}

/** Asks for the judgement of a row that has none and fills that row in. A
 *  model failure is noted on the row, not thrown: the sentence is saved and
 *  the same call can be retried. */
export async function judgeAttempt({ entry, row }: Attempt, signal?: AbortSignal): Promise<void> {
  const savedFeedback = attemptFeedback(row);
  const prompt = savedFeedback?.prompt ?? "";
  const basis = { prompt, activeSince: savedFeedback?.activeSince };
  const fill = (outcome: Outcome | null, feedback: AttemptFeedback) =>
    db
      .update(encounters)
      .set({ outcome, feedback: JSON.stringify(feedback) })
      .where(and(eq(encounters.id, row.id), isNull(encounters.outcome)))
      .returning({ id: encounters.id });
  let out;
  try {
    const target = attemptTarget({ entry, row });
    out = await judge({ text: target.text, focus: target.focus, prompt, answer: row.text }, { signal });
  } catch (err) {
    console.warn(`[expressions] judge #${row.id} failed: ${failureReason(err)}`);
    await fill(null, { ...basis, status: "failed" });
    return;
  }
  const { nextScene, ...verdict } = out;
  const judgedAt = Date.now();
  const outcome: Outcome = out.used ? "pass" : "fail";
  const [first] = await fill(outcome, {
    ...basis,
    status: "done",
    ...verdict,
    judgedAt,
    judgments: [{ at: judgedAt, outcome }],
  });
  if (first && nextScene) {
    await db
      .update(expressions)
      .set({ nextScene: sql`coalesce(${expressions.nextScene}, ${nextScene})` })
      .where(and(eq(expressions.id, entry.row.id), eq(expressions.targetVersion, row.targetVersion)));
  }
}

/** The user's word against the model's, on a row that has an outcome. */
export async function overturn(row: EncounterRow, outcome: Outcome): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await tx.select().from(encounters).where(eq(encounters.id, row.id)).get();
    if (!current || current.outcome == null) return;
    if (current.outcome === outcome) return;
    const was: AttemptFeedback = attemptFeedback(current) ?? { prompt: "", status: "done" };
    const modelOutcome = was.modelOutcome ?? (current.outcome as Outcome);
    const at = Date.now();
    const first = was.judgedAt ?? current.createdAt;
    const feedback: AttemptFeedback = {
      ...was,
      modelOutcome,
      overturned: outcome !== modelOutcome,
      judgedAt: first,
      judgments: [...(was.judgments ?? [{ at: first, outcome: modelOutcome }]), { at, outcome }],
    };
    await tx
      .update(encounters)
      .set({ outcome, feedback: JSON.stringify(feedback) })
      .where(eq(encounters.id, current.id));
  });
}

function nextDueOf(entry: Entry): number | null {
  return entry.row.status === "active" && !entry.folded.graduated && Number.isFinite(entry.folded.dueAt)
    ? entry.folded.dueAt
    : null;
}

/** Response shape for single-attempt routes. Always returns the full answer
 *  and honest comparison so the learner can compare directly. */
export function attemptResponse({ entry, row }: Attempt): AttemptResponse {
  const feedback = attemptFeedback(row);
  const target = attemptTarget({ entry, row });
  const outcome = row.outcome as Outcome | null;
  const counted = outcome === "pass" && row.cue !== "revealed" && didRowPromote(entry, row.id);
  return {
    encounterId: row.id,
    status: outcome == null ? "failed" : "done",
    verdict: outcome == null ? null : feedback?.used ? "used" : feedback?.conveyed ? "conveyed" : "missed",
    outcome,
    overturned: feedback?.overturned ?? false,
    comparison: feedback?.comparison ?? null,
    rewrites: feedback?.rewrites ?? [],
    answer: { text: target.text, focus: target.focus, gloss: target.gloss },
    intent: target.intent,
    counted,
    nextDueAt: nextDueOf(entry),
  };
}

export type PracticeResult =
  | PracticeResponse
  | { error: "NOT_FOUND" | "NOT_ACTIVE" | "PRACTICE_FAILED" };

/** Micro-output: evaluates a 2–4 sentence paragraph against 1–3 active
 *  expressions in one LLM call and records one attempt encounter per target. */
export async function practiceParagraph(
  req: PracticeRequest,
  signal?: AbortSignal,
): Promise<PracticeResult> {
  const ids = [...new Set(req.expressionIds)];
  const entries: Entry[] = [];
  for (const id of ids) {
    const entry = await loadEntry(id);
    if (!entry) return { error: "NOT_FOUND" };
    if (entry.row.status !== "active") return { error: "NOT_ACTIVE" };
    entries.push(entry);
  }

  let out;
  try {
    out = await judgePractice(
      {
        text: req.text,
        prompt: req.prompt,
        targets: entries.map((e) => ({
          id: e.row.id,
          target: e.row.focus ?? e.row.text,
          original: e.row.text,
          intent: e.row.intent ?? e.row.aiIntent ?? "",
        })),
      },
      { signal },
    );
  } catch (err) {
    console.warn(`[expressions] practice failed: ${failureReason(err)}`);
    return { error: "PRACTICE_FAILED" };
  }

  const revealedSet = new Set(req.revealedIds ?? []);
  const byId = new Map(out.items.map((item) => [item.expressionId, item]));
  const now = Date.now();
  const promptText = req.prompt?.trim() || "micro-output";

  const inserted = await db.transaction(async (tx) => {
    const saved: { entry: Entry; row: EncounterRow; used: boolean; natural: boolean; comparison: string; outcome: Outcome }[] = [];
    for (const entry of entries) {
      const item = byId.get(entry.row.id) ?? { used: false, natural: false, comparison: "" };
      const outcome: Outcome = item.used && item.natural ? "pass" : "fail";
      const cue = revealedSet.has(entry.row.id) ? "revealed" : "need";
      const feedback: AttemptFeedback = {
        prompt: promptText,
        status: "done",
        used: item.used,
        conveyed: item.natural,
        comparison: item.comparison || null,
        rewrites: out.rewrites,
        activeSince: entry.row.activeSince,
        judgedAt: now,
        judgments: [{ at: now, outcome }],
      };
      const [row] = await tx
        .insert(encounters)
        .values({
          expressionId: entry.row.id,
          kind: "attempt",
          text: req.text,
          cue,
          outcome,
          targetVersion: entry.row.targetVersion,
          feedback: JSON.stringify(feedback),
          createdAt: now,
        })
        .returning();
      saved.push({ entry, row, used: item.used, natural: item.natural, comparison: item.comparison, outcome });
    }
    return saved;
  });

  const items: PracticeItemResult[] = [];
  for (const s of inserted) {
    const reloaded = (await loadEntry(s.entry.row.id)) ?? s.entry;
    const counted = s.outcome === "pass" && s.row.cue !== "revealed" && didRowPromote(reloaded, s.row.id);
    items.push({
      expressionId: s.entry.row.id,
      target: s.entry.row.focus ?? s.entry.row.text,
      text: s.entry.row.text,
      focus: s.entry.row.focus,
      used: s.used,
      natural: s.natural,
      comparison: s.comparison,
      encounterId: s.row.id,
      outcome: s.outcome,
      counted,
      nextDueAt: nextDueOf(reloaded),
    });
  }

  return {
    overallFeedback: out.overallFeedback,
    rewrites: out.rewrites,
    items,
  };
}

export async function stats(): Promise<StatsResponse> {
  const library = await loadLibrary();
  const now = Date.now();
  let active = 0;
  let due = 0;
  let produced = 0;
  let graduated = 0;
  let usedInTalk = 0;
  for (const e of library) {
    if (e.row.status === "active") {
      active += 1;
      if (!e.folded.graduated && e.folded.dueAt <= now) due += 1;
    }
    if (e.folded.promotions > 0 || e.folded.usedInTalk > 0) produced += 1;
    if (e.folded.graduated) graduated += 1;
    if (e.folded.usedInTalk > 0) usedInTalk += 1;
  }
  return { active, due, produced, graduated, usedInTalk };
}
