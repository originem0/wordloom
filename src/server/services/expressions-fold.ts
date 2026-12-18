// An expression's level, its due time and whether it "has been produced" are
// not stored anywhere: they are folded from its timeline on every read. Every
// constant of the schedule lives in this file, so changing one needs no
// migration and re-judges the whole history at once.

const DAY = 86_400_000;
// Spacing intervals (days) between independent promotions:
//   0 → 1 immediately on activation (+1d)
//   1 → 2 after +1d (+3d)
//   2 → 3 after +3d (+7d)
//   3 → 4 after +7d → graduated (auto-exits practice queue, dueAt = Infinity).
export const INTERVAL_DAYS = [1, 3, 7] as const;
export const GRADUATED_LEVEL = INTERVAL_DAYS.length + 1;
const GRADUATED = GRADUATED_LEVEL;

export interface TimelineRow {
  id: number;
  kind: string; // met | looked_up | reveal | attempt | used
  cue: string | null;
  outcome: string | null; // pass | fail | null = not judged yet
  createdAt: number;
  /** When the judgement came back (kept in `feedback`). */
  judgedAt?: number | null;
  shownAt?: number[];
  activeAtAttempt?: number | null;
  /** What the model had said, once the user has overturned it (kept in `feedback`). */
  modelOutcome?: string | null;
}

export interface Folded {
  level: number;
  /** Independent passes or spontaneous uses that advanced the spacing level. */
  promotions: number;
  graduated: boolean;
  /** Earliest moment the entry is due for practice; Infinity = never. */
  dueAt: number;
  /** Number of times spontaneously used in conversation (`kind === "used"`). */
  usedInTalk: number;
}

/**
 * Folds an expression's timeline into its spacing state.
 *
 * Rules (v4):
 * - Reading (`met`, `looked_up`, `reveal`) and failed or revealed warm-up attempts
 *   NEVER drop level or impose cool-down penalties.
 * - Newly active expressions (`level === 0`) are immediately due (`dueAt = activeSince`)
 *   so the learner can practice right away without artificial lock-out friction.
 * - Independent passes (`attempt` with `outcome === "pass"` and `cue !== "revealed"`)
 *   and spontaneous conversation uses (`kind === "used"`) advance the level when
 *   `t >= dueFor(t)` and schedule the next review at +1d, +3d, +7d (4th graduates).
 * - `snoozedUntil` postpones `dueAt` for upcoming prompts without disqualifying
 *   voluntary practice or spontaneous use.
 *
 * @param rows         one expression's encounters, in any order
 * @param activeSince  expressions.active_since; null while outside the active layer
 * @param snoozedUntil optional manual postpone timestamp (ms)
 */
export function foldTimeline(
  rows: TimelineRow[],
  activeSince: number | null,
  snoozedUntil: number | null = null,
): Folded {
  let level = 0;
  let promotions = 0;
  let usedInTalk = 0;
  let earliestAt = -Infinity;

  const dueFor = (t: number, entered: number | null) =>
    Math.max(earliestAt, entered != null && t >= entered ? entered : -Infinity);

  const promote = (t: number, entered: number | null) => {
    if (level < GRADUATED && t >= dueFor(t, entered)) {
      level += 1;
      promotions += 1;
      earliestAt = level < GRADUATED ? t + INTERVAL_DAYS[level - 1] * DAY : Infinity;
    }
  };

  const ordered = [...rows].sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  for (const r of ordered) {
    const t = r.createdAt;
    const entered = r.activeAtAttempt === undefined ? activeSince : r.activeAtAttempt;
    if (r.kind === "used") {
      usedInTalk += 1;
      promote(t, entered);
      continue;
    }
    if (r.kind !== "attempt" || r.outcome == null) continue;
    if (r.outcome === "pass" && r.cue !== "revealed") {
      promote(t, entered);
    }
  }

  const graduated = level >= GRADUATED;
  const baseDueAt = graduated || activeSince == null ? Infinity : Math.max(earliestAt, activeSince);
  const dueAt = graduated || activeSince == null ? Infinity : Math.max(baseDueAt, snoozedUntil ?? -Infinity);
  return { level, promotions, graduated, dueAt, usedInTalk };
}
