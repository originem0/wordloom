import { and, asc, desc, eq, or, sql, type SQL, getTableColumns } from "drizzle-orm";
import { db } from "../db/index.js";
import { encounters, expressionPassageNotes, expressions } from "../db/schema.js";
import { foldTimeline, type Folded, type TimelineRow } from "./expressions-fold.js";
import type {
  AttemptFeedback,
  DuplicateResponse,
  EncounterView,
  ExpressionDetail,
  ExpressionSummary,
  LearningState,
} from "../../shared/expressions.js";

// Reading the expression library (v4). Originals, notes, glosses and timelines
// are always returned in full—reading never triggers masking or cool-down
// penalties. Practice recall hides the answer purely as local UI state.

export type ExpressionRow = typeof expressions.$inferSelect;
export type EncounterRow = typeof encounters.$inferSelect;

export interface Entry {
  row: ExpressionRow;
  /** Oldest first. */
  timeline: EncounterRow[];
  folded: Folded;
  /** Always false in v4 (active queue cap removed). */
  queued: boolean;
}

/** What an attempt row keeps in `feedback`. */
export function attemptFeedback(r: EncounterRow): AttemptFeedback | null {
  if (r.kind !== "attempt" || !r.feedback) return null;
  try {
    return JSON.parse(r.feedback) as AttemptFeedback;
  } catch {
    return null;
  }
}

export function currentState(row: ExpressionRow): LearningState {
  return {
    at: row.activeSince ?? row.createdAt,
    status: row.status as LearningState["status"],
    activeSince: row.activeSince,
    focus: row.focus,
    version: row.targetVersion ?? 0,
  };
}

function lastBefore<T>(values: T[] | undefined | null, matches: (value: T) => boolean) {
  if (values) for (let i = values.length - 1; i >= 0; i--) if (matches(values[i])) return values[i];
  return undefined;
}

function stateAt(row: ExpressionRow, at: number) {
  return lastBefore(row.learningHistory, (state) => state.at <= at) ?? row.learningHistory?.[0] ?? currentState(row);
}

function toTimelineRow(row: ExpressionRow, r: EncounterRow): TimelineRow {
  const feedback = attemptFeedback(r);
  return {
    id: r.id,
    kind: r.kind,
    cue: r.cue,
    outcome: r.outcome,
    createdAt: r.createdAt,
    judgedAt: feedback?.judgedAt,
    shownAt: feedback?.shownAt,
    activeAtAttempt: feedback?.activeSince !== undefined ? feedback.activeSince : stateAt(row, r.createdAt).activeSince,
    modelOutcome: feedback?.modelOutcome,
  };
}

function fold(row: ExpressionRow, timeline: EncounterRow[]): Folded {
  const state = currentState(row);
  const rows = timeline
    .filter((r) => r.kind === "met" || (r.targetVersion ?? 0) === state.version)
    .map((r) => toTimelineRow(row, r));
  return foldTimeline(rows, state.activeSince, row.snoozedUntil ?? null);
}

/** Whether a specific encounter row advanced the spacing level when folded in timeline order. */
export function didRowPromote(entry: Entry, rowId: number): boolean {
  const target = entry.timeline.find((r) => r.id === rowId);
  if (!target) return false;
  const version = target.targetVersion ?? 0;
  const state =
    version === (entry.row.targetVersion ?? 0)
      ? currentState(entry.row)
      : entry.row.learningHistory?.find((s) => s.version === version) ?? currentState(entry.row);
  const versionRows = entry.timeline
    .filter((r) => r.kind === "met" || (r.targetVersion ?? 0) === version)
    .map((r) => toTimelineRow(entry.row, r));
  const before = versionRows.filter(
    (r) => r.createdAt < target.createdAt || (r.createdAt === target.createdAt && r.id < target.id),
  );
  const upTo = versionRows.filter(
    (r) => r.createdAt < target.createdAt || (r.createdAt === target.createdAt && r.id <= target.id),
  );
  return foldTimeline(upTo, state.activeSince).promotions > foldTimeline(before, state.activeSince).promotions;
}

/** What a read needs: the database, or a transaction on it. */
type Reader = Pick<typeof db, "select">;

export const hasPassed = sql`exists (select 1 from encounters p where p.expression_id = ${expressions.id} and p.target_version = ${expressions.targetVersion} and ((p.kind = 'attempt' and p.outcome = 'pass') or p.kind = 'used'))`;

export async function loadLibrary(from: Reader = db, activeOnly = false, subset?: SQL): Promise<Entry[]> {
  const scope = and(activeOnly ? eq(expressions.status, "active") : undefined, subset);
  const rows = await from
    .select()
    .from(expressions)
    .where(scope)
    .orderBy(desc(expressions.createdAt), desc(expressions.id))
    .all();
  if (!rows.length) return [];
  const firstMet = sql`${encounters.id} = (select m.id from encounters m where m.expression_id = ${expressions.id} and m.kind = 'met' order by m.created_at, m.id limit 1)`;
  const history =
    activeOnly || subset === hasPassed
      ? undefined
      : or(eq(expressions.status, "active"), hasPassed, firstMet, eq(encounters.kind, "used"));
  const all = await from
    .select({
      ...getTableColumns(encounters),
      text: sql<string>`case when ${encounters.kind} = 'met' then ${encounters.text} else '' end`,
      textBefore: sql<string | null>`case when ${encounters.kind} = 'met' then ${encounters.textBefore} end`,
      myAttempt: sql<null>`null`,
      feedback: sql<string | null>`case when ${encounters.kind} = 'attempt' then ${encounters.feedback} end`,
    })
    .from(expressions)
    .innerJoin(encounters, eq(encounters.expressionId, expressions.id))
    .where(and(scope, history))
    .orderBy(asc(encounters.createdAt), asc(encounters.id))
    .all();
  const timelines = new Map<number, EncounterRow[]>();
  for (const r of all) {
    if (r.expressionId == null) continue;
    const timeline = timelines.get(r.expressionId);
    if (timeline) timeline.push(r);
    else timelines.set(r.expressionId, [r]);
  }
  return rows.map((row) => {
    const timeline = timelines.get(row.id) ?? [];
    return { row, timeline, folded: fold(row, timeline), queued: false };
  });
}

export async function loadEntry(id: number, from: Reader = db): Promise<Entry | null> {
  const row = await from.select().from(expressions).where(eq(expressions.id, id)).get();
  if (!row) return null;
  const timeline = await from
    .select()
    .from(encounters)
    .where(eq(encounters.expressionId, id))
    .orderBy(encounters.createdAt, encounters.id)
    .all();
  return { row, timeline, folded: fold(row, timeline), queued: false };
}

/** Active, non-graduated entries due at `now`, oldest dueAt first. */
export function testableAt(entries: Entry[], now: number): Entry[] {
  return entries
    .filter((e) => e.row.status === "active" && !e.folded.graduated && e.folded.dueAt <= now)
    .sort((a, b) => a.folded.dueAt - b.folded.dueAt || a.row.id - b.row.id);
}

export function toSummary(e: Entry, now = Date.now()): ExpressionSummary {
  const { row, folded } = e;
  const met = e.timeline.find((r) => r.kind === "met");
  const dueAt =
    row.status === "active" && !folded.graduated && Number.isFinite(folded.dueAt) ? folded.dueAt : null;
  return {
    id: row.id,
    ...(row.targetVersion && { targetVersion: row.targetVersion }),
    status: row.status as ExpressionSummary["status"],
    masked: false,
    text: row.text,
    focus: row.focus,
    intent: row.intent,
    intentBy: row.intentBy as ExpressionSummary["intentBy"],
    aiIntent: row.aiIntent,
    sourceType: (met?.sourceType ?? null) as ExpressionSummary["sourceType"],
    sourceTitle: met?.sourceTitle ?? null,
    occurredAt: met?.occurredAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    level: folded.level,
    dueAt,
    due: row.status === "active" && !folded.graduated && folded.dueAt <= now,
    snoozedUntil: row.snoozedUntil ?? null,
    produced: folded.promotions > 0 || folded.usedInTalk > 0,
    graduated: folded.graduated,
    queued: false,
  };
}

function toEncounterView(r: EncounterRow): EncounterView {
  return {
    id: r.id,
    kind: r.kind as EncounterView["kind"],
    createdAt: r.createdAt,
    occurredAt: r.occurredAt,
    cue: r.cue as EncounterView["cue"],
    outcome: r.outcome as EncounterView["outcome"],
    text: r.text,
    textBefore: r.textBefore,
    myAttempt: r.myAttempt,
    sourceType: r.sourceType as EncounterView["sourceType"],
    sourceTitle: r.sourceTitle,
    sourceLocator: r.sourceLocator,
    feedback: attemptFeedback(r),
  };
}

export async function toDetail(e: Entry, from: Reader = db, now = Date.now()): Promise<ExpressionDetail> {
  const summary = toSummary(e, now);
  const notes = expressionPassageNotes;
  return {
    ...summary,
    focusRange:
      e.row.focusStart != null && e.row.focus
        ? { start: e.row.focusStart, end: e.row.focusStart + e.row.focus.length }
        : null,
    legacyHistory:
      !!e.row.learningHistory?.[0]?.estimated ||
      !e.row.learningHistory ||
      e.row.learningHistory[0]?.at !== e.row.createdAt,
    note: e.row.note,
    passageNotes: await from
      .select({ start: notes.start, end: notes.end, body: notes.body, examples: notes.examples })
      .from(notes)
      .where(eq(notes.expressionId, e.row.id))
      .orderBy(notes.start, notes.end)
      .all(),
    gloss: e.row.gloss,
    annotated: e.row.gloss != null,
    activeSince: e.row.activeSince,
    timeline: e.timeline.map((r) => ({
      ...toEncounterView(r),
      ...(r.kind === "attempt" && r.targetVersion !== e.row.targetVersion
        ? { previousFocus: e.row.learningHistory?.find((state) => state.version === r.targetVersion)?.focus ?? null }
        : {}),
    })),
  };
}

/** An entry as the "already saved" answer names it. */
export function toDuplicate(e: Entry): DuplicateResponse["existing"][number] {
  const { id, masked, text, intent, createdAt } = toSummary(e);
  return { id, masked, text, intent, createdAt };
}
