import { useStats } from "@/client/hooks/useExpressions";
import { useI18n } from "@/client/lib/i18n";

/**
 * Single-line practice summary: active count, due count, independently produced
 * count (plus spontaneous talk uses), and graduated count.
 */
export function StatsLine() {
  const { t } = useI18n();
  const { data } = useStats(true);
  if (!data || (!data.active && !data.due && !data.produced && !data.graduated && !data.usedInTalk)) return null;

  const talkPart = data.usedInTalk > 0
    ? t(`（对谈自发 ${data.usedInTalk}）`, ` (${data.usedInTalk} in conversation)`)
    : "";
  const graduatedPart = data.graduated > 0
    ? t(` · 已掌握 ${data.graduated} 条`, ` · ${data.graduated} mastered`)
    : "";

  return (
    <div className="space-y-1 text-sm text-muted-foreground">
      <p>
        {t(
          `在练 ${data.active} 条 · 待练 ${data.due} 条 · 已用出 ${data.produced} 条${talkPart}${graduatedPart}`,
          `${data.active} practicing · ${data.due} due · ${data.produced} produced${talkPart}${graduatedPart}`,
        )}
      </p>
      <details className="reading-help">
        <summary>{t("复习间隔怎么推进", "How spacing advances")}</summary>
        <p>{t("不看参考答案独立写出，或在对谈里自发用出，即推进复习间隔（第 0→1→2→3→4 阶，间隔 1 / 3 / 7 天，满 4 次自动毕业退出练习队列）；翻看笔记或先看答案跟写不惩罚。", "Writing independently without peeking, or using an expression spontaneously in conversation, advances its level (0→1→2→3→4 at +1 / +3 / +7 days; 4 spaced passes automatically graduate it out of the practice queue). Reading notes or peeking first carries no penalty.")}</p>
      </details>
    </div>
  );
}
