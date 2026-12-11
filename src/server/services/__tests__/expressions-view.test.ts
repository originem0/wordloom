import { describe, it, expect } from "vitest";
import { foldTimeline } from "../expressions-fold.js";
import {
  didRowPromote,
  testableAt,
  toDetail,
  toSummary,
  type EncounterRow,
  type Entry,
  type ExpressionRow,
} from "../expressions-view.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 0, 10, 12, 0, 0);

let nextId = 1;
const encounter = (
  expressionId: number,
  kind: string,
  createdAt: number,
  extra: Partial<EncounterRow> = {},
): EncounterRow => ({
  id: nextId++,
  expressionId,
  kind,
  text: "",
  textBefore: null,
  myAttempt: null,
  sourceType: null,
  sourceTitle: null,
  sourceLocator: null,
  outcome: null,
  cue: null,
  feedback: null,
  targetVersion: 0,
  occurredAt: null,
  createdAt,
  ...extra,
});

function entry(
  id: number,
  activeSince: number | null,
  rows: [kind: string, at: number, extra?: Partial<EncounterRow>][] = [],
  over: Partial<ExpressionRow> = {},
): Entry {
  const row: ExpressionRow = {
    id,
    text: `text ${id}`,
    norm: `text ${id}`,
    focus: null,
    intent: "我想说…",
    intentBy: "self",
    aiIntent: "我想说 AI",
    gloss: "some gloss",
    note: "my note",
    status: activeSince == null ? "seen" : "active",
    activeSince,
    snoozedUntil: null,
    focusStart: null,
    learningHistory: null,
    targetVersion: 0,
    nextScene: null,
    createdAt: T0 - 5 * DAY,
    updatedAt: T0 - 5 * DAY,
    ...over,
  };
  const timeline = [
    encounter(id, "met", T0 - 5 * DAY),
    ...rows.map(([kind, at, extra]) => encounter(id, kind, at, extra)),
  ];
  const folded = foldTimeline(
    timeline.map((r) => ({ id: r.id, kind: r.kind, cue: r.cue, outcome: r.outcome, createdAt: r.createdAt })),
    row.activeSince,
    row.snoozedUntil,
  );
  return { row, timeline, folded, queued: false };
}

const ids = (entries: Entry[]) => entries.map((e) => e.row.id);

describe("testableAt (v4)", () => {
  it("returns active, non-graduated entries due at now without any cap", () => {
    const entries = [
      ...Array.from({ length: 15 }, (_, i) => entry(i + 1, T0 + i)),
      entry(16, null),
      entry(17, T0, [], { status: "retired" }),
      entry(18, T0, [], { snoozedUntil: T0 + 2 * DAY }),
    ];
    expect(ids(testableAt(entries, T0 + HOUR))).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    expect(ids(testableAt(entries, T0 + 2 * DAY))).toContain(18);
  });

  it("orders longest overdue first", () => {
    const entries = [entry(1, T0 + 2 * HOUR), entry(2, T0), entry(3, T0 + HOUR)];
    expect(ids(testableAt(entries, T0 + DAY))).toEqual([2, 3, 1]);
  });
});

describe("toSummary & toDetail (v4 unmasked)", () => {
  it("always returns full originals, focus, gloss, aiIntent, and spacing metadata", () => {
    const active = entry(2, T0);
    expect(toSummary(active, T0)).toMatchObject({
      masked: false,
      text: "text 2",
      intent: "我想说…",
      aiIntent: "我想说 AI",
      level: 0,
      dueAt: T0,
      due: true,
      snoozedUntil: null,
      produced: false,
      graduated: false,
      queued: false,
    });
  });

  it("marks produced when used spontaneously in talk", () => {
    const usedEntry = entry(3, T0, [["used", T0, { outcome: "pass" }]]);
    expect(toSummary(usedEntry, T0 + HOUR)).toMatchObject({
      level: 1,
      produced: true,
      due: false,
      dueAt: T0 + DAY,
    });
  });

  it("returns full timeline details and ignores malformed feedback JSON", async () => {
    const e = entry(1, T0, [
      ["attempt", T0, { cue: "need", outcome: "pass", text: "my sentence", feedback: JSON.stringify({ prompt: "p", status: "done" }) }],
      ["attempt", T0 + 1, { cue: "need", feedback: "{not json" }],
    ]);
    const detail = await toDetail(e);
    expect(detail).toMatchObject({ masked: false, text: "text 1", note: "my note", gloss: "some gloss" });
    expect(detail.timeline[1]).toMatchObject({ text: "my sentence", feedback: { prompt: "p", status: "done" } });
    expect(detail.timeline[2].feedback).toBeNull();
    expect(didRowPromote(e, e.timeline[1].id)).toBe(true);
    expect(didRowPromote(e, e.timeline[2].id)).toBe(false);
  });
});
