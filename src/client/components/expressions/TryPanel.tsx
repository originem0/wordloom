import { useEffect, useRef, useState } from "react";
import { Check, Eye, EyeOff, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/client/components/ui/button";
import { useAttempt, usePatchExpression, usePractice, useScene, useTry } from "@/client/hooks/useExpressions";
import { ApiError } from "@/client/lib/api";
import { EXPRESSION_LIMITS, type AttemptResponse, type PracticeResponse, type TryItem } from "@/shared/expressions";
import { Answer, AttemptResult } from "./AttemptResult";
import { Marked } from "./ExpressionDetail";
import { AREA_CLASS, shortDay } from "./shared";
import { errorMessage, useI18n } from "@/client/lib/i18n";

const HOUR = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * Single recall card. Target English is folded locally by default with zero
 * server penalty: peeking unfolds it inline and marks the submission as a
 * warm-up (`cue: "revealed"`). Viewing the original scene (`useScene`) is a
 * gentle hint with no penalty.
 */
function TryCard({ item, onGone }: { item: TryItem; onGone: () => void }) {
  const { t } = useI18n();
  const attempt = useAttempt();
  const patch = usePatchExpression();
  const [text, setText] = useState("");
  const [peeked, setPeeked] = useState(false);
  const [result, setResult] = useState<AttemptResponse | null>(null);
  const [said, setSaid] = useState("");
  const [wantScene, setWantScene] = useState(false);
  const scene = useScene(item.id, wantScene);
  const original = wantScene ? scene.data : undefined;

  const cueText = item.prompt || item.intent || item.aiIntent || "";
  const extraIntent = item.intent && item.intent !== cueText ? item.intent : item.aiIntent && item.aiIntent !== cueText ? item.aiIntent : null;
  const [showExtraCue, setShowExtraCue] = useState(false);

  const open = !result;
  const busy = attempt.isPending || patch.isPending;

  const submit = () =>
    attempt.mutate(
      {
        id: item.id,
        targetVersion: item.targetVersion,
        text: text.trim(),
        cue: peeked ? "revealed" : "need",
        prompt: cueText || item.text,
      },
      {
        onSuccess: (next, sent) => {
          setResult(next);
          setSaid(sent.text);
        },
        onError: (e) => {
          const left = e instanceof ApiError && e.code === "NOT_ACTIVE";
          toast.error(left ? t("这一条已经不在练习里了", "This expression is no longer in practice") : t(`没有交上：${errorMessage(e)}`, `Could not submit: ${errorMessage(e)}`));
          if (left || (e instanceof ApiError && e.status === 400)) onGone();
        },
      },
    );

  const snooze = () =>
    patch.mutate(
      { id: item.id, snoozedUntil: Date.now() + DAY_MS },
      {
        onSuccess: () => {
          toast.success(t("已推迟到明天再练", "Snoozed until tomorrow"));
          onGone();
        },
        onError: (e) => toast.error(t(`推迟失败：${errorMessage(e)}`, `Could not snooze: ${errorMessage(e)}`)),
      },
    );

  return (
    <li className="space-y-2.5 rounded-lg border bg-card p-4 text-sm shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="rounded-full border bg-muted/60 px-2 py-0.5 text-xs font-medium text-muted-foreground">
          {t(`第 ${item.level}/4 阶`, `Level ${item.level}/4`)}
        </span>
        {open && (
          <Button size="xs" variant="ghost" disabled={busy} onClick={snooze}>
            {t("明天再练", "Snooze")}
          </Button>
        )}
      </div>
      <p className="whitespace-pre-line">{cueText}</p>
      {showExtraCue && extraIntent && (
        <p className="whitespace-pre-line text-muted-foreground">{t("提示：", "Cue: ")}{extraIntent}</p>
      )}
      {wantScene && (
        original ? (
          <div className="space-y-1 rounded-md bg-muted/50 p-3">
            {original.before && <p className="whitespace-pre-line text-xs text-muted-foreground">{original.before}</p>}
            <p className="whitespace-pre-line">{original.scene}</p>
          </div>
        ) : scene.isFetched ? (
          <p className="text-muted-foreground">{t("这一条没有原句语境", "No original context is available for this expression")}</p>
        ) : (
          <Loader2 className="size-4 animate-spin text-muted-foreground" />
        )
      )}
      {open && peeked && (
        <div className="space-y-1.5">
          <Answer text={item.text} focus={item.focus} gloss={item.gloss} />
          <p className="text-xs text-muted-foreground">
            {t("已展开原句，本次提交记为跟写热身（不扣分、不推进间隔）", "Expression revealed — this submission counts as warm-up practice (no penalty, does not advance spacing).")}
          </p>
        </div>
      )}
      {!open && <p className="whitespace-pre-line text-muted-foreground">{t("你写的：", "You wrote: ")}{said}</p>}
      {result && <AttemptResult result={result} expressionId={item.id} onChange={setResult} />}
      {open && (
        <>
          <textarea
            aria-label={t("你的句子", "Your sentence")}
            className={AREA_CLASS}
            rows={2}
            placeholder={t("用一句英文说出来", "Express it in one English sentence")}
            maxLength={EXPRESSION_LIMITS.attempt}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" disabled={!text.trim() || busy} onClick={submit}>
              {attempt.isPending && <Loader2 className="animate-spin" />}
              {t("提交", "Submit")}
            </Button>
            {extraIntent && !showExtraCue && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setShowExtraCue(true)}>
                {t("看提示句", "Show cue")}
              </Button>
            )}
            {item.hasScene && !wantScene && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setWantScene(true)}>
                {t("原句语境", "Original context")}
              </Button>
            )}
            {!peeked && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPeeked(true)}>
                <Eye className="size-3.5" />
                {t("偷看原句", "Peek at expression")}
              </Button>
            )}
          </div>
        </>
      )}
    </li>
  );
}

/**
 * Micro-output paragraph mode: weave 1–3 due expressions into a cohesive
 * 2–4 sentence paragraph. Supports blind recall vs open-book warm-up (global
 * or per item).
 */
function MicroOutputPanel({ targets, onRefresh }: { targets: TryItem[]; onRefresh: () => void }) {
  const { t } = useI18n();
  const practice = usePractice();
  const [text, setText] = useState("");
  const [said, setSaid] = useState("");
  // Which items are currently showing their English text.
  const [shownIds, setShownIds] = useState<number[]>([]);
  // Which items were ever revealed before submitting this paragraph (warm-up tracking).
  const [revealedIds, setRevealedIds] = useState<number[]>([]);
  const [result, setResult] = useState<PracticeResponse | null>(null);

  const allShown = targets.length > 0 && targets.every((item) => shownIds.includes(item.id));
  const targetIds = targets.map((item) => item.id);

  const toggleAll = () => {
    if (allShown) {
      setShownIds([]);
    } else {
      setShownIds(targetIds);
      setRevealedIds((prev) => [...new Set([...prev, ...targetIds])]);
    }
  };

  const toggleOne = (id: number) => {
    if (shownIds.includes(id)) {
      setShownIds((prev) => prev.filter((x) => x !== id));
    } else {
      setShownIds((prev) => [...prev, id]);
      setRevealedIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    }
  };

  const submit = () => {
    const trimmed = text.trim();
    if (!trimmed || practice.isPending) return;
    const revealed = revealedIds.filter((id) => targetIds.includes(id));
    practice.mutate(
      {
        expressionIds: targetIds,
        text: trimmed,
        ...(revealed.length > 0 && { revealedIds: revealed }),
      },
      {
        onSuccess: (res) => {
          setResult(res);
          setSaid(trimmed);
        },
        onError: (e) => toast.error(t(`提交失败：${errorMessage(e)}`, `Could not submit: ${errorMessage(e)}`)),
      },
    );
  };

  const writeAgain = () => {
    setResult(null);
    setSaid("");
    setText("");
    setShownIds([]);
    setRevealedIds([]);
  };

  return (
    <div className="space-y-3 rounded-lg border bg-card p-4 text-sm shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {t(`用 2–4 句连贯的英文，自然串起下面 ${targets.length} 条目标表达。`, `Write 2–4 natural English sentences weaving these ${targets.length} target expression${targets.length > 1 ? "s" : ""} together.`)}
        </p>
        {!result && (
          <Button size="xs" variant="outline" onClick={toggleAll}>
            {allShown ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
            {allShown ? t("盲牌（只看意图）", "Blind (cues only)") : t("明牌热身（看着表达写）", "Open-book warm-up")}
          </Button>
        )}
      </div>

      <ul className="grid gap-2 sm:grid-cols-3">
        {targets.map((item) => {
          const isShown = shownIds.includes(item.id) || !!result;
          const wasRevealed = revealedIds.includes(item.id);
          return (
            <li key={item.id} className="space-y-1.5 rounded-md border bg-muted/30 p-3">
              <div className="flex items-center justify-between gap-1 text-xs text-muted-foreground">
                <span>{t(`第 ${item.level}/4 阶`, `Lv ${item.level}/4`)}</span>
                <div className="flex items-center gap-1">
                  {wasRevealed && !result && (
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[11px]">{t("热身", "Warm-up")}</span>
                  )}
                  {!result && (
                    <button
                      type="button"
                      className="text-xs text-primary underline-offset-2 hover:underline"
                      onClick={() => toggleOne(item.id)}
                    >
                      {isShown ? t("收起", "Hide") : t("偷看", "Peek")}
                    </button>
                  )}
                </div>
              </div>
              <p className="text-xs leading-relaxed text-foreground">{item.intent || item.aiIntent || item.prompt}</p>
              {isShown && (
                <p className="rounded bg-background/80 px-2 py-1 text-xs">
                  <Marked text={item.text} mark={item.focus} />
                </p>
              )}
            </li>
          );
        })}
      </ul>

      {!result ? (
        <>
          <textarea
            aria-label={t("合写一段话", "Write a short paragraph")}
            className={AREA_CLASS}
            rows={4}
            placeholder={t("写 2–4 句自然的英文，把上面几条串进同一个小场景里…", "Write 2–4 natural English sentences weaving the targets into one short scene…")}
            maxLength={EXPRESSION_LIMITS.attempt}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={!text.trim() || practice.isPending} onClick={submit}>
              {practice.isPending && <Loader2 className="animate-spin" />}
              {t("提交合写", "Submit paragraph")}
            </Button>
            {revealedIds.length > 0 && (
              <span className="text-xs text-muted-foreground">
                {t(`已偷看 ${revealedIds.length} 条（仅这几条记为热身，其余仍计独立回想）`, `${revealedIds.length} peeked (marked as warm-up; others still count as blind recall)`)}
              </span>
            )}
          </div>
        </>
      ) : (
        <div className="space-y-3">
          <div className="rounded-md bg-muted/40 p-3">
            <p className="text-xs text-muted-foreground">{t("你写的：", "You wrote:")}</p>
            <p className="mt-1 whitespace-pre-line">{said}</p>
          </div>
          {result.overallFeedback && (
            <p className="whitespace-pre-line leading-relaxed">{result.overallFeedback}</p>
          )}
          {result.rewrites.length > 0 && (
            <div className="space-y-1.5 rounded-md border p-3">
              <p className="text-xs font-medium text-muted-foreground">{t("润色建议", "Suggested rewrites")}</p>
              {result.rewrites.map((r, i) => (
                <p key={i}>
                  <span className="text-muted-foreground line-through">{r.from}</span> → {r.to}
                  <span className="block text-xs text-muted-foreground">{r.why}</span>
                </p>
              ))}
            </div>
          )}
          <ul className="space-y-2">
            {result.items.map((item) => (
              <li key={item.expressionId} className="space-y-1 rounded-md border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-medium">
                    <Marked text={item.text} mark={item.focus} />
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 ${item.used ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "bg-muted text-muted-foreground"}`}>
                      {item.used && <Check className="size-3" />}
                      {item.used ? t("已用上", "Used") : t("未用上", "Not used")}
                    </span>
                    {item.used && (
                      <span className="rounded-full bg-muted px-2 py-0.5 text-muted-foreground">
                        {item.natural ? t("自然", "Natural") : t("可更自然", "Could be smoother")}
                      </span>
                    )}
                    <span className={`rounded-full px-2 py-0.5 ${item.counted ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "bg-muted text-muted-foreground"}`}>
                      {item.counted
                        ? t(`已推进${item.nextDueAt ? ` · 下次 ${shortDay(item.nextDueAt)}` : ""}`, `Advanced${item.nextDueAt ? ` · next ${shortDay(item.nextDueAt)}` : ""}`)
                        : t("未计入推进", "Not counted")}
                    </span>
                  </div>
                </div>
                {item.comparison && <p className="text-xs text-muted-foreground">{item.comparison}</p>}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={writeAgain}>{t("再写一段", "Write again")}</Button>
            <Button size="sm" variant="ghost" onClick={onRefresh}>{t("换一批到期表达", "Load next batch")}</Button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Practice panel: up to three due expressions, supporting both single recall
 * and 1–3 target micro-output paragraph practice.
 */
export function TryPanel({ onChooseSaved }: { onChooseSaved?: () => void } = {}) {
  const { t } = useI18n();
  const more = useTry();
  const [items, setItems] = useState<TryItem[] | null>(null);
  const [gone, setGone] = useState<number[]>([]);
  const [round, setRound] = useState(0);
  const [mode, setMode] = useState<"single" | "paragraph">("single");
  const panel = useRef<HTMLElement>(null);
  const drafting = () => [...(panel.current?.querySelectorAll("textarea") ?? [])].some((box) => box.value.trim());

  const load = () =>
    more.mutate([], {
      onSuccess: (r) => {
        if (drafting()) return;
        setItems(r.items);
        setGone([]);
        setRound((n) => n + 1);
      },
    });

  useEffect(() => {
    const look = () => document.visibilityState === "visible" && Date.now() - more.submittedAt >= HOUR && !drafting() && load();
    look();
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [more.submittedAt]);

  const another = (shown: TryItem[]) =>
    more.mutate(shown.map((i) => i.id), {
      onSuccess: ({ items: [next] }) => (next ? setItems([...shown, next]) : toast.info(t("没有到时间的了", "Nothing else is due yet."))),
      onError: (e) => toast.error(t(`没有取到：${errorMessage(e)}`, `Could not load an expression: ${errorMessage(e)}`)),
    });

  const visibleItems = items ? items.filter((i) => !gone.includes(i.id)) : [];

  return (
    <section ref={panel} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{t("练习提取", "Practice")}</h3>
        {visibleItems.length > 0 && (
          <div className="flex items-center gap-1 rounded-md border bg-muted/30 p-0.5" role="tablist" aria-label={t("练习模式", "Practice mode")}>
            <Button
              size="xs"
              role="tab"
              aria-selected={mode === "single"}
              variant={mode === "single" ? "default" : "ghost"}
              onClick={() => setMode("single")}
            >
              {t("单条提取", "Single recall")}
            </Button>
            <Button
              size="xs"
              role="tab"
              aria-selected={mode === "paragraph"}
              variant={mode === "paragraph" ? "default" : "ghost"}
              onClick={() => setMode("paragraph")}
            >
              {t("合写一段话", "Micro-output")}
            </Button>
          </div>
        )}
      </div>

      {!items ? (
        more.isError ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            {t("没有取到要练的条目。", "Could not load expressions to practise.")}
            <Button size="sm" variant="outline" onClick={load}>{t("再试一次", "Try again")}</Button>
          </p>
        ) : (
          <Loader2 className="size-4 animate-spin text-muted-foreground" />
        )
      ) : (
        <>
          {visibleItems.length > 0 ? (
            mode === "single" ? (
              <ul key={round} className="space-y-2">
                {visibleItems.map((item) => (
                  <TryCard key={item.id} item={item} onGone={() => setGone((ids) => [...ids, item.id])} />
                ))}
              </ul>
            ) : (
              <MicroOutputPanel key={`${round}:${visibleItems.slice(0, 3).map((i) => i.id).join(",")}`} targets={visibleItems.slice(0, 3)} onRefresh={load} />
            )
          ) : (
            <div className="space-y-3 rounded-lg border bg-muted/30 p-4">
              <p className="text-sm text-muted-foreground">{t("现在没有到时间的。把表达加入「在练」后，就会按复习间隔出现在这里。", "Nothing is due right now. Expressions you add to Practicing appear here on schedule.")}</p>
              {onChooseSaved && (
                <Button variant="outline" onClick={onChooseSaved}>{t("从见过选一条加入练习", "Choose an expression from Seen")}</Button>
              )}
            </div>
          )}
          <Button size="sm" variant="outline" disabled={more.isPending} onClick={() => (items.length ? another(items) : load())}>
            {more.isPending && <Loader2 className="animate-spin" />}
            {items.length ? t("再来一条", "Try another") : t("再看一次", "Check again")}
          </Button>
        </>
      )}
    </section>
  );
}
