import { describe, it, expect } from "vitest";
import { foldTimeline, type TimelineRow } from "../expressions-fold.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 0, 10, 12, 0, 0);

let nextId = 1;
const row = (kind: string, createdAt: number, extra: Partial<TimelineRow> = {}): TimelineRow => ({
  id: nextId++,
  kind,
  cue: null,
  outcome: null,
  createdAt,
  ...extra,
});
const met = (t = T0 - 5 * DAY) => row("met", t);
const attempt = (t: number, cue: string, outcome: string | null) => row("attempt", t, { cue, outcome });
const reveal = (t: number, cue: string) => row("reveal", t, { cue });
const lookedUp = (t: number, cue: string | null) => row("looked_up", t, { cue });
const used = (t: number) => row("used", t, { outcome: "pass" });

// Promotion ladder in v4:
// level 0 -> 1 immediately at T0 (next due +1d)
// level 1 -> 2 at +1d (next due +3d)
// level 2 -> 3 at +3d (next due +7d)
// level 3 -> 4 at +7d (graduated, dueAt = Infinity)
const STEP_DAYS = [0, 1, 3, 7];
function climbed(n: number): { rows: TimelineRow[]; last: number } {
  const rows = [met()];
  let t = T0;
  for (let i = 0; i < n; i++) {
    t += STEP_DAYS[i] * DAY;
    rows.push(attempt(t, "need", "pass"));
  }
  return { rows, last: t };
}

describe("foldTimeline (v4 honest spacing)", () => {
  it("makes a newly active entry immediately playable at activeSince", () => {
    expect(foldTimeline([met()], T0)).toEqual({
      level: 0,
      promotions: 0,
      graduated: false,
      dueAt: T0,
      usedInTalk: 0,
    });
    expect(foldTimeline([met(), attempt(T0, "need", "pass")], T0)).toEqual({
      level: 1,
      promotions: 1,
      graduated: false,
      dueAt: T0 + DAY,
      usedInTalk: 0,
    });
  });

  it("prevents cheesing graduation in one sitting by enforcing 1d / 3d / 7d spacing", () => {
    const spam = [
      met(),
      attempt(T0, "need", "pass"),
      attempt(T0 + MIN, "need", "pass"),
      attempt(T0 + 2 * MIN, "need", "pass"),
      attempt(T0 + 3 * MIN, "need", "pass"),
    ];
    expect(foldTimeline(spam, T0)).toEqual({
      level: 1,
      promotions: 1,
      graduated: false,
      dueAt: T0 + DAY,
      usedInTalk: 0,
    });
  });

  it("graduates after 4 spaced independent passes (0d, +1d, +3d, +7d)", () => {
    expect(foldTimeline(climbed(3).rows, T0)).toMatchObject({
      level: 3,
      promotions: 3,
      graduated: false,
    });
    expect(foldTimeline(climbed(4).rows, T0)).toEqual({
      level: 4,
      promotions: 4,
      graduated: true,
      dueAt: Infinity,
      usedInTalk: 0,
    });
  });

  it("never drops level or imposes cooldown penalties on reading, reveal, or failed attempts", () => {
    const { rows, last } = climbed(2);
    const expectedDue = last + 3 * DAY;
    const withNoise = [
      ...rows,
      met(last + HOUR),
      lookedUp(last + 2 * HOUR, null),
      reveal(last + 3 * HOUR, "need"),
      attempt(last + 4 * HOUR, "need", "fail"),
      attempt(last + 5 * HOUR, "scene", "fail"),
      attempt(last + 6 * HOUR, "revealed", "pass"),
      attempt(last + 7 * HOUR, "need", null),
    ];
    expect(foldTimeline(withNoise, T0)).toEqual({
      level: 2,
      promotions: 2,
      graduated: false,
      dueAt: expectedDue,
      usedInTalk: 0,
    });
  });

  it("does not promote on revealed warm-up attempts, even when due", () => {
    expect(foldTimeline([met(), attempt(T0, "revealed", "pass")], T0)).toEqual({
      level: 0,
      promotions: 0,
      graduated: false,
      dueAt: T0,
      usedInTalk: 0,
    });
  });

  it("promotes on spontaneous conversation usage (`used`) and counts `usedInTalk`", () => {
    const rows = [met(), used(T0), used(T0 + HOUR), used(T0 + DAY)];
    expect(foldTimeline(rows, T0)).toEqual({
      level: 2,
      promotions: 2,
      graduated: false,
      dueAt: T0 + 4 * DAY,
      usedInTalk: 3,
    });
  });

  it("recomputes cleanly when a judgement is overturned", () => {
    const judged = attempt(T0, "need", "fail");
    expect(foldTimeline([met(), judged], T0)).toMatchObject({ level: 0, promotions: 0, dueAt: T0 });
    expect(foldTimeline([met(), { ...judged, outcome: "pass" }], T0)).toMatchObject({
      level: 1,
      promotions: 1,
      dueAt: T0 + DAY,
    });
  });

  it("respects snoozedUntil for dueAt without blocking voluntary practice", () => {
    const snoozed = T0 + 5 * DAY;
    expect(foldTimeline([met()], T0, snoozed).dueAt).toBe(snoozed);
    // Practicing while snoozed still advances level because snoozing is not a penalty.
    expect(foldTimeline([met(), attempt(T0 + HOUR, "need", "pass")], T0, snoozed)).toMatchObject({
      level: 1,
      promotions: 1,
      dueAt: snoozed,
    });
  });

  it("returns dueAt = Infinity when outside the active layer", () => {
    expect(foldTimeline([met()], null).dueAt).toBe(Infinity);
    expect(foldTimeline(climbed(2).rows, null)).toMatchObject({ level: 2, dueAt: Infinity });
  });

  it("is independent of input row order", () => {
    const { rows, last } = climbed(3);
    const all = [...rows, used(last + 7 * DAY), reveal(last + HOUR, "need")];
    const expected = foldTimeline(all, T0);
    expect(foldTimeline([...all].reverse(), T0)).toEqual(expected);
  });
});
