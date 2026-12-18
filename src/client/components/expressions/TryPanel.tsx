import { useEffect, useRef, useState } from "react";
import { DropdownMenu } from "radix-ui";
import { ArrowRight, Check, Ellipsis, Eye, EyeOff, Loader2, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/client/components/ui/button";
import {
  useAnnotate,
  useAttempt,
  useOverturn,
  usePatchExpression,
  usePractice,
  useScene,
  useTry,
} from "@/client/hooks/useExpressions";
import { ApiError } from "@/client/lib/api";
import { EXPRESSION_LIMITS, type AttemptResponse, type PracticeResponse, type TryItem } from "@/shared/expressions";
import { Answer, AttemptResult } from "./AttemptResult";
import { Marked } from "./ExpressionDetail";
import { AREA_CLASS, shortDay } from "./shared";
import { errorMessage, useI18n } from "@/client/lib/i18n";

const HOUR = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * Focused single recall card.
 *
 * Prompt hierarchy:
 * 1. `scene` (2–3 sentence Chinese everyday scenario) as the primary prompt
 *    with `intent`/`aiIntent` underneath as a subtle intent anchor.
 * 2. If only `intent`/`aiIntent` exists, show it as the prompt with a light
 *    one-click button to generate a richer scenario.
 * 3. Never fall back to raw English `item.text` — if no non-English cue exists,
 *    show a clean "missing scenario" state with a primary generate button.
 */
function TryCard({
  item,
  position,
  total,
  hasNext,
  onNext,
  onGone,
  onCountedChange,
  onRefreshed,
}: {
  item: TryItem;
  position: number;
  total: number;
  hasNext: boolean;
  onNext: () => void;
  onGone: () => void;
  onCountedChange: (counted: boolean) => void;
  onRefreshed: () => void;
}) {
  const { t } = useI18n();
  const attempt = useAttempt();
  const patch = usePatchExpression();
  const annotate = useAnnotate(item.id, item.focus || item.text);
  const [text, setText] = useState("");
  const [peeked, setPeeked] = useState(false);
  const [result, setResult] = useState<AttemptResponse | null>(null);
  const [said, setSaid] = useState("");
  const [wantScene, setWantScene] = useState(false);
  const scene = useScene(item.id, wantScene);
  const original = wantScene ? scene.data : undefined;

  const scenario = item.scene?.trim() || "";
  const intentAnchor = item.intent?.trim() || item.aiIntent?.trim() || "";
  const primaryCue = scenario || intentAnchor || (item.prompt && item.prompt !== item.text ? item.prompt.trim() : "");
  const hasCue = primaryCue.length > 0;

  const open = !result;
  const busy = attempt.isPending || patch.isPending || annotate.isPending;

  const applyResult = (next: AttemptResponse) => {
    setResult(next);
    onCountedChange(next.counted);
  };

  const generateCue = () =>
    annotate.mutate(item.id, {
      silentSuccess: true,
      onSuccess: () => {
        toast.success(t("已生成练习场景", "Practice scenario generated"));
        onRefreshed();
      },
    });

  const submit = () =>
    attempt.mutate(
      {
        id: item.id,
        targetVersion: item.targetVersion,
        text: text.trim(),
        cue: peeked ? "revealed" : "need",
        prompt: primaryCue || item.text,
      },
      {
        onSuccess: (next, sent) => {
          applyResult(next);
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

  const removeFromPractice = () =>
    patch.mutate(
      { id: item.id, status: "seen" },
      {
        onSuccess: () => {
          toast.success(t("已移出练习", "Removed from practice"));
          onGone();
        },
        onError: (e) => toast.error(t(`移出失败：${errorMessage(e)}`, `Could not remove: ${errorMessage(e)}`)),
      },
    );

  const nextStepHint = item.level >= 3
    ? t("本次通过即自动毕业", "Next pass graduates")
    : t(`间隔 +${[1, 3, 7][item.level] ?? 7} 天`, `+${[1, 3, 7][item.level] ?? 7}d next`);

  return (
    <div className="space-y-3.5 rounded-xl border bg-card p-5 text-sm shadow-sm">
      {/* Header: progress + spacing tier + collapsed card menu */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium tabular-nums text-muted-foreground">
            {position} / {total}
          </span>
          <span className="rounded-full border bg-muted/60 px-2 py-0.5 text-xs font-medium text-muted-foreground">
            {t(`第 ${item.level}/4 阶`, `Level ${item.level}/4`)}
          </span>
          <span className="text-xs text-muted-foreground">{nextStepHint}</span>
        </div>
        {open && (
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={busy}
                aria-label={t("更多操作", "More actions")}
                className="text-muted-foreground"
              >
                <Ellipsis className="size-4" />
              </Button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                align="end"
                sideOffset={4}
                className="z-50 min-w-36 rounded-md border bg-popover p-1 text-sm text-popover-foreground shadow-md"
              >
                {!scenario && (
                  <DropdownMenu.Item
                    onSelect={generateCue}
                    className="flex cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 text-xs outline-none hover:bg-accent focus:bg-accent"
                  >
                    <Sparkles className="size-3.5" />
                    {t("生成练习场景", "Generate scenario")}
                  </DropdownMenu.Item>
                )}
                <DropdownMenu.Item
                  onSelect={snooze}
                  className="flex cursor-pointer items-center rounded-sm px-2.5 py-1.5 text-xs outline-none hover:bg-accent focus:bg-accent"
                >
                  {t("明天再练", "Snooze until tomorrow")}
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  onSelect={removeFromPractice}
                  className="flex cursor-pointer items-center rounded-sm px-2.5 py-1.5 text-xs text-muted-foreground outline-none hover:bg-accent focus:bg-accent"
                >
                  {t("移出练习", "Remove from practice")}
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        )}
      </div>

      {/* Prompt area: scenario-first, never leaking raw English */}
      {hasCue ? (
        <div className="space-y-2 rounded-lg bg-muted/35 px-4 py-3.5">
          {scenario ? (
            <>
              <p className="whitespace-pre-line text-[15px] leading-relaxed text-foreground">{scenario}</p>
              {intentAnchor && (
                <p className="text-xs text-muted-foreground">
                  {t("意图锚点：", "Intent: ")}{intentAnchor}
                </p>
              )}
            </>
          ) : (
            <div className="space-y-2">
              <p className="whitespace-pre-line text-[15px] leading-relaxed text-foreground">{primaryCue}</p>
              {open && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={generateCue}
                  className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50"
                >
                  {annotate.isPending ? <Loader2 className="size-3 animate-spin" /> : <Sparkles className="size-3" />}
                  {t("补充情境场景", "Generate richer scenario")}
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-2.5 rounded-lg border border-dashed bg-muted/25 px-4 py-4">
          <p className="text-sm text-muted-foreground">
            {t("这条表达还没有生成中文练习场景（为避免直接剧透英文，已先隐藏原句）。", "This expression has no practice scenario yet (the English original is hidden to avoid spoiling recall).")}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="default" disabled={busy} onClick={generateCue}>
              {annotate.isPending ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
              {t("生成练习场景", "Generate scenario")}
            </Button>
            {!peeked && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPeeked(true)}>
                <Eye className="size-3.5" />
                {t("先看原句热身", "Peek to warm up")}
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Optional hints */}
      {wantScene && (
        original ? (
          <div className="space-y-1 rounded-md border bg-muted/30 p-3 text-xs">
            <p className="font-medium text-muted-foreground">{t("原句语境", "Original context")}</p>
            {original.before && <p className="whitespace-pre-line text-muted-foreground">{original.before}</p>}
            <p className="whitespace-pre-line text-foreground">{original.scene}</p>
          </div>
        ) : scene.isFetched ? (
          <p className="text-xs text-muted-foreground">{t("这一条没有原句语境", "No original context is available for this expression")}</p>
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

      {/* Submitted answer & feedback */}
      {!open && (
        <div className="space-y-3">
          <div className="rounded-md bg-muted/40 px-3.5 py-2.5">
            <p className="text-xs text-muted-foreground">{t("你写的：", "You wrote:")}</p>
            <p className="mt-0.5 whitespace-pre-line text-foreground">{said}</p>
          </div>
          {result && <AttemptResult result={result} expressionId={item.id} onChange={applyResult} />}
          <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
            <Button size="sm" onClick={onNext}>
              {hasNext ? t("下一条", "Next expression") : t("加载下一批", "Load next batch")}
              <ArrowRight className="size-3.5" />
            </Button>
          </div>
        </div>
      )}

      {/* Input & primary actions */}
      {open && (hasCue || peeked) && (
        <div className="space-y-2.5">
          <textarea
            aria-label={t("你的句子", "Your sentence")}
            className={AREA_CLASS}
            rows={2}
            placeholder={t("用一句自然的英文说出来…", "Express it in one natural English sentence…")}
            maxLength={EXPRESSION_LIMITS.attempt}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button size="sm" disabled={!text.trim() || busy} onClick={submit}>
                {attempt.isPending && <Loader2 className="animate-spin" />}
                {t("提交", "Submit")}
              </Button>
              {hasNext && (
                <Button size="sm" variant="ghost" disabled={busy} onClick={onNext}>
                  {t("先跳下一条", "Skip for now")}
                </Button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {item.hasScene && !wantScene && (
                <Button size="xs" variant="ghost" className="text-muted-foreground" disabled={busy} onClick={() => setWantScene(true)}>
                  {t("原句语境", "Original context")}
                </Button>
              )}
              {!peeked && (
                <Button size="xs" variant="ghost" className="text-muted-foreground" disabled={busy} onClick={() => setPeeked(true)}>
                  <Eye className="size-3.5" />
                  {t("偷看原句", "Peek at expression")}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Micro-output paragraph mode: weave 1–3 due expressions into a cohesive
 * 2–4 sentence paragraph. Supports selecting a subset of targets, blind recall
 * vs open-book warm-up (global or per item), and overturning per-item verdicts.
 */
function MicroOutputPanel({
  targets,
  onRefresh,
  onAnnotated,
}: {
  targets: TryItem[];
  onRefresh: () => void;
  onAnnotated: () => void;
}) {
  const { t } = useI18n();
  const practice = usePractice();
  const overturn = useOverturn();
  const annotate = useAnnotate();
  const [text, setText] = useState("");
  const [said, setSaid] = useState("");
  const [selectedIds, setSelectedIds] = useState<number[]>(() => targets.map((item) => item.id));
  // Which items are currently showing their English text.
  const [shownIds, setShownIds] = useState<number[]>([]);
  // Which items were ever revealed before submitting this paragraph (warm-up tracking).
  const [revealedIds, setRevealedIds] = useState<number[]>([]);
  const [result, setResult] = useState<PracticeResponse | null>(null);
  const [overturningId, setOverturningId] = useState<number | null>(null);
  const [annotatingId, setAnnotatingId] = useState<number | null>(null);

  const activeTargets = targets.filter((item) => selectedIds.includes(item.id));
  const targetIds = activeTargets.map((item) => item.id);
  const allShown = activeTargets.length > 0 && activeTargets.every((item) => shownIds.includes(item.id));

  const toggleSelected = (id: number) => {
    setSelectedIds((prev) => {
      if (prev.includes(id)) {
        // Keep at least one target selected so submission stays valid.
        if (prev.length <= 1) return prev;
        return prev.filter((x) => x !== id);
      }
      return [...prev, id];
    });
  };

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

  const generateOne = (id: number) => {
    setAnnotatingId(id);
    annotate.mutate(id, {
      silentSuccess: true,
      onSuccess: () => {
        toast.success(t("已生成练习提示", "Practice cue generated"));
        onAnnotated();
      },
      onSettled: () => setAnnotatingId(null),
    });
  };

  const submit = () => {
    const trimmed = text.trim();
    if (!trimmed || targetIds.length === 0 || practice.isPending) return;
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

  const handleOverturnItem = (encounterId: number, currentOutcome: "pass" | "fail") => {
    const nextOutcome = currentOutcome === "pass" ? "fail" : "pass";
    setOverturningId(encounterId);
    overturn.mutate(
      { encounterId, outcome: nextOutcome },
      {
        onSuccess: (updated) => {
          setResult((prev) =>
            prev
              ? {
                  ...prev,
                  items: prev.items.map((item) =>
                    item.encounterId === encounterId
                      ? {
                          ...item,
                          outcome: updated.outcome ?? nextOutcome,
                          counted: updated.counted,
                          nextDueAt: updated.nextDueAt,
                        }
                      : item,
                  ),
                }
              : prev,
          );
        },
        onError: (e) => toast.error(t(`没有改成：${errorMessage(e)}`, `Could not change the result: ${errorMessage(e)}`)),
        onSettled: () => setOverturningId(null),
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
    <div className="space-y-3 rounded-xl border bg-card p-5 text-sm shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {t(
            `用 2–4 句连贯的英文，自然串起下面选中的 ${activeTargets.length} 条目标表达。`,
            `Write 2–4 natural English sentences weaving the ${activeTargets.length} selected target expression${activeTargets.length > 1 ? "s" : ""} together.`,
          )}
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
          const picked = selectedIds.includes(item.id);
          const isShown = shownIds.includes(item.id) || !!result;
          const wasRevealed = revealedIds.includes(item.id);
          const cue = item.intent?.trim() || item.aiIntent?.trim() || item.scene?.trim() || (item.prompt && item.prompt !== item.text ? item.prompt : "");
          return (
            <li
              key={item.id}
              className={`space-y-1.5 rounded-md border p-3 transition-opacity ${picked ? "bg-muted/30" : "bg-muted/10 opacity-50"}`}
            >
              <div className="flex items-center justify-between gap-1 text-xs text-muted-foreground">
                <div className="flex items-center gap-1.5">
                  {!result && targets.length > 1 && (
                    <input
                      type="checkbox"
                      aria-label={t(`选入合写：${item.focus || item.text}`, `Include in paragraph: ${item.focus || item.text}`)}
                      checked={picked}
                      disabled={picked && selectedIds.length <= 1}
                      onChange={() => toggleSelected(item.id)}
                    />
                  )}
                  <span>{t(`第 ${item.level}/4 阶`, `Lv ${item.level}/4`)}</span>
                </div>
                <div className="flex items-center gap-1">
                  {wasRevealed && !result && (
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[11px]">{t("热身", "Warm-up")}</span>
                  )}
                  {!result && picked && (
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
              {cue ? (
                <p className="text-xs leading-relaxed text-foreground">{cue}</p>
              ) : (
                <div className="space-y-1.5">
                  <p className="text-xs text-muted-foreground">{t("暂缺中文意图提示", "No cue generated yet")}</p>
                  {!result && (
                    <button
                      type="button"
                      disabled={annotate.isPending}
                      onClick={() => generateOne(item.id)}
                      className="inline-flex items-center gap-1 text-xs text-primary underline-offset-2 hover:underline disabled:opacity-50"
                    >
                      {annotatingId === item.id ? <Loader2 className="size-3 animate-spin" /> : <Sparkles className="size-3" />}
                      {t("生成提示", "Generate cue")}
                    </button>
                  )}
                </div>
              )}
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
            <Button size="sm" disabled={!text.trim() || targetIds.length === 0 || practice.isPending} onClick={submit}>
              {practice.isPending && <Loader2 className="animate-spin" />}
              {t("提交合写", "Submit paragraph")}
            </Button>
            {revealedIds.filter((id) => targetIds.includes(id)).length > 0 && (
              <span className="text-xs text-muted-foreground">
                {t(
                  `已偷看 ${revealedIds.filter((id) => targetIds.includes(id)).length} 条（仅这几条记为热身，其余仍计独立回想）`,
                  `${revealedIds.filter((id) => targetIds.includes(id)).length} peeked (marked as warm-up; others still count as blind recall)`,
                )}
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
            {result.items.map((item) => {
              const pass = item.outcome === "pass";
              const busyItem = overturningId === item.encounterId;
              return (
                <li key={item.expressionId} className="space-y-1.5 rounded-md border p-3">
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
                          ? item.nextDueAt
                            ? t(`已推进 · 下次 ${shortDay(item.nextDueAt)}`, `Advanced · next ${shortDay(item.nextDueAt)}`)
                            : t("已掌握 · 自动退出练习队列", "Mastered · graduated")
                          : t("未计入推进", "Not counted")}
                      </span>
                    </div>
                  </div>
                  {item.comparison && <p className="text-xs text-muted-foreground">{item.comparison}</p>}
                  <div>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={overturn.isPending}
                      onClick={() => handleOverturnItem(item.encounterId, item.outcome)}
                    >
                      {busyItem && <Loader2 className="animate-spin" />}
                      {pass ? t("其实没用上", "I did not use it") : t("判错了，我用上了", "I used it; the judgement is wrong")}
                    </Button>
                  </div>
                </li>
              );
            })}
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
 * Practice panel: focused single-card recall by default (one card at a time,
 * stepping cleanly through the due batch) plus an optional 1–3 target
 * micro-output paragraph tab.
 */
export function TryPanel({ onChooseSaved }: { onChooseSaved?: () => void } = {}) {
  const { t } = useI18n();
  const more = useTry();
  const [items, setItems] = useState<TryItem[] | null>(null);
  const [totalDue, setTotalDue] = useState<number | null>(null);
  const [gone, setGone] = useState<number[]>([]);
  const [countedIds, setCountedIds] = useState<number[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [round, setRound] = useState(0);
  const [mode, setMode] = useState<"single" | "paragraph">("single");
  const panel = useRef<HTMLElement>(null);
  const drafting = () => [...(panel.current?.querySelectorAll("textarea") ?? [])].some((box) => box.value.trim());

  const load = (force = false) =>
    more.mutate([], {
      onSuccess: (r) => {
        if (!force && drafting()) return;
        setItems(r.items);
        setTotalDue(r.totalDue ?? r.items.length);
        setGone([]);
        setCountedIds([]);
        setActiveIndex(0);
        setRound((n) => n + 1);
      },
    });

  /** Reload current due items in-place (e.g. after generating a missing scenario)
   *  while keeping the learner on the same card if it is still present. */
  const refreshInPlace = (stayOnId?: number) =>
    more.mutate([], {
      onSuccess: (r) => {
        setItems(r.items);
        setTotalDue(r.totalDue ?? r.items.length);
        setGone([]);
        if (stayOnId != null) {
          const idx = r.items.findIndex((i) => i.id === stayOnId);
          setActiveIndex(idx >= 0 ? idx : 0);
        }
      },
    });

  useEffect(() => {
    const look = () => document.visibilityState === "visible" && Date.now() - more.submittedAt >= HOUR && !drafting() && load();
    look();
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [more.submittedAt]);

  const visibleItems = items ? items.filter((i) => !gone.includes(i.id)) : [];
  const safeIndex = visibleItems.length > 0 ? Math.min(activeIndex, visibleItems.length - 1) : 0;
  const currentItem = visibleItems[safeIndex] ?? null;
  const hasNextInBatch = safeIndex + 1 < visibleItems.length;

  // Items already promoted in single mode are excluded from paragraph targets
  // so switching modes doesn't re-ask them.
  const paragraphTargets = visibleItems.filter((i) => !countedIds.includes(i.id)).slice(0, 3);
  const remainingDue = totalDue != null ? Math.max(0, totalDue - gone.length - countedIds.length) : null;

  const markCounted = (id: number, counted: boolean) =>
    setCountedIds((prev) => (counted ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((x) => x !== id)));

  const handleNext = () => {
    if (hasNextInBatch) {
      setActiveIndex(safeIndex + 1);
    } else {
      load(true);
    }
  };

  return (
    <section ref={panel} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="font-medium">{t("练习提取", "Practice")}</h3>
          {remainingDue !== null && remainingDue > 0 && (
            <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
              {t(`共 ${remainingDue} 条到期`, `${remainingDue} due`)}
            </span>
          )}
        </div>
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
              disabled={paragraphTargets.length === 0}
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
            <Button size="sm" variant="outline" onClick={() => load(true)}>{t("再试一次", "Try again")}</Button>
          </p>
        ) : (
          <Loader2 className="size-4 animate-spin text-muted-foreground" />
        )
      ) : (
        <>
          {visibleItems.length > 0 ? (
            mode === "single" && currentItem ? (
              <TryCard
                key={`${round}:${currentItem.id}`}
                item={currentItem}
                position={safeIndex + 1}
                total={visibleItems.length}
                hasNext={hasNextInBatch}
                onNext={handleNext}
                onGone={() => {
                  const id = currentItem.id;
                  setGone((ids) => (ids.includes(id) ? ids : [...ids, id]));
                  setCountedIds((ids) => ids.filter((x) => x !== id));
                  setActiveIndex((idx) => Math.max(0, Math.min(idx, visibleItems.length - 2)));
                }}
                onCountedChange={(counted) => markCounted(currentItem.id, counted)}
                onRefreshed={() => refreshInPlace(currentItem.id)}
              />
            ) : paragraphTargets.length > 0 ? (
              <MicroOutputPanel
                key={`${round}:${paragraphTargets.map((i) => i.id).join(",")}`}
                targets={paragraphTargets}
                onRefresh={() => load(true)}
                onAnnotated={() => refreshInPlace()}
              />
            ) : (
              <div className="space-y-3 rounded-lg border bg-muted/30 p-4">
                <p className="text-sm text-muted-foreground">
                  {t("当前这批到期表达都已经推进完成了。", "All expressions in this batch have already been advanced.")}
                </p>
                <Button size="sm" variant="outline" onClick={() => load(true)}>
                  {t("换一批到期表达", "Load next batch")}
                </Button>
              </div>
            )
          ) : (
            <div className="space-y-3 rounded-lg border bg-muted/30 p-4">
              <p className="text-sm text-muted-foreground">{t("现在没有到时间的。把表达加入「在练」后，就会按复习间隔出现在这里。", "Nothing is due right now. Expressions you add to Practicing appear here on schedule.")}</p>
              <div className="flex flex-wrap items-center gap-2">
                {onChooseSaved && (
                  <Button variant="outline" size="sm" onClick={onChooseSaved}>{t("从见过选一条加入练习", "Choose an expression from Seen")}</Button>
                )}
                <Button variant="ghost" size="sm" disabled={more.isPending} onClick={() => load(true)}>
                  {more.isPending && <Loader2 className="animate-spin" />}
                  {t("再看一次", "Check again")}
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
