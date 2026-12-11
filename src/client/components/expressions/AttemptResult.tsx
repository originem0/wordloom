import { useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/client/components/ui/button";
import { useJudge, useOverturn, usePatchExpression } from "@/client/hooks/useExpressions";
import type { AttemptResponse } from "@/shared/expressions";
import { Marked } from "./ExpressionDetail";
import { shortDay, verdictLabel } from "./shared";
import { errorMessage, useI18n } from "@/client/lib/i18n";

const DAY_MS = 86_400_000;

/** The English of an entry with its gloss. */
export function Answer({ text, focus, gloss }: AttemptResponse["answer"]) {
  const { t } = useI18n();
  return (
    <div className="space-y-1 rounded-md bg-muted/50 p-3">
      <p className="whitespace-pre-line">
        <Marked text={text} mark={focus} />
      </p>
      {gloss && <p className="whitespace-pre-line text-xs text-muted-foreground">{t("补注 · AI 写的：", "Annotation · Written by AI: ")}{gloss}</p>}
    </div>
  );
}

/**
 * Feedback for a single recall attempt: verdict, honest comparison with the
 * target expression, optional rewrites, the target answer (always shown),
 * whether spacing advanced, overturn toggle, and quick snooze on conveyed misses.
 */
export function AttemptResult({ result, expressionId, onChange }: {
  result: AttemptResponse;
  expressionId?: number;
  onChange: (next: AttemptResponse) => void;
}) {
  const { t } = useI18n();
  const judge = useJudge();
  const overturn = useOverturn();
  const patch = usePatchExpression();
  const [snoozed, setSnoozed] = useState(false);
  const busy = judge.isPending || overturn.isPending || patch.isPending;

  if (result.status === "failed") {
    const again = () =>
      judge.mutate(result.encounterId, {
        onSuccess: (next) => {
          onChange(next);
          if (next.status === "failed") toast.error(t("判定还是没有回来，过一会儿再试", "The judgement is still unavailable. Try again later."));
        },
        onError: (e) => toast.error(t(`没有判成：${errorMessage(e)}`, `Could not judge: ${errorMessage(e)}`)),
      });
    return (
      <div className="space-y-2 text-sm">
        <p className="text-muted-foreground">{t("判定没有回来。这一句已经存下，不计次数，也不算错。", "The judgement is unavailable. Your sentence is saved and does not count as an attempt or a mistake.")}</p>
        <Answer {...result.answer} />
        <Button size="sm" variant="outline" disabled={busy} onClick={again}>
          {judge.isPending && <Loader2 className="animate-spin" />}
          {t("再判一次", "Judge again")}
        </Button>
      </div>
    );
  }

  const pass = result.outcome === "pass";
  const snoozeTomorrow = () => {
    if (expressionId === undefined) return;
    patch.mutate(
      { id: expressionId, snoozedUntil: Date.now() + DAY_MS },
      {
        onSuccess: () => {
          setSnoozed(true);
          toast.success(t("已安排明天再练这条", "Scheduled for tomorrow"));
        },
        onError: (e) => toast.error(t(`推迟失败：${errorMessage(e)}`, `Could not snooze: ${errorMessage(e)}`)),
      },
    );
  };

  return (
    <div className="space-y-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{result.verdict && verdictLabel(result.verdict)}</span>
        {result.overturned && (
          <span className="text-muted-foreground">
            {pass ? t("（你改成了：算用上）", "(You changed it to: counts as used)") : t("（你改成了：不算用上）", "(You changed it to: does not count as used)")}
          </span>
        )}
        <span className={`rounded-full px-2 py-0.5 text-xs ${result.counted ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "bg-muted text-muted-foreground"}`}>
          {result.counted
            ? t(
                `已推进进度${result.nextDueAt ? ` · 下次 ${shortDay(result.nextDueAt)}` : ""}`,
                `Progress advanced${result.nextDueAt ? ` · next ${shortDay(result.nextDueAt)}` : ""}`,
              )
            : t("未计入推进（跟写或未用上）", "Not counted (warm-up or not used)")}
        </span>
      </div>
      {result.comparison && <p className="whitespace-pre-line text-muted-foreground">{result.comparison}</p>}
      {result.rewrites.map((r, i) => (
        <p key={i}>
          <span className="text-muted-foreground">{r.from}</span> → {r.to}
          <span className="block text-xs text-muted-foreground">{r.why}</span>
        </p>
      ))}
      <Answer {...result.answer} />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() =>
            overturn.mutate(
              { encounterId: result.encounterId, outcome: pass ? "fail" : "pass" },
              { onSuccess: (next) => onChange(next), onError: (e) => toast.error(t(`没有改成：${errorMessage(e)}`, `Could not change the result: ${errorMessage(e)}`)) },
            )
          }
        >
          {overturn.isPending && <Loader2 className="animate-spin" />}
          {pass ? t("其实没用上", "I did not use it") : t("判错了，我用上了", "I used it; the judgement is wrong")}
        </Button>
        {result.verdict === "conveyed" && !result.counted && expressionId !== undefined && (
          snoozed ? (
            <span className="text-xs text-muted-foreground">{t("已推迟到明天", "Snoozed to tomorrow")}</span>
          ) : (
            <Button size="sm" variant="ghost" disabled={busy} onClick={snoozeTomorrow}>
              {t("明天再练这条", "Practice tomorrow instead")}
            </Button>
          )
        )}
      </div>
    </div>
  );
}
