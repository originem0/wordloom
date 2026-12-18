import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import { BookMarked, Check, ChevronDown, ChevronUp, Eye, EyeOff, Loader2, Sparkles, Target, X } from "lucide-react";
import { toast } from "sonner";
import { ModuleErrorBoundary } from "@/client/components/layout/ErrorBoundary";
import { Button } from "@/client/components/ui/button";
import { useIsAdmin } from "@/client/hooks/useAuth";
import {
  useCapture, useDropThread, useExpressions, useReviewThread, useTalk, useTalkThread, useTalkThreads, useUpdateThreadFocus,
} from "@/client/hooks/useExpressions";
import { useSettings, useUpdateSetting } from "@/client/hooks/useSettings";
import { ApiError } from "@/client/lib/api";
import {
  EXPRESSION_LIMITS, LEARNING_MEMO_SETTING_KEY, TALK_FOCUS_LIMIT,
  type ExpressionSummary, type TalkFailure, type TalkFocusExpression, type TalkReview, type TalkReviewGap, type TalkReviewTakeaway, type TalkTurn,
} from "@/shared/expressions";
import { Marked } from "./ExpressionDetail";
import { Offer, TurnView } from "./TalkTurn";
import { AREA_CLASS, noAuthNote, day, openThread, useOpenThread } from "./shared";
import { errorMessage, useI18n } from "@/client/lib/i18n";

const MUTED = "text-xs text-muted-foreground";

// Why a message got no answer, in the server's own four words for it.
const WHY: Record<TalkFailure["reason"], readonly [string, string]> = {
  "not configured": ["还没有配模型。", "No model is configured yet."],
  timeout: ["对方 45 秒内没有答完。", "The reply did not finish within 45 seconds."],
  busy: ["模型那边正忙，过一会儿再发。", "The model service is busy. Send again later."],
  failed: ["没有答成。", "The reply could not be completed."],
};

// `unsure`: no answer of the server's own came back, so the turn may have been written all the same.
type Failure = { why: readonly [string, string]; error?: Error; setup?: boolean; unsure?: boolean };

function failureOf(e: Error): Failure {
  if (!(e instanceof ApiError) || e.status === 0 || (e.status >= 500 && e.code !== "TALK_FAILED")) return { why: ["没有收到回答：网络断了，或者服务器没应。", "No reply arrived. The network or server may be unavailable."], unsure: true };
  if (e.status === 404) return { why: ["这场对话已经在别处删掉了，再发一次会开一场新的。", "This conversation was deleted elsewhere. Sending again will start a new one."] };
  if (e.code !== "TALK_FAILED") return { why: ["没有发出去：", "Could not send: "], error: e };
  const reason = (e.body as Partial<TalkFailure> | undefined)?.reason ?? "failed";
  return { why: WHY[reason] ?? WHY.failed, setup: reason === "not configured" };
}

// A phone has no Shift+Enter worth the name: there Enter is a new line and the button sends.
const coarse = () => typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;

function toFocusExpression(e: ExpressionSummary, usedInThread = false): TalkFocusExpression {
  return {
    id: e.id,
    text: e.text,
    focus: e.focus,
    intent: e.intent,
    aiIntent: e.aiIntent,
    gloss: null,
    level: e.level,
    usedInThread,
  };
}

/** Collapsible learning memo drawer backed by `settings.learning_memo`. */
function LearningMemoPanel({ savedMemo, onClose }: { savedMemo: string; onClose: () => void }) {
  const { t } = useI18n();
  const updateSetting = useUpdateSetting();
  const [draft, setDraft] = useState(savedMemo);
  const [lastSaved, setLastSaved] = useState(savedMemo);

  // Follow updates from outside (e.g. review panel updating the memo) when not actively editing.
  if (savedMemo !== lastSaved && draft === lastSaved) {
    setDraft(savedMemo);
    setLastSaved(savedMemo);
  }

  const dirty = draft.trim() !== savedMemo.trim();

  const save = () => {
    const value = draft.trim();
    updateSetting.mutate(
      { key: LEARNING_MEMO_SETTING_KEY, value },
      {
        onSuccess: () => {
          setLastSaved(value);
          setDraft(value);
          toast.success(t("学习便签已保存", "Learning memo saved"));
        },
        onError: (e) => toast.error(t(`保存失败：${errorMessage(e)}`, `Could not save memo: ${errorMessage(e)}`)),
      },
    );
  };

  return (
    <section aria-label={t("学习便签", "Learning memo")} className="space-y-2 rounded-lg border bg-card p-3.5 text-sm shadow-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{t("学习便签", "Learning memo")}</span>
        <Button size="icon-xs" variant="ghost" aria-label={t("收起便签", "Close memo")} onClick={onClose}>
          <X className="size-3.5" />
        </Button>
      </div>
      <p className={MUTED}>
        {t("记录你近期想重点打磨的表达习惯、常卡壳的句型或偏好话题。对谈和整场复盘都会参考它。", "Notes on phrasing habits, recurring gaps, or preferred topics. Referenced during conversation and review.")}
      </p>
      <textarea
        aria-label={t("学习便签内容", "Learning memo content")}
        className={AREA_CLASS}
        rows={4}
        maxLength={EXPRESSION_LIMITS.memo}
        placeholder={t("例如：少用 very + 形容词；描述因果时多练用 stem from / boil down to…", "e.g. Avoid overusing 'very + adj'; practice framing trade-offs naturally…")}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
      />
      <div className="flex items-center justify-between gap-2">
        <span className={MUTED}>{draft.length} / {EXPRESSION_LIMITS.memo}</span>
        <Button size="sm" disabled={!dirty || updateSetting.isPending} onClick={save}>
          {updateSetting.isPending && <Loader2 className="animate-spin" />}
          {t("保存便签", "Save memo")}
        </Button>
      </div>
    </section>
  );
}

/** Focus Deck bar at the top of a conversation: pick 0–3 active expressions to carry into the talk. */
function FocusDeckBar({
  focusItems,
  activeExpressions,
  busy,
  onChangeFocusIds,
}: {
  focusItems: TalkFocusExpression[];
  activeExpressions: ExpressionSummary[];
  busy: boolean;
  onChangeFocusIds: (ids: number[]) => void;
}) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const [picking, setPicking] = useState(false);
  const [hideEnglish, setHideEnglish] = useState(true);
  const [peekedIds, setPeekedIds] = useState<number[]>([]);

  const selectedIds = focusItems.map((f) => f.id);
  const dueActive = useMemo(() => activeExpressions.filter((e) => e.due && !e.graduated), [activeExpressions]);
  const sortedActive = useMemo(
    () => [...activeExpressions].sort((a, b) => Number(b.due) - Number(a.due) || a.level - b.level),
    [activeExpressions],
  );

  const loadDue = () => {
    const ids = dueActive.slice(0, TALK_FOCUS_LIMIT).map((e) => e.id);
    if (!ids.length) {
      toast.info(t("现在没有到期的在练表达", "No due practicing expressions right now"));
      return;
    }
    onChangeFocusIds(ids);
    setCollapsed(false);
  };

  const toggleId = (id: number) => {
    if (selectedIds.includes(id)) {
      onChangeFocusIds(selectedIds.filter((x) => x !== id));
    } else {
      if (selectedIds.length >= TALK_FOCUS_LIMIT) {
        toast.info(t(`每场对话最多带入 ${TALK_FOCUS_LIMIT} 条焦点表达`, `Up to ${TALK_FOCUS_LIMIT} focus expressions per conversation`));
        return;
      }
      onChangeFocusIds([...selectedIds, id]);
    }
  };

  const togglePeek = (id: number) =>
    setPeekedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  return (
    <section aria-label={t("本场焦点表达", "Focus expressions")} className="space-y-2 rounded-lg border bg-card/70 px-3 py-2.5 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Target className="size-3.5 text-muted-foreground" aria-hidden="true" />
          <span className="text-xs font-medium">
            {t(`本场焦点 (${focusItems.length}/${TALK_FOCUS_LIMIT})`, `Focus deck (${focusItems.length}/${TALK_FOCUS_LIMIT})`)}
          </span>
          {focusItems.length > 0 && (
            <button
              type="button"
              className="inline-flex items-center gap-0.5 text-xs text-muted-foreground hover:text-foreground"
              aria-expanded={!collapsed}
              onClick={() => setCollapsed((v) => !v)}
            >
              {collapsed ? <ChevronDown className="size-3.5" /> : <ChevronUp className="size-3.5" />}
              {collapsed ? t("展开", "Expand") : t("收起", "Collapse")}
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {dueActive.length > 0 && (
            <Button size="xs" variant="outline" disabled={busy} onClick={loadDue}>
              {t("带入到期表达", "Load due expressions")}
            </Button>
          )}
          {activeExpressions.length > 0 && (
            <Button size="xs" variant={picking ? "secondary" : "ghost"} disabled={busy} onClick={() => setPicking((v) => !v)}>
              {picking ? t("完成挑选", "Done") : t("挑选表达", "Choose")}
            </Button>
          )}
          {focusItems.length > 0 && !collapsed && (
            <Button size="xs" variant="ghost" onClick={() => setHideEnglish((v) => !v)}>
              {hideEnglish ? <Eye className="size-3" /> : <EyeOff className="size-3" />}
              {hideEnglish ? t("明牌", "Show English") : t("遮住英文", "Hide English")}
            </Button>
          )}
        </div>
      </div>

      {!collapsed && focusItems.length > 0 && (
        <ul className="grid gap-1.5 sm:grid-cols-3">
          {focusItems.map((item) => {
            const showEng = !hideEnglish || peekedIds.includes(item.id) || item.usedInThread;
            const cue = item.intent || item.aiIntent;
            return (
              <li
                key={item.id}
                className={`space-y-1 rounded-md border px-2.5 py-2 text-xs ${item.usedInThread ? "border-emerald-500/40 bg-emerald-500/5" : "bg-background/60"}`}
              >
                <div className="flex items-start justify-between gap-1.5">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    {cue && <p className="text-muted-foreground">{cue}</p>}
                    {showEng ? (
                      <p className="font-medium text-foreground">
                        <Marked text={item.text} mark={item.focus} />
                      </p>
                    ) : (
                      <button
                        type="button"
                        className="text-primary underline-offset-2 hover:underline"
                        onClick={() => togglePeek(item.id)}
                      >
                        {t("点看英文", "Peek English")}
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                    aria-label={t("移出本场焦点", "Remove from focus deck")}
                    disabled={busy}
                    onClick={() => toggleId(item.id)}
                  >
                    <X className="size-3" />
                  </button>
                </div>
                {item.usedInThread && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                    <Check className="size-3" aria-hidden="true" />
                    {t("已用出", "Used")}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {picking && (
        <div className="max-h-48 space-y-1 overflow-y-auto rounded-md border bg-background p-2">
          {sortedActive.map((e) => {
            const checked = selectedIds.includes(e.id);
            return (
              <label key={e.id} className="flex cursor-pointer items-start gap-2 rounded px-1.5 py-1 text-xs hover:bg-muted/50">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={checked}
                  disabled={busy || (!checked && selectedIds.length >= TALK_FOCUS_LIMIT)}
                  onChange={() => toggleId(e.id)}
                />
                <span className="min-w-0 flex-1">
                  <span className="font-medium text-foreground">
                    <Marked text={e.text} mark={e.focus} />
                  </span>
                  {(e.intent || e.aiIntent) && (
                    <span className="block text-muted-foreground">{e.intent || e.aiIntent}</span>
                  )}
                </span>
                {e.due && <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] text-amber-700 dark:text-amber-300">{t("待练", "Due")}</span>}
              </label>
            );
          })}
        </div>
      )}
    </section>
  );
}

/** One gap item from the end-of-thread review with one-click Save & Practice. */
function ReviewGapItem({ gap }: { gap: TalkReviewGap }) {
  const { t } = useI18n();
  const capture = useCapture();
  const [state, setState] = useState<"saved" | "duplicate" | null>(null);

  const saveAndPractice = () =>
    capture.mutate(
      {
        text: gap.naturalEnglish,
        focus: gap.focus,
        intent: gap.intent.slice(0, EXPRESSION_LIMITS.intent),
        intentBy: "find",
        status: "active",
        found: { need: gap.intent, attempt: gap.originalSaid },
      },
      {
        onSuccess: () => setState("saved"),
        onError: (e) => {
          if (e instanceof ApiError && e.code === "DUPLICATE") {
            toast.info(t("表达库里已经有这一条了", "Already in your expression library"));
            setState("duplicate");
          } else {
            toast.error(t(`没有存上：${errorMessage(e)}`, `Could not save: ${errorMessage(e)}`));
          }
        },
      },
    );

  return (
    <li className="space-y-1.5 rounded-md border bg-background/70 p-3">
      <div className="space-y-0.5 text-xs text-muted-foreground">
        <p>{t("你当时说：", "You said: ")}{gap.originalSaid}</p>
        <p>{t("想表达：", "Intent: ")}{gap.intent}</p>
      </div>
      <p className="whitespace-pre-line font-medium">
        <Marked text={gap.naturalEnglish} mark={gap.focus ?? null} />
      </p>
      {gap.why && <p className={MUTED}>{gap.why}</p>}
      <div>
        {state ? (
          <span className={MUTED}>{state === "saved" ? t("已收下并加入练习", "Saved & added to practice") : t("已收过", "Already saved")}</span>
        ) : (
          <Button size="xs" variant="secondary" disabled={capture.isPending} onClick={saveAndPractice}>
            {capture.isPending && <Loader2 className="animate-spin" />}
            {t("收下并加入练习", "Save & add to practice")}
          </Button>
        )}
      </div>
    </li>
  );
}

/** Structured end-of-thread review panel. */
function ReviewPanel({ review }: { review: TalkReview }) {
  const { t } = useI18n();
  const updateSetting = useUpdateSetting();
  const [memoDraft, setMemoDraft] = useState(review.suggestedMemo ?? "");
  const [memoApplied, setMemoApplied] = useState(false);

  const applyMemo = () => {
    updateSetting.mutate(
      { key: LEARNING_MEMO_SETTING_KEY, value: memoDraft.trim() },
      {
        onSuccess: () => {
          setMemoApplied(true);
          toast.success(t("已更新学习便签", "Learning memo updated"));
        },
        onError: (e) => toast.error(t(`更新失败：${errorMessage(e)}`, `Could not update memo: ${errorMessage(e)}`)),
      },
    );
  };

  return (
    <section aria-label={t("本场对话复盘", "Conversation review")} className="space-y-4 rounded-lg border bg-card p-4 text-sm shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{t("本场对话复盘", "Conversation review")}</h3>
        <span className={MUTED}>{day(review.reviewedAt)}</span>
      </div>

      {review.summary && (
        <div className="space-y-1">
          <h4 className="text-xs font-medium text-muted-foreground">{t("对话小结", "Summary")}</h4>
          <p className="whitespace-pre-line leading-relaxed">{review.summary}</p>
        </div>
      )}

      {review.gaps.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-muted-foreground">{t("卡壳与表达盲点", "Gaps & phrasing blind spots")}</h4>
          <ul className="space-y-2">
            {review.gaps.map((gap, i) => <ReviewGapItem key={i} gap={gap} />)}
          </ul>
        </div>
      )}

      {review.takeaways.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-muted-foreground">{t("值得带走的表达", "Takeaways worth keeping")}</h4>
          <ul className="space-y-2">
            {review.takeaways.map((item: TalkReviewTakeaway, i) => (
              <li key={i} className="space-y-1 rounded-md border bg-background/70 p-3">
                {item.intent && <p className={MUTED}>{item.intent}</p>}
                <Offer s={{ text: item.text, focus: item.focus, why: item.why }} intent={item.intent} found={{ need: item.intent || item.text }} />
              </li>
            ))}
          </ul>
        </div>
      )}

      {review.suggestedMemo && (
        <div className="space-y-2 rounded-md border bg-muted/30 p-3">
          <h4 className="text-xs font-medium text-muted-foreground">{t("建议更新的学习便签", "Suggested learning memo update")}</h4>
          <textarea
            aria-label={t("建议更新的学习便签", "Suggested learning memo update")}
            className={AREA_CLASS}
            rows={4}
            maxLength={EXPRESSION_LIMITS.memo}
            value={memoDraft}
            onChange={(e) => { setMemoDraft(e.target.value); setMemoApplied(false); }}
          />
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" disabled={updateSetting.isPending || !memoDraft.trim()} onClick={applyMemo}>
              {updateSetting.isPending && <Loader2 className="animate-spin" />}
              {memoApplied ? t("已更新学习便签", "Learning memo updated") : t("更新学习便签", "Update learning memo")}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

/**
 * One conversation: Focus Deck, turns list, end-of-thread review, and composer.
 */
function Conversation({
  thread,
  activeExpressions,
  onGone,
}: {
  thread: number | null;
  activeExpressions: ExpressionSummary[];
  onGone: () => void;
}) {
  const { t } = useI18n();
  // A new conversation gets its id with its first answer.
  const [id, setId] = useState(thread);
  const [turns, setTurns] = useState<TalkTurn[] | null>(thread == null ? [] : null);
  // Pre-thread focus selection (used before first turn is sent) and hydrated thread focus list.
  const [draftFocusIds, setDraftFocusIds] = useState<number[]>([]);
  const [threadFocus, setThreadFocus] = useState<TalkFocusExpression[]>([]);
  const [review, setReview] = useState<TalkReview | null>(null);
  const [box, setBox] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [failure, setFailure] = useState<Failure | null>(null);
  const [touch] = useState(coarse);
  const reading = useTalkThread();
  const talk = useTalk((text) => setDraft((previous) => previous + text));
  const updateFocus = useUpdateThreadFocus();
  const reviewThread = useReviewThread();
  const list = useRef<HTMLOListElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [answered, setAnswered] = useState(0);

  const read = () => {
    if (thread == null) return;
    reading.mutate(thread, {
      onSuccess: (r) => {
        setTurns(r.turns ?? []);
        setThreadFocus(r.focus ?? []);
        setReview(r.review ?? null);
      },
      onError: (e) => {
        if (!(e instanceof ApiError && e.status === 404)) return;
        toast.info(t("这场对话已经删掉了", "This conversation has been deleted"));
        onGone();
        openThread(null);
      },
    });
  };
  // Read once, when the conversation is opened.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(read, []);

  const loaded = turns !== null;
  useEffect(() => {
    if (loaded) end.current?.scrollIntoView?.({ block: "end" });
  }, [loaded]);
  useEffect(() => {
    if (sent !== null) end.current?.scrollIntoView?.({ block: "end" });
  }, [sent]);
  useEffect(() => {
    if (answered) list.current?.lastElementChild?.scrollIntoView?.({ block: "start" });
  }, [answered]);

  const activeById = useMemo(() => new Map(activeExpressions.map((e) => [e.id, e])), [activeExpressions]);
  const focusItems = id == null
    ? draftFocusIds.map((fid) => activeById.get(fid)).filter((e): e is ExpressionSummary => !!e).map((e) => toFocusExpression(e))
    : threadFocus;

  const handleChangeFocusIds = (nextIds: number[]) => {
    if (id == null) {
      setDraftFocusIds(nextIds);
      return;
    }
    updateFocus.mutate(
      { thread: id, focusIds: nextIds },
      {
        onSuccess: ({ focus }) => setThreadFocus(focus),
        onError: (e) => toast.error(t(`更新焦点失败：${errorMessage(e)}`, `Could not update focus expressions: ${errorMessage(e)}`)),
      },
    );
  };

  const delivery = useRef<{ said: string; thread?: number; focusIds?: number[]; messageId: string } | null>(null);
  const send = () => {
    const said = box.trim();
    if (!said || talk.isPending || !loaded) return;
    setSent(said);
    setDraft("");
    setBox("");
    setFailure(null);
    const currentThread = id ?? undefined;
    const focusIds = currentThread == null && draftFocusIds.length > 0 ? draftFocusIds : undefined;
    if (!delivery.current || delivery.current.said !== said || delivery.current.thread !== currentThread) {
      delivery.current = { said, thread: currentThread, ...(focusIds && { focusIds }), messageId: crypto.randomUUID() };
    }
    talk.mutate(delivery.current, {
      onSuccess: (turn) => {
        delivery.current = null;
        setTurns((earlier) => [...(earlier ?? []), turn]);
        setSent(null);
        setDraft("");
        setAnswered((n) => n + 1);
        const usedIds = new Set((turn.usedExpressions ?? []).map((u) => u.id));
        if (id != null) {
          if (usedIds.size > 0) {
            setThreadFocus((prev) => prev.map((f) => (usedIds.has(f.id) ? { ...f, usedInThread: true } : f)));
          }
          return;
        }
        setId(turn.thread);
        if (draftFocusIds.length > 0) {
          setThreadFocus(
            draftFocusIds
              .map((fid) => activeById.get(fid))
              .filter((e): e is ExpressionSummary => !!e)
              .map((e) => toFocusExpression(e, usedIds.has(e.id))),
          );
        }
        useOpenThread.setState({ thread: turn.thread });
      },
      onError: (e) => {
        setSent(null);
        setDraft("");
        setBox(said);
        setFailure(failureOf(e));
        if (!(e instanceof ApiError && e.status === 404)) return;
        setId(null);
        setTurns([]);
        setThreadFocus([]);
        setReview(null);
        useOpenThread.setState({ thread: null });
        onGone();
      },
    });
  };

  const runReview = () => {
    if (id == null || reviewThread.isPending) return;
    reviewThread.mutate(id, {
      onSuccess: ({ review: next }) => setReview(next),
      onError: (e) => toast.error(t(`复盘没生成出来：${errorMessage(e)}`, `Could not generate review: ${errorMessage(e)}`)),
    });
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || e.shiftKey || touch || e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    send();
  };

  return (
    <>
      {(activeExpressions.length > 0 || focusItems.length > 0) && (
        <FocusDeckBar
          focusItems={focusItems}
          activeExpressions={activeExpressions}
          busy={updateFocus.isPending}
          onChangeFocusIds={handleChangeFocusIds}
        />
      )}
      <ol ref={list} className="flex-1 space-y-8">
        {!loaded && !reading.error && <li><Loader2 className="mx-auto my-8 size-5 animate-spin text-muted-foreground" /></li>}
        {!loaded && reading.error && (
          <li className="flex items-center gap-2 text-sm text-destructive">
            {t("读取失败：", "Could not load: ")}{errorMessage(reading.error)}
            <Button size="sm" variant="outline" onClick={read}>{t("重试", "Retry")}</Button>
          </li>
        )}
        {loaded && turns.length === 0 && sent === null && (
          <li className="space-y-4 py-8 text-center text-sm text-muted-foreground">
            <p>{t("想到什么说什么：英文、中文、混着说都行，对方只用自然英文接话。想精研某一句时点「拆解这句」，聊完后点「复盘这场对话」汇总盲点并沉淀到表达库。", "Say whatever is on your mind in English, Chinese, or both. Your partner replies naturally in English. Click Break down on any turn for phrasing notes, and Review this conversation when you finish.")}</p>
            <Button variant="outline" className="min-h-11" onClick={() => {
              setBox(t("我今天临时改变了计划，想聊聊这件事。", "I changed my plans at the last minute today. Can we talk about that?"));
              requestAnimationFrame(() => input.current?.focus());
            }}>{t("填入一个开场例子", "Start with an example")}</Button>
          </li>
        )}
        {turns?.map((turn) => (
          <TurnView
            key={turn.id}
            turn={turn}
            onTurnUpdated={(updated) => setTurns((prev) => prev?.map((item) => (item.id === updated.id ? updated : item)) ?? null)}
          />
        ))}
        {sent !== null && (
          <li className="space-y-3">
            <p className="ml-auto w-fit max-w-[85%] break-words whitespace-pre-line rounded-lg bg-muted px-3 py-2">{sent}</p>
            {draft && <p className="break-words whitespace-pre-line leading-relaxed">{draft}</p>}
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              {draft ? t("对方正在输入…", "Replying…") : t("对方在写…", "Your partner is writing…")}
            </p>
          </li>
        )}
      </ol>

      {loaded && turns.length > 0 && id != null && (
        <div className="space-y-3">
          <div className="flex justify-center">
            <Button variant="outline" size="sm" disabled={reviewThread.isPending || talk.isPending} onClick={runReview}>
              {reviewThread.isPending ? <Loader2 className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
              {review ? t("重新复盘", "Re-run review") : t("复盘这场对话", "Review this conversation")}
            </Button>
          </div>
          {review && <ReviewPanel key={review.reviewedAt} review={review} />}
        </div>
      )}

      {/* Above the bottom navigation on a phone. Opaque: the turns scroll by under it. */}
      <div className="sticky bottom-[calc(4rem+env(safe-area-inset-bottom))] space-y-2 bg-background pb-4 pt-2 md:bottom-0">
        {failure && (
          <p role="alert" className="text-sm text-destructive">
            {t(...failure.why)}{failure.error && errorMessage(failure.error)}
            {failure.setup && <Link className="underline" to="/providers">{t("去配一个", "Configure a model")}</Link>}
            {failure.unsure ? t(" 这句话还在下面的框里；它也可能已经记下了，离开这一页再回来就能看到。", " Your message is back in the box. It may already be saved; reopen this page to check.") : t(" 这句话没有记下，还在下面的框里。", " Your message was not saved and is back in the box.")}
          </p>
        )}
        <div className="flex items-end gap-2">
          <textarea
            ref={input}
            aria-label={t("说点什么", "Say something")}
            className={`${AREA_CLASS} field-sizing-content max-h-60 min-h-[4.5rem] resize-none`}
            placeholder={touch ? t("英文、中文、混着说都行。", "English, Chinese, or both.") : t("英文、中文、混着说都行。Enter 发送，Shift+Enter 换行。", "English, Chinese, or both. Enter to send; Shift+Enter for a new line.")}
            maxLength={EXPRESSION_LIMITS.said}
            value={box}
            readOnly={talk.isPending}
            onChange={(e) => setBox(e.target.value)}
            onKeyDown={onKey}
          />
          <Button disabled={!box.trim() || talk.isPending || !loaded} onClick={send}>{t("发送", "Send")}</Button>
        </div>
        <p className={MUTED}>{t("对话消息、本场选中的焦点表达和你的学习便签会发给你配置的模型。对话存在服务器上，可以随时整场删掉。", "Your messages, chosen focus expressions, and learning memo are sent to your configured model. Conversations are stored on the server and can be deleted anytime.")}</p>
      </div>
      <div ref={end} />
    </>
  );
}

/** Forgetting a conversation takes two clicks: there is no getting it back. */
function Drop({ thread }: { thread: number }) {
  const { t } = useI18n();
  const drop = useDropThread();
  const [asking, setAsking] = useState(false);
  if (!asking) return <Button size="sm" variant="ghost" onClick={() => setAsking(true)}>{t("删除", "Delete")}</Button>;
  const forget = () => drop.mutate(thread, { onSuccess: () => openThread(null), onError: (e) => toast.error(t(`没有删掉：${errorMessage(e)}`, `Could not delete: ${errorMessage(e)}`)) });
  return (
    <span className={`flex flex-wrap items-center gap-1.5 ${MUTED}`}>
      {t("删掉这场对话？收下的表达和练习记录都留着。", "Delete this conversation? Saved expressions and practice records stay.")}
      <Button size="sm" variant="destructive" disabled={drop.isPending} onClick={forget}>{t("删掉", "Delete conversation")}</Button>
      <Button size="sm" variant="ghost" onClick={() => setAsking(false)}>{t("取消", "Cancel")}</Button>
    </span>
  );
}

function TalkInner() {
  const { t } = useI18n();
  const isAdmin = useIsAdmin();
  const list = useTalkThreads(isAdmin);
  const expressionsQuery = useExpressions(isAdmin);
  const settingsQuery = useSettings({ enabled: isAdmin });
  const [memoOpen, setMemoOpen] = useState(false);
  const { thread, visit } = useOpenThread();
  const threads = list.data?.threads;
  const current = thread !== undefined ? thread : threads ? (threads[0]?.thread ?? null) : list.isError ? null : undefined;
  useEffect(() => {
    if (thread === undefined && current !== undefined) useOpenThread.setState({ thread: current });
  }, [thread, current]);
  const refused = list.error instanceof ApiError && list.error.code === "AUTH_NOT_CONFIGURED";
  const activeExpressions = useMemo(
    () => (expressionsQuery.data?.expressions ?? []).filter((e) => e.status === "active" && !e.graduated),
    [expressionsQuery.data],
  );
  const savedMemo = settingsQuery.data?.[LEARNING_MEMO_SETTING_KEY] ?? "";

  return (
    <div className="mx-auto flex min-h-[calc(100dvh_-_4rem_-_env(safe-area-inset-bottom))] max-w-3xl flex-col gap-4 px-4 pt-4 md:min-h-dvh md:px-6 md:pt-6">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-2xl font-semibold">{t("对谈", "Conversation")}</h2>
        {threads && threads.length > 0 && (
          <select
            aria-label={t("对话", "Conversation")}
            className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-sm"
            value={current ?? ""}
            onChange={(e) => openThread(e.target.value ? Number(e.target.value) : null)}
          >
            <option value="">{t("新对话", "New conversation")}</option>
            {current != null && !threads.some((entry) => entry.thread === current) && <option value={current}>{t("这场对话", "This conversation")}</option>}
            {threads.map((entry) => (
              <option key={entry.thread} value={entry.thread}>{day(entry.updatedAt)} · {entry.title}{t(`（${entry.turns}）`, ` (${entry.turns})`)}</option>
            ))}
          </select>
        )}
        {isAdmin && !refused && (
          <Button size="sm" variant={memoOpen ? "secondary" : "outline"} aria-expanded={memoOpen} onClick={() => setMemoOpen((v) => !v)}>
            <BookMarked className="size-3.5" />
            {t("学习便签", "Learning memo")}
          </Button>
        )}
        {current != null && <Button size="sm" variant="outline" onClick={() => openThread(null)}>{t("新对话", "New conversation")}</Button>}
        {current != null && <Drop key={current} thread={current} />}
      </div>
      {isAdmin && !refused && memoOpen && (
        <LearningMemoPanel savedMemo={savedMemo} onClose={() => setMemoOpen(false)} />
      )}
      {refused && <p className="rounded-md border p-4 text-sm">{noAuthNote()}</p>}
      {list.error && !refused && <p className="text-sm text-destructive">{t("读取失败：", "Could not load: ")}{errorMessage(list.error)}</p>}
      {isAdmin && !refused && current !== undefined && (
        <Conversation key={visit} thread={current} activeExpressions={activeExpressions} onGone={() => void list.refetch()} />
      )}
    </div>
  );
}

export function TalkPage() {
  return (
    <ModuleErrorBoundary>
      <TalkInner />
    </ModuleErrorBoundary>
  );
}
