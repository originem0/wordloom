import { and, asc, count, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { db, readSnapshot } from "../db/index.js";
import { encounters, expressions, settings, talkReceipts, talkThreads, talkTurns } from "../db/schema.js";
import { failureReason } from "./ai-shared.js";
import { coachTurn, replyConversation, reviewConversation } from "./expressions-ai.js";
import { didRowPromote, loadEntry, loadLibrary, type Entry } from "./expressions-view.js";
import {
  EXPRESSION_LIMITS,
  LEARNING_MEMO_SETTING_KEY,
  TALK_FOCUS_LIMIT,
  TALK_HISTORY_TURNS,
  type Rewrite,
  type Suggestion,
  type TalkFailure,
  type TalkFocusExpression,
  type TalkRequest,
  type TalkReview,
  type TalkReviewGap,
  type TalkReviewTakeaway,
  type TalkThread,
  type TalkThreadResponse,
  type TalkTurn,
  type TalkUsedExpression,
} from "../../shared/expressions.js";

// 对谈 (v4): fast single-call streaming English conversation partner, automatic
// spontaneous expression detection (with anti-echo check), optional on-demand
// turn coaching, thread focus targets, and end-of-thread synthesis review.

/** What duplicates are found by: the focus, or the whole text without one. */
export const normalize = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/** Source of a pattern that matches `phrase` however it is spaced and
 *  whichever apostrophe it is typed with. */
export const phrasePattern = (phrase: string) =>
  phrase.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+").replace(/['‘’]/g, "['‘’]");

const MAX_REWRITES = 2;
const MAX_FRESH = 2;
const MAX_REVIEW_GAPS = 3;
const MAX_REVIEW_TAKEAWAYS = 3;
const MAX_REVIEW_TURNS = 24;
const MAX_REVIEW_CHARS = 16_000;
const MAX_REVIEW_FIELD_CHARS = 1_200;

// Common English irregular verb families: any form in a family matches any other,
// so expressions saved in past tense ("took it for granted", "brought up") still
// match base/progressive/participle uses in conversation, and vice versa.
const IRREGULAR_FAMILIES: readonly (readonly string[])[] = [
  ["be", "am", "is", "are", "was", "were", "been", "being"],
  ["have", "has", "had", "having"],
  ["do", "does", "did", "done", "doing"],
  ["go", "goes", "went", "gone", "going"],
  ["get", "gets", "got", "gotten", "getting"],
  ["make", "makes", "made", "making"],
  ["take", "takes", "took", "taken", "taking"],
  ["come", "comes", "came", "coming"],
  ["see", "sees", "saw", "seen", "seeing"],
  ["know", "knows", "knew", "known", "knowing"],
  ["give", "gives", "gave", "given", "giving"],
  ["find", "finds", "found", "finding"],
  ["think", "thinks", "thought", "thinking"],
  ["tell", "tells", "told", "telling"],
  ["become", "becomes", "became", "becoming"],
  ["show", "shows", "showed", "shown", "showing"],
  ["leave", "leaves", "left", "leaving"],
  ["feel", "feels", "felt", "feeling"],
  ["put", "puts", "putting"],
  ["bring", "brings", "brought", "bringing"],
  ["begin", "begins", "began", "begun", "beginning"],
  ["keep", "keeps", "kept", "keeping"],
  ["hold", "holds", "held", "holding"],
  ["write", "writes", "wrote", "written", "writing"],
  ["stand", "stands", "stood", "standing"],
  ["hear", "hears", "heard", "hearing"],
  ["let", "lets", "letting"],
  ["mean", "means", "meant", "meaning"],
  ["set", "sets", "setting"],
  ["meet", "meets", "met", "meeting"],
  ["run", "runs", "ran", "running"],
  ["pay", "pays", "paid", "paying"],
  ["sit", "sits", "sat", "sitting"],
  ["speak", "speaks", "spoke", "spoken", "speaking"],
  ["lie", "lies", "lay", "lain", "lying"],
  ["lead", "leads", "led", "leading"],
  ["read", "reads", "reading"],
  ["grow", "grows", "grew", "grown", "growing"],
  ["lose", "loses", "lost", "losing"],
  ["fall", "falls", "fell", "fallen", "falling"],
  ["send", "sends", "sent", "sending"],
  ["build", "builds", "built", "building"],
  ["understand", "understands", "understood", "understanding"],
  ["draw", "draws", "drew", "drawn", "drawing"],
  ["break", "breaks", "broke", "broken", "breaking"],
  ["spend", "spends", "spent", "spending"],
  ["cut", "cuts", "cutting"],
  ["rise", "rises", "rose", "risen", "rising"],
  ["drive", "drives", "drove", "driven", "driving"],
  ["buy", "buys", "bought", "buying"],
  ["wear", "wears", "wore", "worn", "wearing"],
  ["choose", "chooses", "chose", "chosen", "choosing"],
  ["catch", "catches", "caught", "catching"],
  ["deal", "deals", "dealt", "dealing"],
  ["win", "wins", "won", "winning"],
  ["forget", "forgets", "forgot", "forgotten", "forgetting"],
  ["hang", "hangs", "hung", "hanging"],
  ["hit", "hits", "hitting"],
  ["hurt", "hurts", "hurting"],
  ["lay", "lays", "laid", "laying"],
  ["lend", "lends", "lent", "lending"],
  ["shake", "shakes", "shook", "shaken", "shaking"],
  ["shoot", "shoots", "shot", "shooting"],
  ["shut", "shuts", "shutting"],
  ["sink", "sinks", "sank", "sunk", "sinking"],
  ["sleep", "sleeps", "slept", "sleeping"],
  ["slide", "slides", "slid", "sliding"],
  ["split", "splits", "splitting"],
  ["spread", "spreads", "spreading"],
  ["stick", "sticks", "stuck", "sticking"],
  ["strike", "strikes", "struck", "stricken", "striking"],
  ["swear", "swears", "swore", "sworn", "swearing"],
  ["sweep", "sweeps", "swept", "sweeping"],
  ["swing", "swings", "swung", "swinging"],
  ["teach", "teaches", "taught", "teaching"],
  ["tear", "tears", "tore", "torn", "tearing"],
  ["throw", "throws", "threw", "thrown", "throwing"],
  ["wake", "wakes", "woke", "woken", "waking"],
  ["bend", "bends", "bent", "bending"],
  ["bite", "bites", "bit", "bitten", "biting"],
  ["blow", "blows", "blew", "blown", "blowing"],
  ["burn", "burns", "burnt", "burned", "burning"],
  ["dig", "digs", "dug", "digging"],
  ["drink", "drinks", "drank", "drunk", "drinking"],
  ["eat", "eats", "ate", "eaten", "eating"],
  ["feed", "feeds", "fed", "feeding"],
  ["fight", "fights", "fought", "fighting"],
  ["fly", "flies", "flew", "flown", "flying"],
  ["forbid", "forbids", "forbade", "forbidden", "forbidding"],
  ["freeze", "freezes", "froze", "frozen", "freezing"],
  ["hide", "hides", "hid", "hidden", "hiding"],
  ["ring", "rings", "rang", "rung", "ringing"],
  ["sell", "sells", "sold", "selling"],
  ["shine", "shines", "shone", "shining"],
  ["shrink", "shrinks", "shrank", "shrunk", "shrinking"],
  ["sing", "sings", "sang", "sung", "singing"],
  ["steal", "steals", "stole", "stolen", "stealing"],
  ["swim", "swims", "swam", "swum", "swimming"],
  ["withdraw", "withdraws", "withdrew", "withdrawn", "withdrawing"],
];

const IRREGULAR_MAP = new Map<string, readonly string[]>();
for (const family of IRREGULAR_FAMILIES) {
  for (const form of family) {
    if (!IRREGULAR_MAP.has(form)) IRREGULAR_MAP.set(form, family);
  }
}

const OBJECT_PLACEHOLDERS = new Set(["something", "someone", "somebody", "sth", "sb"]);
const POSSESSIVE_SLOTS = new Set(["one's", "one’s", "someone's", "someone’s", "somebody's", "somebody’s", "my", "your", "his", "her", "their", "our"]);
const REFLEXIVE_SLOTS = new Set(["oneself", "myself", "yourself", "himself", "herself", "itself", "ourselves", "themselves"]);
const SEPARABLE_NP_PARTICLES = new Set(["up", "down", "out", "off", "away", "back", "over", "aside", "apart"]);
const SEPARABLE_PRONOUN_PARTICLES = new Set(["in", "on", "through", "around", "along", "about"]);
const SHORT_WORD = "[\\p{Script=Latin}\\p{N}'‘’-]+";
const OBJECT_PRONOUN = "(?:it|them|this|that|him|her|me|us|you)";
const SHORT_NP = `(?:${SHORT_WORD}(?:\\s+${SHORT_WORD}){0,2})`;
const SHORT_2WORD_NP = `(?:${SHORT_WORD}(?:\\s+${SHORT_WORD})?)`;
const POSSESSIVE_PATTERN = "(?:my|your|his|her|its|our|their|[\\p{Script=Latin}]+['‘’]s?)";
const REFLEXIVE_PATTERN = "(?:myself|yourself|himself|herself|itself|ourselves|yourselves|themselves|oneself)";

const sentences = (s: string) =>
  [...new Intl.Segmenter("en", { granularity: "sentence" }).segment(s)].map((x) => x.segment.trim());

/** Where `phrase` really stands in `texts`: its sentence, and the phrase as it
 *  is written there. Null when it is nowhere, or the sentence is too long. */
function quote(phrase: string, texts: string[]): Pick<Suggestion, "text" | "focus"> | null {
  const wanted = phrase.trim().toLowerCase();
  for (const text of wanted ? texts.flatMap(sentences) : []) {
    const at = text.toLowerCase().indexOf(wanted);
    if (at < 0 || text.length > EXPRESSION_LIMITS.text) continue;
    const focus = text.slice(at, at + wanted.length);
    return focus.length < text.length && focus.length <= EXPRESSION_LIMITS.focus ? { text, focus } : { text };
  }
  return null;
}

/** Builds a pattern for a single English word allowing irregular and regular inflections. */
function wordInflectionPattern(word: string): string {
  const lower = word.toLowerCase();
  const irregular = IRREGULAR_MAP.get(lower);
  if (irregular) {
    return `(?:${irregular.map(phrasePattern).join("|")})`;
  }
  const esc = phrasePattern(word);
  if (!/^[\p{Script=Latin}]{3,}$/u.test(word)) return esc;
  const variants = [`${esc}(?:s|es|ed|d|ing)?`];
  if (lower.endsWith("e") && lower.length >= 4) {
    variants.push(`${phrasePattern(word.slice(0, -1))}ing`);
  } else if (lower.endsWith("y") && lower.length >= 4 && !/[aeiou]y$/i.test(lower)) {
    variants.push(`${phrasePattern(word.slice(0, -1))}(?:ies|ied)`);
  } else if (/[aeiou][^aeiouwxy]$/i.test(lower)) {
    // Doubled final consonant (stopped/stopping, dropped/dropping, planned/planning).
    variants.push(`${esc}${phrasePattern(word.slice(-1))}(?:ed|ing)`);
  }
  // If the saved form is already regular past/gerund (e.g. "dawned", "brushed"),
  // also allow matching its base and sibling inflections.
  if (lower.endsWith("ed") && lower.length >= 5) {
    const stem = phrasePattern(word.slice(0, -2));
    variants.push(`${stem}(?:s|es|e|ed|ing)?`);
  } else if (lower.endsWith("ing") && lower.length >= 6) {
    const stem = phrasePattern(word.slice(0, -3));
    variants.push(`${stem}(?:s|es|e|ed|d)?`);
  }
  return variants.length > 1 ? `(?:${variants.join("|")})` : variants[0];
}

function tokenPattern(word: string, index: number, total: number): string {
  const lower = word.toLowerCase();
  if (OBJECT_PLACEHOLDERS.has(lower)) return SHORT_NP;
  // Interior "it" in a 3+ word idiom (e.g. "take it for granted", "brush it off")
  // accepts a short object slot ("take this for granted", "brush the comment off").
  if (lower === "it" && index > 0 && index < total - 1 && total >= 3) return SHORT_NP;
  if (index > 0 && POSSESSIVE_SLOTS.has(lower)) return POSSESSIVE_PATTERN;
  if (index > 0 && REFLEXIVE_SLOTS.has(lower)) return REFLEXIVE_PATTERN;
  if (index === 0) return wordInflectionPattern(word);
  // Also inflect known irregular verbs that appear after an introductory word (e.g. "it dawned on me").
  if (IRREGULAR_MAP.has(lower)) return wordInflectionPattern(word);
  return phrasePattern(word);
}

function targetMatcher(raw: string): RegExp | null {
  const target = raw.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  if (!target || target.length < 2 || !/\p{Script=Latin}/u.test(target)) return null;
  const parts = target.split(/\s+/);
  let body: string;
  if (parts.length === 1) {
    body = wordInflectionPattern(parts[0]);
  } else if (parts.length === 2 && SEPARABLE_NP_PARTICLES.has(parts[1].toLowerCase())) {
    // Separable phrasal verb ("bring up" -> "brought it up", "put the meeting off").
    body = `${wordInflectionPattern(parts[0])}\\s+(?:${SHORT_2WORD_NP}\\s+)?${phrasePattern(parts[1])}`;
  } else if (parts.length === 2 && SEPARABLE_PRONOUN_PARTICLES.has(parts[1].toLowerCase())) {
    // Prepositional/pronoun-separable verb ("hand in" -> "hand it in", without matching "got a coffee in").
    body = `${wordInflectionPattern(parts[0])}\\s+(?:${OBJECT_PRONOUN}\\s+)?${phrasePattern(parts[1])}`;
  } else {
    body = parts.map((p, i) => tokenPattern(p, i, parts.length)).join("\\s+");
  }
  return new RegExp(`(?<![\\p{Script=Latin}\\p{N}])${body}(?![\\p{Script=Latin}\\p{N}])`, "iu");
}

export interface DetectedUse {
  entry: Entry;
  counted: boolean;
}

/**
 * Scans the learner's English message for active or thread-focus expressions.
 * Anti-echo honesty check: if the immediately preceding partner reply already
 * contained the same target phrase, it is marked `counted: false`.
 */
export function detectUsedExpressions(
  said: string,
  candidates: Entry[],
  previousReply?: string,
): DetectedUse[] {
  if (/\p{Script=Han}/u.test(said) || !/\p{Script=Latin}/u.test(said)) return [];
  const matches: DetectedUse[] = [];
  const seen = new Set<number>();
  for (const entry of candidates) {
    if (seen.has(entry.row.id)) continue;
    const re = targetMatcher(entry.row.focus ?? entry.row.text);
    if (!re || !re.test(said)) continue;
    seen.add(entry.row.id);
    const echoed = Boolean(previousReply && re.test(previousReply));
    matches.push({ entry, counted: !echoed });
  }
  return matches;
}

interface TalkNotes {
  coached: boolean;
  fix: Suggestion | null;
  rewrites: Rewrite[];
  fresh: Suggestion[];
  usedExpressions: TalkUsedExpression[];
  coachingFailure?: TalkFailure["reason"];
}

type TurnRow = typeof talkTurns.$inferSelect;

function parseNotes(raw: string): TalkNotes {
  try {
    const parsed = JSON.parse(raw) as Partial<TalkNotes> & {
      fix?: Suggestion | null;
      rewrites?: Rewrite[];
      fresh?: Suggestion[];
    };
    const fix = parsed.fix ?? null;
    const rewrites = Array.isArray(parsed.rewrites) ? parsed.rewrites : [];
    const fresh = Array.isArray(parsed.fresh) ? parsed.fresh : [];
    const usedExpressions = Array.isArray(parsed.usedExpressions) ? parsed.usedExpressions : [];
    const coached =
      typeof parsed.coached === "boolean"
        ? parsed.coached
        : Boolean(fix || rewrites.length > 0 || fresh.length > 0);
    return {
      coached,
      fix,
      rewrites,
      fresh,
      usedExpressions,
      ...(parsed.coachingFailure ? { coachingFailure: parsed.coachingFailure } : {}),
    };
  } catch {
    return { coached: false, fix: null, rewrites: [], fresh: [], usedExpressions: [] };
  }
}

function present(row: TurnRow): TalkTurn {
  const notes = parseNotes(row.notes);
  return {
    id: row.id,
    thread: row.thread,
    createdAt: row.createdAt,
    said: row.said,
    reply: row.reply,
    coached: notes.coached,
    fix: notes.fix,
    rewrites: notes.rewrites,
    fresh: notes.fresh,
    usedExpressions: notes.usedExpressions,
    ...(notes.coachingFailure ? { coachingFailure: notes.coachingFailure } : {}),
  };
}

async function loadLearningMemo(): Promise<string | undefined> {
  const row = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, LEARNING_MEMO_SETTING_KEY))
    .get();
  const memo = row?.value?.trim();
  return memo || undefined;
}

async function history(thread?: number, before?: number) {
  if (thread == null) return { turns: [] as TurnRow[], total: 0 };
  const condition = and(eq(talkTurns.thread, thread), before == null ? undefined : lt(talkTurns.id, before));
  return readSnapshot(async (tx) => {
    const size = await tx.select({ n: count() }).from(talkTurns).where(condition).get();
    const total = size?.n ?? 0;
    const recent = await tx
      .select()
      .from(talkTurns)
      .where(condition)
      .orderBy(desc(talkTurns.id))
      .limit(TALK_HISTORY_TURNS)
      .all();
    const turns = recent.reverse();
    if (total > TALK_HISTORY_TURNS) {
      turns[0] = (await tx.select().from(talkTurns).where(condition).orderBy(asc(talkTurns.id)).limit(1).get())!;
    }
    return { turns, total };
  });
}

async function buildFocusExpressions(focusIds: number[], turns: TurnRow[]): Promise<TalkFocusExpression[]> {
  const uniqueIds = [...new Set(focusIds)].slice(0, TALK_FOCUS_LIMIT);
  if (!uniqueIds.length) return [];
  const entries = await loadLibrary(db, false, inArray(expressions.id, uniqueIds));
  const byId = new Map(entries.map((e) => [e.row.id, e]));
  const usedInThread = new Set<number>();
  for (const t of turns) {
    for (const u of parseNotes(t.notes).usedExpressions) usedInThread.add(u.id);
  }
  const result: TalkFocusExpression[] = [];
  for (const id of uniqueIds) {
    const e = byId.get(id);
    if (!e) continue;
    result.push({
      id: e.row.id,
      text: e.row.text,
      focus: e.row.focus,
      intent: e.row.intent,
      aiIntent: e.row.aiIntent,
      gloss: e.row.gloss,
      level: e.folded.level,
      usedInThread: usedInThread.has(e.row.id),
    });
  }
  return result;
}

/**
 * One turn of 对谈. Null when `thread` names no conversation.
 * Fast single LLM call (streams directly with zero buffering delay); spontaneous
 * expression detection runs locally and records `used` encounters atomically.
 */
type TalkOptions = { onDelta: (text: string) => Promise<void>; signal?: AbortSignal };
const pendingMessages = new Map<string, { said: string; thread?: number; result: ReturnType<typeof talkOnce> }>();

export async function talk(q: TalkRequest, opts?: TalkOptions) {
  if (!q.messageId) return talkOnce(q, opts);
  const pending = pendingMessages.get(q.messageId);
  if (pending) return pending.said === q.said && pending.thread === q.thread ? pending.result : null;
  const result = talkOnce(q, opts);
  pendingMessages.set(q.messageId, { said: q.said, thread: q.thread, result });
  try {
    return await result;
  } finally {
    pendingMessages.delete(q.messageId);
  }
}

async function talkOnce(
  q: TalkRequest,
  opts?: TalkOptions,
): Promise<TalkTurn | { failed: TalkFailure["reason"] } | null> {
  if (q.messageId && (await db.select().from(talkReceipts).where(eq(talkReceipts.id, q.messageId)).get())) {
    const row = await db.select().from(talkTurns).where(eq(talkTurns.messageId, q.messageId)).get();
    return row && row.said === q.said && (q.thread == null || row.thread === q.thread) ? present(row) : null;
  }

  const { turns: earlier, total } = await history(q.thread);
  if (q.thread != null && !total) return null;

  const [library, learningMemo, existingThread] = await Promise.all([
    loadLibrary(),
    loadLearningMemo(),
    q.thread != null ? db.select().from(talkThreads).where(eq(talkThreads.id, q.thread)).get() : Promise.resolve(undefined),
  ]);
  const byId = new Map(library.map((e) => [e.row.id, e]));

  const rawFocusIds = q.thread != null ? (existingThread?.focusIds ?? []) : (q.focusIds ?? []);
  const focusIds = [...new Set(rawFocusIds)].filter((id) => byId.has(id)).slice(0, TALK_FOCUS_LIMIT);
  const focusExpressions = focusIds.map((id) => {
    const e = byId.get(id)!;
    return {
      target: e.row.focus ?? e.row.text,
      intent: e.row.intent ?? e.row.aiIntent ?? "",
    };
  });

  const signal = opts?.signal
    ? AbortSignal.any([opts.signal, AbortSignal.timeout(45_000)])
    : AbortSignal.timeout(45_000);

  let reply: string;
  try {
    reply = await replyConversation(
      {
        said: q.said,
        history: earlier.map((t) => ({ said: t.said, reply: t.reply })),
        learningMemo,
        focusExpressions: focusExpressions.length ? focusExpressions : undefined,
      },
      {
        signal,
        onDelta: async (delta) => {
          signal.throwIfAborted();
          if (opts) await opts.onDelta(delta);
        },
      },
    );
    signal.throwIfAborted();
    reply = reply.trim();
    if (!reply || reply.length > 8000) throw new Error("Invalid reply");
  } catch (err) {
    const failed = failureReason(err) as TalkFailure["reason"];
    console.warn(`[expressions] talk failed: ${failed}`);
    return { failed };
  }

  const focusSet = new Set(focusIds);
  const candidates = library.filter((e) => e.row.status === "active" || focusSet.has(e.row.id));
  const previousReply = earlier.at(-1)?.reply;
  const detected = detectUsedExpressions(q.said, candidates, previousReply);
  const now = Date.now();

  const saved = await db.transaction(async (tx) => {
    if (
      q.thread != null &&
      !(await tx.select({ id: talkTurns.id }).from(talkTurns).where(eq(talkTurns.thread, q.thread)).limit(1).get())
    ) {
      return null;
    }
    if (q.messageId) {
      const receipt = await tx.insert(talkReceipts).values({ id: q.messageId }).onConflictDoNothing().returning().get();
      if (!receipt) return null;
    }
    const thread =
      q.thread ??
      (
        await tx
          .insert(talkThreads)
          .values({ focusIds: focusIds.length ? focusIds : null, createdAt: now })
          .returning()
          .get()
      ).id;

    // Verify detected expressions still exist to prevent FK errors if deleted concurrently.
    const liveMap = new Map<number, { id: number; targetVersion: number }>();
    if (detected.length > 0) {
      const liveRows = await tx
        .select({ id: expressions.id, targetVersion: expressions.targetVersion })
        .from(expressions)
        .where(inArray(expressions.id, detected.map((d) => d.entry.row.id)))
        .all();
      for (const r of liveRows) liveMap.set(r.id, r);
    }
    const liveDetected = detected.filter((d) => liveMap.has(d.entry.row.id));
    const usedExpressions: TalkUsedExpression[] = liveDetected.map((d) => ({
      id: d.entry.row.id,
      text: d.entry.row.text,
      focus: d.entry.row.focus,
      counted: d.counted,
      promoted: false,
      graduated: false,
    }));

    const notes: TalkNotes = {
      coached: false,
      fix: null,
      rewrites: [],
      fresh: [],
      usedExpressions,
    };
    let turnRow = await tx
      .insert(talkTurns)
      .values({ thread, messageId: q.messageId, said: q.said, reply, notes: JSON.stringify(notes), createdAt: now })
      .returning()
      .get();

    const countedUses = liveDetected.filter((d) => d.counted);
    if (countedUses.length > 0) {
      const inserted = await tx
        .insert(encounters)
        .values(
          countedUses.map((d) => ({
            expressionId: d.entry.row.id,
            targetVersion: liveMap.get(d.entry.row.id)!.targetVersion,
            kind: "used",
            text: q.said,
            sourceType: "chat",
            sourceLocator: `talk:${turnRow.id}`,
            outcome: "pass",
            createdAt: now,
          })),
        )
        .returning({ id: encounters.id, expressionId: encounters.expressionId });

      const outcomeByExpr = new Map<number, { promoted: boolean; graduated: boolean }>();
      for (const enc of inserted) {
        if (enc.expressionId == null) continue;
        const reloaded = await loadEntry(enc.expressionId, tx);
        const promoted = reloaded ? didRowPromote(reloaded, enc.id) : false;
        outcomeByExpr.set(enc.expressionId, {
          promoted,
          graduated: promoted && Boolean(reloaded?.folded.graduated),
        });
      }

      const enriched: TalkUsedExpression[] = usedExpressions.map((u) => {
        const meta = outcomeByExpr.get(u.id);
        return meta ? { ...u, promoted: meta.promoted, graduated: meta.graduated } : u;
      });
      notes.usedExpressions = enriched;
      turnRow = (await tx
        .update(talkTurns)
        .set({ notes: JSON.stringify(notes) })
        .where(eq(talkTurns.id, turnRow.id))
        .returning()
        .get()) ?? turnRow;
    }
    return turnRow;
  });

  return saved ? present(saved) : null;
}

/** A missing thread is refused before opening an SSE response. */
export const hasThread = async (thread: number) =>
  Boolean(await db.select({ id: talkTurns.id }).from(talkTurns).where(eq(talkTurns.thread, thread)).limit(1).get());

const coachingJobs = new Map<number, Promise<TalkTurn | { failed: TalkFailure["reason"] } | null>>();

/** On-demand coaching breakdown for one saved turn. */
export async function coachTalkTurn(
  id: number,
  signal?: AbortSignal,
): Promise<TalkTurn | { failed: TalkFailure["reason"] } | null> {
  const pending = coachingJobs.get(id);
  if (pending) return pending;

  const work = (async (): Promise<TalkTurn | { failed: TalkFailure["reason"] } | null> => {
    const row = await db.select().from(talkTurns).where(eq(talkTurns.id, id)).get();
    if (!row) return null;
    const existing = parseNotes(row.notes);
    if (existing.coached && !existing.coachingFailure) return present(row);

    const { turns: told } = await history(row.thread, row.id);
    let out;
    try {
      out = await coachTurn(
        {
          said: row.said,
          reply: row.reply,
          history: told.map((t) => ({ said: t.said, reply: t.reply })),
        },
        { signal },
      );
    } catch (err) {
      const reason = failureReason(err) as TalkFailure["reason"];
      console.warn(`[expressions] coach turn #${id} failed: ${reason}`);
      return { failed: reason };
    }

    const fix = out.fix && normalize(out.fix.text) !== normalize(row.said) ? out.fix : null;
    const corrected = new Set<string>();
    const rewrites = out.rewrites
      .filter((r) => {
        const key = `${normalize(r.from)}\n${normalize(r.to)}`;
        if (
          !r.from ||
          !r.to ||
          normalize(r.to) === normalize(r.from) ||
          !row.said.includes(r.from) ||
          corrected.has(key) ||
          (fix && normalize(r.to) === normalize(fix.text))
        ) {
          return false;
        }
        corrected.add(key);
        return true;
      })
      .slice(0, MAX_REWRITES);

    const fresh: Suggestion[] = [];
    const offered = new Set([...(fix ? [normalize(fix.text)] : []), ...rewrites.map((r) => normalize(r.to))]);
    for (const s of out.fresh) {
      const kept = fresh.length < MAX_FRESH ? quote(s.text, [row.reply, ...(fix ? [fix.text] : [])]) : null;
      const key = kept && normalize(kept.focus ?? kept.text);
      if (kept && key && !offered.has(key)) {
        fresh.push({ ...kept, why: s.why });
        offered.add(key);
      }
    }

    const updatedNotes: TalkNotes = {
      coached: true,
      fix,
      rewrites,
      fresh,
      usedExpressions: existing.usedExpressions,
    };
    const saved = await db
      .update(talkTurns)
      .set({ notes: JSON.stringify(updatedNotes) })
      .where(eq(talkTurns.id, id))
      .returning()
      .get();
    return saved ? present(saved) : null;
  })();

  coachingJobs.set(id, work);
  try {
    return await work;
  } finally {
    coachingJobs.delete(id);
  }
}

/** Updates the active focus expressions (0..3) carried on a conversation thread. */
export async function updateThreadFocus(
  threadId: number,
  focusIds: number[],
): Promise<TalkFocusExpression[] | null> {
  const turns = await db
    .select()
    .from(talkTurns)
    .where(eq(talkTurns.thread, threadId))
    .orderBy(asc(talkTurns.id))
    .all();
  if (!turns.length) return null;

  const requested = [...new Set(focusIds)].slice(0, TALK_FOCUS_LIMIT);
  const validRows = requested.length
    ? await db.select({ id: expressions.id }).from(expressions).where(inArray(expressions.id, requested)).all()
    : [];
  const validSet = new Set(validRows.map((r) => r.id));
  const cleanIds = requested.filter((id) => validSet.has(id));

  await db
    .insert(talkThreads)
    .values({ id: threadId, focusIds: cleanIds.length ? cleanIds : null, createdAt: turns[0].createdAt })
    .onConflictDoUpdate({
      target: talkThreads.id,
      set: { focusIds: cleanIds.length ? cleanIds : null },
    });

  return buildFocusExpressions(cleanIds, turns);
}

/** Bounds long conversations for end-of-thread review so 20+ turn chats stay inside timeout & context budgets. */
export function selectReviewTurns(rows: Pick<TurnRow, "said" | "reply">[]): { said: string; reply: string }[] {
  const trimField = (s: string) => (s.length > MAX_REVIEW_FIELD_CHARS ? `${s.slice(0, MAX_REVIEW_FIELD_CHARS - 1)}…` : s);
  const formatted = rows.map((r) => ({ said: trimField(r.said), reply: trimField(r.reply) }));
  const charCost = (t: { said: string; reply: string }) => t.said.length + t.reply.length;
  const totalChars = formatted.reduce((sum, t) => sum + charCost(t), 0);
  if (formatted.length <= MAX_REVIEW_TURNS && totalChars <= MAX_REVIEW_CHARS) return formatted;

  // Keep the opening 2 turns for topic framing plus as many most-recent turns as fit.
  const head = formatted.slice(0, Math.min(2, formatted.length));
  const rest = formatted.slice(head.length);
  let used = head.reduce((sum, t) => sum + charCost(t), 0);
  const tail: { said: string; reply: string }[] = [];
  for (let i = rest.length - 1; i >= 0; i--) {
    if (head.length + tail.length >= MAX_REVIEW_TURNS) break;
    const cost = charCost(rest[i]);
    if (tail.length > 0 && used + cost > MAX_REVIEW_CHARS) break;
    tail.push(rest[i]);
    used += cost;
  }
  tail.reverse();
  return [...head, ...tail];
}

/** End-of-thread review extracting expression gaps, takeaways, and a suggested learning memo. */
export async function reviewThread(
  threadId: number,
  signal?: AbortSignal,
): Promise<TalkReview | { failed: TalkFailure["reason"] } | null> {
  const rows = await db
    .select()
    .from(talkTurns)
    .where(eq(talkTurns.thread, threadId))
    .orderBy(asc(talkTurns.id))
    .all();
  if (!rows.length) return null;

  const [threadRow, learningMemo] = await Promise.all([
    db.select().from(talkThreads).where(eq(talkThreads.id, threadId)).get(),
    loadLearningMemo(),
  ]);

  const usedIdsSet = new Set<number>();
  const usedTargets = new Set<string>();
  for (const r of rows) {
    for (const u of parseNotes(r.notes).usedExpressions) {
      usedIdsSet.add(u.id);
      usedTargets.add(u.focus ?? u.text);
    }
  }

  const focusIds = threadRow?.focusIds ?? [];
  const focusEntries = focusIds.length
    ? await loadLibrary(db, false, inArray(expressions.id, focusIds))
    : [];
  const focusExpressions = focusEntries.map((e) => ({
    target: e.row.focus ?? e.row.text,
    intent: e.row.intent ?? e.row.aiIntent ?? "",
  }));

  let out;
  try {
    out = await reviewConversation(
      {
        turns: selectReviewTurns(rows),
        focusExpressions: focusExpressions.length ? focusExpressions : undefined,
        usedExpressions: usedTargets.size ? [...usedTargets] : undefined,
        learningMemo,
      },
      { signal },
    );
  } catch (err) {
    const reason = failureReason(err) as TalkFailure["reason"];
    console.warn(`[expressions] review thread #${threadId} failed: ${reason}`);
    return { failed: reason };
  }

  const gaps: TalkReviewGap[] = out.gaps.slice(0, MAX_REVIEW_GAPS).map((g) => ({
    originalSaid: g.originalSaid,
    intent: g.intent,
    naturalEnglish: g.naturalEnglish,
    ...(g.focus && g.naturalEnglish.includes(g.focus) ? { focus: g.focus } : {}),
    why: g.why,
  }));

  const replies = rows.map((r) => r.reply);
  const takeaways: TalkReviewTakeaway[] = out.takeaways
    .filter((t) => Boolean(t.text.trim()))
    .sort((a, b) => {
      // Prefer takeaways copied verbatim from a partner reply.
      const aInReply = Number(replies.some((r) => r.includes(a.text)));
      const bInReply = Number(replies.some((r) => r.includes(b.text)));
      return bInReply - aInReply;
    })
    .slice(0, MAX_REVIEW_TAKEAWAYS)
    .map((t) => ({
      text: t.text,
      ...(t.focus && t.text.includes(t.focus) ? { focus: t.focus } : {}),
      intent: t.intent,
      why: t.why,
    }));

  const reviewedAt = Date.now();
  const review: TalkReview = {
    summary: out.summary,
    gaps,
    takeaways,
    usedIds: [...usedIdsSet],
    suggestedMemo: out.suggestedMemo,
    reviewedAt,
  };

  await db
    .insert(talkThreads)
    .values({
      id: threadId,
      focusIds: threadRow?.focusIds ?? null,
      reviewJson: review,
      reviewedAt,
      createdAt: rows[0].createdAt,
    })
    .onConflictDoUpdate({
      target: talkThreads.id,
      set: { reviewJson: review, reviewedAt },
    });

  return review;
}

/** A conversation thread with its turns, focus targets, and review. Null when there is none. */
export async function readThread(threadId: number): Promise<TalkThreadResponse | null> {
  const rows = await db
    .select()
    .from(talkTurns)
    .where(eq(talkTurns.thread, threadId))
    .orderBy(asc(talkTurns.id))
    .all();
  if (!rows.length) return null;
  const threadRow = await db.select().from(talkThreads).where(eq(talkThreads.id, threadId)).get();
  const focus = await buildFocusExpressions(threadRow?.focusIds ?? [], rows);
  return {
    thread: threadId,
    turns: rows.map(present),
    focus,
    review: threadRow?.reviewJson ?? null,
  };
}

/** Every conversation, the latest first, each by the start of its opening message. */
export async function threads(): Promise<TalkThread[]> {
  const rows = await db.all<{
    thread: number;
    said: string;
    turns: number;
    updatedAt: number;
    focusIds: string | null;
    reviewedAt: number | null;
  }>(sql`
    select t.thread as thread, t.said as said, c.turns as turns, c.updated_at as updatedAt,
           tt.focus_ids as focusIds, tt.reviewed_at as reviewedAt
    from talk_turns t
    join (select min(id) as first, count(*) as turns, max(created_at) as updated_at from talk_turns group by thread) c on c.first = t.id
    left join talk_threads tt on tt.id = t.thread
    order by c.updated_at desc, t.thread desc`);
  return rows.map(({ said, focusIds, reviewedAt, ...rest }) => {
    let focusCount = 0;
    if (focusIds) {
      try {
        const parsed = JSON.parse(focusIds);
        if (Array.isArray(parsed)) focusCount = parsed.length;
      } catch {
        focusCount = 0;
      }
    }
    return {
      ...rest,
      title: said.replace(/\s+/g, " ").slice(0, 60),
      focusCount,
      reviewedAt: reviewedAt ?? null,
    };
  });
}

/** Forgets a conversation. The rows its turns left on the timelines stay: they are what happened. */
export const dropThread = (thread: number) =>
  db.transaction(async (tx) => {
    await tx.delete(talkTurns).where(eq(talkTurns.thread, thread));
    await tx.delete(talkThreads).where(eq(talkThreads.id, thread));
  });

/** Speech reads the saved partner reply directly without blanking. */
export async function speechText(turnId: number): Promise<string | null> {
  const row = await db.select({ reply: talkTurns.reply }).from(talkTurns).where(eq(talkTurns.id, turnId)).get();
  return row ? row.reply : null;
}
