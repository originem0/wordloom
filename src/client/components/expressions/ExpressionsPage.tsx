import { useEffect, useMemo, useRef, useState } from "react";
import { CheckSquare, Loader2 } from "lucide-react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { ModuleErrorBoundary } from "@/client/components/layout/ErrorBoundary";
import { Button } from "@/client/components/ui/button";
import { Input } from "@/client/components/ui/input";
import { useIsAdmin } from "@/client/hooks/useAuth";
import { useBatchStatus, useExpressions, useGlossWatch } from "@/client/hooks/useExpressions";
import { ApiError } from "@/client/lib/api";
import type { ExpressionStatus, ExpressionSummary } from "@/shared/expressions";
import { CaptureBox } from "./CaptureBox";
import { ExpressionDetailDialog, Marked } from "./ExpressionDetail";
import { StatsLine } from "./StatsLine";
import { TryPanel } from "./TryPanel";
import { noAuthNote, sourceLabel, day, shortDay, titleOf } from "./shared";
import { errorMessage, useI18n } from "@/client/lib/i18n";
import { useReadingStore } from "@/client/store/reading";
import { useReadingPosition } from "@/client/hooks/useReadingPosition";
import { PaginationControls } from "@/client/components/ui/pagination-controls";

// 全部 leaves out only what was put away, and comes first: an entry just saved
// or just moved to the other layer is then still on top of what is shown.
const LAYERS = [["all", "全部", "All"], ["active", "在练", "Practicing"], ["seen", "见过", "Seen"], ["retired", "已收起", "Archived"]] as const;
const PAGE_SIZE = 20;
const NO_EXPRESSIONS: ExpressionSummary[] = [];

function comparePracticing(a: ExpressionSummary, b: ExpressionSummary): number {
  const rank = (e: ExpressionSummary) => (e.graduated ? 2 : e.due ? 0 : 1);
  const diff = rank(a) - rank(b);
  if (diff !== 0) return diff;
  if (!a.graduated && !b.graduated) {
    const dueDiff = (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity);
    if (dueDiff !== 0) return dueDiff;
  }
  return b.createdAt - a.createdAt || b.id - a.id;
}

function ExpressionsInner() {
  const { t } = useI18n();
  // The route only brings an admin here; asking again keeps the rule in the
  // page itself: no admin, no request for private data.
  const isAdmin = useIsAdmin();
  const list = useExpressions(isAdmin);
  const batchStatus = useBatchStatus();
  const [glossing, watchGloss] = useGlossWatch();
  const query = useReadingStore((s) => s.expressions.query);
  const layer = useReadingStore((s) => s.expressions.layer);
  const savedPage = useReadingStore((s) => s.expressions.page);
  const setQuery = useReadingStore((s) => s.setExpressionQuery);
  const setLayer = useReadingStore((s) => s.setExpressionLayer);
  const setPage = useReadingStore((s) => s.setExpressionPage);
  const [openId, setOpenId] = useState<number | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [pickedIds, setPickedIds] = useState<number[]>([]);
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const candidate = Number(searchParams.get("expression"));
  const linkedId = Number.isSafeInteger(candidate) && candidate > 0 ? candidate : null;
  const selectedId = linkedId ?? openId;
  const [focusCue, setFocusCue] = useState(false);
  const all = list.data?.expressions ?? NO_EXPRESSIONS;
  const listStart = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement>(null);
  const captureStart = useRef<HTMLDivElement>(null);
  useReadingPosition("expressions", !!list.data);

  // Filtered here: the library stays in the hundreds, and a search term sent
  // to the server would be private text in a URL.
  const needle = query.trim().toLowerCase();
  const shown = useMemo(() => {
    const filtered = all.filter(
      (e) =>
        (layer === "all" ? e.status !== "retired" : e.status === layer) &&
        (!needle || [e.text, e.focus, e.intent, e.aiIntent, e.sourceTitle].some((field) => field?.toLowerCase().includes(needle))),
    );
    return layer === "active" ? [...filtered].sort(comparePracticing) : filtered;
  }, [all, layer, needle]);

  // A layer change or an archive can remove the last page. Clamp before
  // slicing, so a populated library never briefly presents an empty page.
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const page = Math.min(savedPage, pages);
  useEffect(() => {
    if (list.data && savedPage > pages) setPage(pages);
  }, [list.data, savedPage, pages, setPage]);
  const visible = shown.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  // Drop stale selections whenever items leave the currently filtered list.
  const shownIdSet = useMemo(() => new Set(shown.map((e) => e.id)), [shown]);
  const effectivePicked = useMemo(() => pickedIds.filter((id) => shownIdSet.has(id)), [pickedIds, shownIdSet]);
  const pickedSet = useMemo(() => new Set(effectivePicked), [effectivePicked]);
  const allVisiblePicked = visible.length > 0 && visible.every((e) => pickedSet.has(e.id));

  const toggleSelectMode = () => {
    setSelecting((prev) => {
      if (prev) setPickedIds([]);
      return !prev;
    });
  };

  const togglePick = (id: number) =>
    setPickedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const togglePickPage = () => {
    const pageIds = visible.map((e) => e.id);
    if (allVisiblePicked) {
      const drop = new Set(pageIds);
      setPickedIds((prev) => prev.filter((id) => !drop.has(id)));
    } else {
      setPickedIds((prev) => [...new Set([...prev, ...pageIds])]);
    }
  };

  const applyBatchStatus = (status: ExpressionStatus) => {
    if (!effectivePicked.length || batchStatus.isPending) return;
    const labels: Record<ExpressionStatus, readonly [string, string]> = {
      active: ["已将选中表达加入练习", "Added selected expressions to practice"],
      seen: ["已将选中表达移出练习", "Removed selected expressions from practice"],
      retired: ["已收起选中表达", "Archived selected expressions"],
    };
    batchStatus.mutate(
      { ids: effectivePicked, status },
      {
        onSuccess: (res) => {
          toast.success(
            res.updated > 0
              ? t(`${labels[status][0]}（${res.updated} 条）`, `${labels[status][1]} (${res.updated})`)
              : t("选中表达已经处于该状态", "Selected expressions are already in that state"),
          );
          setPickedIds([]);
          setSelecting(false);
        },
        onError: (e) => toast.error(t(`批量操作失败：${errorMessage(e)}`, `Batch update failed: ${errorMessage(e)}`)),
      },
    );
  };

  const starter = all.find((entry) => entry.status === "seen");
  const chooseSaved = starter ? () => {
    opener.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    setFocusCue(false);
    setQuery("");
    setLayer("seen");
    setOpenId(starter.id);
  } : undefined;
  const startCapture = () => captureStart.current?.querySelector("textarea")?.focus();
  const changePage = (next: number) => {
    setPage(next);
    listStart.current?.scrollIntoView?.({ block: "start" });
  };
  const saved = (id: number) => {
    watchGloss(id);
    setQuery("");
    setLayer("all");
  };
  const closeDetail = () => {
    setOpenId(null);
    if (linkedId === null) return;
    // A word card links here with only an id. Closing returns to that card;
    // a copied link instead closes onto the library, keeping other URL state.
    if (location.state?.expressionDetail) navigate(-1);
    else {
      const next = new URLSearchParams(searchParams);
      next.delete("expression");
      navigate({ pathname: location.pathname, search: next.toString(), hash: location.hash }, { replace: true });
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-4 md:space-y-8 md:p-6">
      <section className="space-y-1">
        <h2 className="text-2xl font-semibold">{t("表达", "Expressions")}</h2>
        <p className="text-sm text-muted-foreground">{t("遇到想留下的说法就收下，原文逐字保存。收下之后，原文会发给你配置的模型补一条注。", "Save expressions you want to keep, with their exact original text. After saving, your configured model adds an annotation.")}</p>
        {/* This and 试一条 ask the server on their own. They wait for the list, which only an admin is given. */}
        {list.data && <StatsLine />}
      </section>
      {list.error instanceof ApiError && list.error.code === "AUTH_NOT_CONFIGURED" ? (
        <p className="rounded-md border p-4 text-sm">{noAuthNote()}</p>
      ) : (
        <>
          <div ref={captureStart}><CaptureBox onSaved={saved} /></div>
          {list.data && <TryPanel onChooseSaved={layer === "active" && !shown.length && !needle ? undefined : chooseSaved} />}
          <section ref={listStart} tabIndex={-1} className="space-y-3 scroll-mt-4 outline-none" aria-label={t("你的表达", "Your expressions")}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-semibold">{t("你的表达", "Your expressions")}</h3>
              {shown.length > 0 && (
                <Button size="sm" variant={selecting ? "secondary" : "ghost"} onClick={toggleSelectMode}>
                  <CheckSquare className="size-3.5" />
                  {selecting ? t("退出批量", "Done") : t("批量管理", "Batch manage")}
                </Button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input aria-label={t("筛选", "Filter")} className="sm:max-w-xs sm:flex-1" placeholder={t("筛选：原文、焦点、意思、出处", "Filter by text, focus, meaning, or source")} value={query} onChange={(e) => setQuery(e.target.value)} />
              {LAYERS.map(([value, chinese, english]) => (
                <Button key={value} size="sm" className="min-h-11" variant={layer === value ? "default" : "outline"} aria-pressed={layer === value} onClick={() => setLayer(value)}>{t(chinese, english)}</Button>
              ))}
            </div>
            {selecting && shown.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-xs" role="region" aria-label={t("批量操作栏", "Batch actions")}>
                <Button size="xs" variant="outline" disabled={batchStatus.isPending} onClick={togglePickPage}>
                  {allVisiblePicked ? t("取消全选本页", "Unselect page") : t("全选本页", "Select page")}
                </Button>
                <span className="text-muted-foreground">
                  {t(`已选 ${effectivePicked.length} 条`, `${effectivePicked.length} selected`)}
                </span>
                <div className="ml-auto flex flex-wrap items-center gap-1.5">
                  <Button size="xs" disabled={!effectivePicked.length || batchStatus.isPending} onClick={() => applyBatchStatus("active")}>
                    {batchStatus.isPending && <Loader2 className="animate-spin" />}
                    {t("批量加入练习", "Add to practice")}
                  </Button>
                  <Button size="xs" variant="outline" disabled={!effectivePicked.length || batchStatus.isPending} onClick={() => applyBatchStatus("seen")}>
                    {t("移出练习", "Move to Seen")}
                  </Button>
                  <Button size="xs" variant="ghost" disabled={!effectivePicked.length || batchStatus.isPending} onClick={() => applyBatchStatus("retired")}>
                    {t("收起", "Archive")}
                  </Button>
                </div>
              </div>
            )}
            {list.isLoading && <Loader2 className="mx-auto my-8 size-5 animate-spin text-muted-foreground" />}
            {list.error && <p className="text-sm text-destructive">{t("读取失败：", "Could not load: ")}{errorMessage(list.error)}</p>}
            {list.data && shown.length === 0 && (
              <div className="space-y-3 py-6 text-center text-sm text-muted-foreground">
                <p>
                {needle ? t("没有匹配的条目。", "No matching expressions.") : list.data.expressions.length ? t("这一栏是空的。", "This section is empty.") : t("还没有收下任何表达。", "No expressions saved yet.")}
                </p>
                {!needle && layer === "active" && starter && <Button variant="outline" onClick={chooseSaved}>{t("从见过选一条", "Choose an expression from Seen")}</Button>}
                {!all.length && <Button variant="outline" onClick={startCapture}>{t("收下第一条表达", "Save your first expression")}</Button>}
                {needle && <Button variant="outline" onClick={() => setQuery("")}>{t("清除筛选", "Clear filter")}</Button>}
              </div>
            )}
            <ul className="space-y-2">
              {visible.map((e) => {
                const checked = pickedSet.has(e.id);
                const meta = [
                  e.status === "active" && !e.graduated && t("在练", "Practicing"),
                  e.status === "active" && !e.graduated && t(`第 ${e.level}/4 阶`, `Lv ${e.level}/4`),
                  e.due ? t("待练", "Due") : e.status === "active" && !e.graduated && e.dueAt ? t(`下次 ${shortDay(e.dueAt)}`, `Next ${shortDay(e.dueAt)}`) : null,
                  e.graduated && t("已掌握", "Mastered"),
                  e.produced && t("用出过", "Produced"),
                  sourceLabel(e.sourceType), e.sourceTitle, day(e.occurredAt ?? e.createdAt), glossing.has(e.id) && t("补注中", "Annotating"),
                ].filter(Boolean).join(" · ");
                return (
                  <li key={e.id} className={selecting ? "flex items-stretch gap-2" : undefined}>
                    {selecting && (
                      <label className="flex cursor-pointer items-center rounded-lg border bg-card px-3">
                        <input
                          type="checkbox"
                          aria-label={t(`选择：${titleOf(e)}`, `Select: ${titleOf(e)}`)}
                          checked={checked}
                          onChange={() => togglePick(e.id)}
                        />
                      </label>
                    )}
                    <button
                      type="button"
                      className={`block w-full rounded-lg border bg-card p-4 text-left shadow-sm transition-shadow hover:shadow-md ${selecting && checked ? "border-primary/60 bg-primary/5" : ""}`}
                      onClick={(ev) => {
                        if (selecting) {
                          togglePick(e.id);
                          return;
                        }
                        opener.current = ev.currentTarget;
                        setFocusCue(false);
                        setOpenId(e.id);
                      }}
                    >
                      <span className="line-clamp-3 whitespace-pre-line text-sm">
                        <Marked text={titleOf(e)} mark={e.focus} />
                      </span>
                      <span className="mt-1 block text-xs text-muted-foreground">{meta}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
            <PaginationControls page={page} total={shown.length} pageSize={PAGE_SIZE} noun={t("条", "expressions")} label={t("表达分页", "Expression pages")} onChange={changePage} />
          </section>
          <ExpressionDetailDialog id={isAdmin ? selectedId : null} glossing={selectedId !== null && glossing.has(selectedId)} focusCue={linkedId === null && focusCue} onClose={closeDetail} onCloseAutoFocus={(ev) => {
            // These buttons are not Radix Triggers. Return to the opener, or to
            // the list when deleting or filtering has removed that button.
            ev.preventDefault();
            (opener.current?.isConnected ? opener.current : listStart.current)?.focus({ preventScroll: true });
          }} />
        </>
      )}
    </div>
  );
}

export function ExpressionsPage() {
  return (
    <ModuleErrorBoundary>
      <ExpressionsInner />
    </ModuleErrorBoundary>
  );
}
