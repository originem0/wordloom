import { useState } from "react";
import { Check, ChevronDown, ChevronUp, Loader2, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/client/components/ui/button";
import { ApiError } from "@/client/lib/api";
import { useCapture, useCoachTurn } from "@/client/hooks/useExpressions";
import {
  EXPRESSION_LIMITS, type CaptureRequest, type ExpressionStatus, type Suggestion, type TalkTurn,
} from "@/shared/expressions";
import { Marked } from "./ExpressionDetail";
import { SpeechButton } from "./SpeechButton";
import { errorMessage, useI18n } from "@/client/lib/i18n";

const MUTED = "text-xs text-muted-foreground";
const HAS_CHINESE = /[一-鿿]/;

/** A single phrasing suggestion with one-click Save and Save & Practice actions. */
export function Offer({
  s,
  intent,
  found,
}: {
  s: Suggestion;
  intent?: string;
  found: CaptureRequest["found"];
}) {
  const { t } = useI18n();
  const capture = useCapture();
  const [kept, setKept] = useState<"seen" | "active" | "duplicate" | null>(null);

  const keep = (status: Extract<ExpressionStatus, "seen" | "active">) =>
    capture.mutate(
      {
        text: s.text,
        focus: s.focus,
        ...(intent?.trim() && { intent: intent.trim().slice(0, EXPRESSION_LIMITS.intent), intentBy: "find" as const }),
        status,
        found,
      },
      {
        onSuccess: () => setKept(status),
        onError: (e) => {
          if (!(e instanceof ApiError && e.code === "DUPLICATE")) {
            toast.error(t(`没有存上：${errorMessage(e)}`, `Could not save: ${errorMessage(e)}`));
          } else {
            toast.info(t("已经收过同样的", "This expression is already saved"));
            setKept("duplicate");
          }
        },
      },
    );

  return (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <p className="min-w-0 flex-1 whitespace-pre-line">
        <Marked text={s.text} mark={s.focus ?? null} />
        {s.why && <span className={`mt-0.5 block ${MUTED}`}>{s.why}</span>}
      </p>
      <div className="flex shrink-0 items-center gap-1.5">
        {kept ? (
          <span className={MUTED}>
            {kept === "active"
              ? t("已收并加入练习", "Saved & practicing")
              : kept === "seen"
                ? t("已收下", "Saved")
                : t("已收过", "Already saved")}
          </span>
        ) : (
          <>
            <Button size="xs" variant="outline" disabled={capture.isPending} onClick={() => keep("seen")}>
              {t("收下", "Save")}
            </Button>
            <Button size="xs" variant="secondary" disabled={capture.isPending} onClick={() => keep("active")}>
              {t("收并练", "Save & practice")}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * One turn of 对谈: lightweight user message + partner reply + TTS + subtle
 * spontaneous-use pills + on-demand "拆解这句" coaching breakdown.
 */
export function TurnView({ turn: stored, onTurnUpdated }: { turn: TalkTurn; onTurnUpdated?: (updated: TalkTurn) => void }) {
  const { t } = useI18n();
  const coach = useCoachTurn();
  const turn = coach.data ?? stored;
  const [open, setOpen] = useState(turn.coached);

  const { said, reply, coached, fix, rewrites = [], fresh = [], usedExpressions = [] } = turn;
  const wroteChinese = HAS_CHINESE.test(said);
  const hasNotes = !!(fix || rewrites.length > 0 || fresh.length > 0);
  // Only carry Chinese messages as an explicit recall cue (`intent`). For pure-English turns,
  // leave `intent` unset so background annotation supplies a clean Chinese `aiIntent` instead
  // of showing the learner's own rough English as the recall prompt later.
  const intentHint = wroteChinese ? said.slice(0, EXPRESSION_LIMITS.intent) : undefined;

  const requestCoaching = () =>
    coach.mutate(turn.id, {
      onSuccess: (updated) => {
        setOpen(true);
        onTurnUpdated?.(updated);
      },
      onError: (e) => toast.error(t(`拆解没完成：${errorMessage(e)}`, `Could not break down this turn: ${errorMessage(e)}`)),
    });

  return (
    <li className="space-y-2.5">
      <p className="ml-auto w-fit max-w-[85%] break-words whitespace-pre-line rounded-lg bg-muted px-3 py-2">{said}</p>

      {usedExpressions.length > 0 && (
        <div className="flex flex-wrap justify-end gap-1.5" aria-label={t("自然用出的表达", "Expressions used spontaneously")}>
          {usedExpressions.map((u) => {
            const promoted = u.promoted ?? u.counted;
            return (
              <span
                key={u.id}
                className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs text-emerald-700 dark:text-emerald-300"
              >
                <Check className="size-3" aria-hidden="true" />
                <span>{t("自然用出：", "Used naturally: ")}{u.focus || u.text}</span>
                {u.graduated ? (
                  <span className="font-medium">{t("· 已掌握", "· mastered")}</span>
                ) : promoted ? (
                  <span className="font-medium">{t("· 已推进", "· advanced")}</span>
                ) : u.counted ? (
                  <span className="opacity-80">{t("· 已记录", "· logged")}</span>
                ) : null}
              </span>
            );
          })}
        </div>
      )}

      <p className="break-words whitespace-pre-line leading-relaxed">{reply}</p>

      <div className="flex flex-wrap items-center gap-2">
        <SpeechButton turnId={turn.id} />
        {!coached ? (
          <Button size="sm" variant="ghost" className="text-muted-foreground hover:text-foreground" disabled={coach.isPending} onClick={requestCoaching}>
            {coach.isPending ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
            {wroteChinese ? t("看地道说法", "See natural phrasing") : t("拆解这句", "Break down this turn")}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            className="text-muted-foreground hover:text-foreground"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            {open ? t("收起拆解", "Hide breakdown") : t("查看拆解", "Show breakdown")}
          </Button>
        )}
      </div>

      {turn.coachingFailure && !coached && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" role="status">
          <span>{t("拆解暂时没完成。", "Turn breakdown is not ready yet.")}</span>
          <Button size="xs" variant="outline" disabled={coach.isPending} onClick={requestCoaching}>
            {coach.isPending && <Loader2 className="animate-spin" />}
            {t("重试", "Retry")}
          </Button>
        </div>
      )}

      {coached && open && (
        <div className="space-y-3 rounded-md border bg-card/60 p-3 text-sm" role="region" aria-label={t("单句拆解", "Turn breakdown")}>
          {!hasNotes && (
            <p className={MUTED}>{t("这句表达已经很自然，没有需要修改的地方。", "This turn already reads naturally — nothing to fix.")}</p>
          )}
          {rewrites.length > 0 && (
            <div className="space-y-2">
              <p className={MUTED}>{t("可以改的地方", "Ways to improve")}</p>
              {rewrites.map((r, i) => (
                <div key={i} className="space-y-0.5">
                  <p className="text-xs text-muted-foreground line-through">{r.from}</p>
                  <Offer s={{ text: r.to, why: r.why }} intent={intentHint} found={{ need: said, attempt: r.from }} />
                </div>
              ))}
            </div>
          )}
          {fix && (
            <div className="space-y-1">
              <p className={MUTED}>{t("更自然的整句说法", "A more natural way to say it")}</p>
              <Offer s={fix} intent={intentHint} found={{ need: said }} />
            </div>
          )}
          {fresh.length > 0 && (
            <div className="space-y-2">
              <p className={MUTED}>{t("值得带走的表达", "Worth keeping")}</p>
              {fresh.map((s, i) => (
                <Offer key={i} s={s} intent={intentHint} found={{ need: said }} />
              ))}
            </div>
          )}
        </div>
      )}
    </li>
  );
}
