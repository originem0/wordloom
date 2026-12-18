// The contract between the expressions API (/api/expressions, admin only) and
// the 表达 / 对谈 pages: types, plus the few constants both sides must agree on.
// Everything that travels in these shapes is private data.
//
//   GET    /                                ExpressionListResponse
//   POST   /                                CaptureRequest   → 201 ExpressionDetail | 409 DuplicateResponse
//   POST   /batch-status                    BatchStatusRequest → BatchStatusResponse
//   GET    /:id                             ExpressionDetail
//   PATCH  /:id                             ExpressionPatch  → ExpressionDetail
//   PATCH  /:id/passage-notes               PassageNoteChange → ExpressionDetail
//   DELETE /:id                             → 204; permanently removes the entry and its timeline
//   POST   /:id/encounters                  EncounterRequest → 201 ExpressionDetail
//   POST   /:id/annotate                    → ExpressionDetail | 502 { code: "ANNOTATE_FAILED" }
//   GET    /:id/scene                       SceneResponse | 404 { code: "NO_SCENE" }
//   POST   /:id/attempts                    AttemptRequest   → 201 AttemptResponse | 409 { code: "NOT_ACTIVE" }
//   POST   /attempts/:encounterId/judge     → AttemptResponse
//   POST   /attempts/:encounterId/overturn  OverturnRequest  → AttemptResponse | 409 { code: "NOT_JUDGED" }
//   POST   /practice                        PracticeRequest  → 201 PracticeResponse | 502 { code: "PRACTICE_FAILED" }
//   GET    /try?exclude=1,2                 TryResponse
//   POST   /talk                            TalkRequest      → 201 TalkTurn | SSE | 502 { code: "TALK_FAILED", reason }
//   GET    /talk                            TalkListResponse
//   GET    /talk/:thread                    TalkThreadResponse
//   PATCH  /talk/:thread/focus              TalkFocusRequest → { focus: TalkFocusExpression[] }
//   POST   /talk/:thread/review             → { review: TalkReview } | 502 { code: "REVIEW_FAILED", reason }
//   DELETE /talk/:thread                    → 204
//   POST   /talk/turn/:id/coach             → TalkTurn | 502 { code: "COACH_FAILED", reason }
//   POST   /pick                            PickRequest      → PickResponse | 502 { code: "PICK_FAILED" }
//   GET    /stats                           StatsResponse

export const EXPRESSION_STATUSES = ["seen", "active", "retired"] as const;
export type ExpressionStatus = (typeof EXPRESSION_STATUSES)[number];

/** The four tags on the capture box. The server alone writes a fifth value,
 *  "find", for an entry kept from what the partner wrote in 对谈. */
export const SOURCE_TYPES = ["chat", "book", "video", "other"] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export type EncounterKind = "met" | "looked_up" | "reveal" | "attempt" | "used";
export type IntentBy = "self" | "find" | "paste" | "ai";
/** What the user had seen before an attempt. "revealed" means the user looked
 *  at the target expression before writing (practice warm-up, does not advance
 *  the spacing level). */
export type Cue = "none" | "need" | "scene" | "revealed" | "masked";
export type Outcome = "pass" | "fail";

/** Upper bounds the server enforces and the page mirrors with maxLength. */
export const EXPRESSION_LIMITS = {
  text: 4000,
  focus: 200,
  sourceTitle: 200,
  sourceLocator: 500,
  note: 4000,
  intent: 1000,
  said: 4000,
  attempt: 2000,
  paste: 10000,
  memo: 2000,
} as const;

/** Maximum expressions carried as active focus targets in a single conversation. */
export const TALK_FOCUS_LIMIT = 3;

/** What the partner is told of a conversation: its opening turn plus the latest eleven. */
export const TALK_HISTORY_TURNS = 12;

/** Legacy settings key retained for SettingsPage backwards compatibility. */
export const DRAFT_SETTING_KEY = "expressions_draft";

/** Settings key for the user-visible, user-editable long-term learning memo. */
export const LEARNING_MEMO_SETTING_KEY = "learning_memo";

/** One entry as the list shows it. Originals and notes are always readable;
 *  hiding an answer during recall is a UI state in the practice panel. */
export interface ExpressionSummary {
  targetVersion?: number;
  id: number;
  status: ExpressionStatus;
  /** Always false in v4: reading the library never hides originals or triggers
   *  cool-down penalties. Kept on the type for downstream consumers. */
  masked: boolean;
  text: string;
  focus: string | null;
  intent: string | null;
  intentBy: IntentBy | null;
  aiIntent: string | null;
  sourceType: SourceType | "find" | null;
  sourceTitle: string | null;
  occurredAt: number | null;
  createdAt: number;
  updatedAt: number;
  /** Spacing level (0..4). Four independent productions (0d, +1d, +3d, +7d) graduate the entry. */
  level: number;
  /** Next due timestamp (ms), or null if not active / already graduated. */
  dueAt: number | null;
  /** True when active, not graduated, and due now. */
  due: boolean;
  /** Manual postpone timestamp set by the learner. */
  snoozedUntil: number | null;
  /** True once independently produced at least once (practice or spontaneous talk). */
  produced: boolean;
  /** Reached top spacing level (4 independent productions). */
  graduated: boolean;
  /** Always false in v4 (active queue cap removed). */
  queued: boolean;
}

export interface Rewrite {
  from: string;
  to: string;
  why: string;
}

/** What an `attempt` row keeps besides the sentence itself. */
export interface AttemptFeedback {
  prompt: string;
  status: "pending" | "done" | "failed";
  used?: boolean;
  conveyed?: boolean;
  /** Honest comparison between what the learner wrote and the target expression. */
  comparison?: string | null;
  rewrites?: Rewrite[];
  activeSince?: number | null;
  judgedAt?: number;
  judgments?: { at: number; outcome: Outcome }[];
  shownAt?: number[];
  overturned?: boolean;
  modelOutcome?: Outcome;
}

export interface EncounterView {
  previousFocus?: string | null;
  id: number;
  kind: EncounterKind;
  createdAt: number;
  occurredAt: number | null;
  cue: Cue | null;
  outcome: Outcome | null;
  text: string | null;
  textBefore: string | null;
  myAttempt: string | null;
  sourceType: SourceType | "find" | null;
  sourceTitle: string | null;
  sourceLocator: string | null;
  feedback: AttemptFeedback | null;
}

export interface PassageNoteContent {
  body: string;
  examples: [string, string] | null;
}

export interface PassageRange {
  start: number;
  end: number;
}

export interface PassageNote extends PassageRange, PassageNoteContent {}

export interface PassageNoteChange extends PassageRange {
  before: PassageNoteContent | null;
  after: PassageNoteContent | null;
}

export interface LearningState {
  estimated?: boolean;
  at: number;
  status: ExpressionStatus;
  activeSince: number | null;
  version: number;
  focus: string | null;
}

export interface ExpressionDetail extends ExpressionSummary {
  focusRange?: PassageRange | null;
  legacyHistory?: boolean;
  note: string | null;
  passageNotes: PassageNote[];
  gloss: string | null;
  annotated: boolean;
  activeSince: number | null;
  timeline: EncounterView[];
}

export interface ExpressionListResponse {
  expressions: ExpressionSummary[];
}

export interface EncounterSource {
  textBefore?: string;
  sourceType?: SourceType;
  sourceTitle?: string;
  sourceLocator?: string;
  occurredAt?: number;
}

export interface CaptureRequest extends EncounterSource {
  focusRange?: PassageRange;
  text: string;
  focus?: string;
  /** Optional cue and initial status (e.g. one-click save to active from talk review). */
  intent?: string;
  intentBy?: IntentBy;
  status?: ExpressionStatus;
  force?: boolean;
  found?: { need: string; attempt?: string };
}

export interface EncounterRequest extends EncounterSource {
  text: string;
}

export interface ExpressionPatch {
  expectedUpdatedAt?: number;
  focusRange?: PassageRange | null;
  note?: string | null;
  focus?: string | null;
  intent?: string | null;
  intentBy?: IntentBy;
  status?: ExpressionStatus;
  snoozedUntil?: number | null;
  occurredAt?: number;
}

export interface BatchStatusRequest {
  ids: number[];
  status: ExpressionStatus;
}

export interface BatchStatusResponse {
  updated: number;
  ids: number[];
}

export interface DuplicateResponse {
  error: string;
  code: "DUPLICATE";
  existing: Pick<ExpressionSummary, "id" | "masked" | "text" | "intent" | "createdAt">[];
}

// --- 练习与微输出 ---

export interface TryItem {
  targetVersion?: number;
  id: number;
  /** Best available non-English recall prompt (scene, intent, or aiIntent). Empty when unannotated. */
  prompt: string;
  cue: "none" | "need";
  /** 2–3 sentence Chinese everyday scenario generated for recall, when available. */
  scene?: string | null;
  intent: string;
  aiIntent: string | null;
  /** Full target details so the client can fold/unfold locally without server penalty. */
  text: string;
  focus: string | null;
  gloss: string | null;
  level: number;
  dueAt: number | null;
  hasScene: boolean;
}

export interface TryResponse {
  items: TryItem[];
  /** Total active, non-graduated entries currently due (excluding any `exclude` ids). */
  totalDue?: number;
}

export interface SceneResponse {
  scene: string;
  before: string | null;
}

export interface AttemptRequest {
  targetVersion?: number;
  text: string;
  cue: "none" | "need" | "scene" | "revealed";
  prompt: string;
}

/** 用上了 / 绕开但说通了 / 没说通 */
export type Verdict = "used" | "conveyed" | "missed";

export interface AttemptResponse {
  encounterId: number;
  status: "done" | "failed";
  verdict: Verdict | null;
  outcome: Outcome | null;
  overturned: boolean;
  /** Honest comparison between the learner's phrasing and the target expression. */
  comparison: string | null;
  rewrites: Rewrite[];
  /** Always shown after submitting an attempt so the learner can compare directly. */
  answer: { text: string; focus: string | null; gloss: string | null };
  intent: string | null;
  /** Whether this attempt advanced the spacing level (false for revealed warm-ups or misses). */
  counted: boolean;
  nextDueAt: number | null;
}

export interface OverturnRequest {
  outcome: Outcome;
}

/** Micro-output: weave 1–3 due expressions into a short cohesive paragraph. */
export interface PracticeRequest {
  expressionIds: number[];
  text: string;
  /** Which target ids were revealed before writing (counted as warm-up, not blind recall). */
  revealedIds?: number[];
  prompt?: string;
}

export interface PracticeItemResult {
  expressionId: number;
  target: string;
  text: string;
  focus: string | null;
  used: boolean;
  natural: boolean;
  comparison: string;
  encounterId: number;
  outcome: Outcome;
  counted: boolean;
  nextDueAt: number | null;
}

export interface PracticeResponse {
  overallFeedback: string;
  rewrites: Rewrite[];
  items: PracticeItemResult[];
}

// --- 对谈 ---

export interface TalkRequest {
  messageId?: string;
  said: string;
  thread?: number;
  /** Optional 0..3 expression ids to carry as focus targets when opening a new thread. */
  focusIds?: number[];
}

export interface TalkFocusRequest {
  focusIds: number[];
}

export interface Suggestion {
  text: string;
  why: string;
  focus?: string;
}

/** An expression from the library that the learner spontaneously produced in this turn. */
export interface TalkUsedExpression {
  id: number;
  text: string;
  focus: string | null;
  /** True when the usage was spontaneous (not echoed from the partner's immediately preceding reply). */
  counted: boolean;
  /** True when this turn actually advanced the expression's spacing level (due & not yet graduated). */
  promoted?: boolean;
  /** True when this turn graduated the expression to mastered (level 4). */
  graduated?: boolean;
}

/** Active focus target displayed in the conversation header. */
export interface TalkFocusExpression {
  id: number;
  text: string;
  focus: string | null;
  intent: string | null;
  aiIntent: string | null;
  gloss: string | null;
  level: number;
  usedInThread: boolean;
}

/** One turn of 对谈: lightweight streaming reply, optional on-demand coaching,
 *  and automatic detection of spontaneously used expressions. */
export interface TalkTurn {
  id: number;
  thread: number;
  createdAt: number;
  said: string;
  reply: string;
  /** True once the user requested on-demand breakdown for this turn (or legacy coached turn). */
  coached: boolean;
  fix: Suggestion | null;
  rewrites: Rewrite[];
  fresh: Suggestion[];
  usedExpressions: TalkUsedExpression[];
  coachingFailure?: TalkFailure["reason"];
}

export interface TalkReviewGap {
  originalSaid: string;
  intent: string;
  naturalEnglish: string;
  focus?: string;
  why: string;
}

export interface TalkReviewTakeaway {
  text: string;
  focus?: string;
  intent: string;
  why: string;
}

export interface TalkReview {
  summary: string;
  gaps: TalkReviewGap[];
  takeaways: TalkReviewTakeaway[];
  usedIds: number[];
  suggestedMemo: string | null;
  reviewedAt: number;
}

export interface TalkThread {
  thread: number;
  title: string;
  turns: number;
  updatedAt: number;
  focusCount: number;
  reviewedAt: number | null;
}

export interface TalkListResponse {
  threads: TalkThread[];
}

export interface TalkThreadResponse {
  thread: number;
  turns: TalkTurn[];
  focus: TalkFocusExpression[];
  review: TalkReview | null;
}

export interface TalkFailure {
  error: string;
  code: "TALK_FAILED" | "COACH_FAILED" | "REVIEW_FAILED";
  reason: "not configured" | "timeout" | "busy" | "failed";
}

// --- 帮我挑 ---

export interface PickRequest {
  text: string;
}

export interface PickResponse {
  picks: { text: string; before: string | null; why: string }[];
}

// --- 首页的数 ---

export interface StatsResponse {
  active: number;
  due: number;
  produced: number;
  graduated: number;
  usedInTalk: number;
}
