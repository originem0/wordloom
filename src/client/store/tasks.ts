import { create } from "zustand";
import { toast } from "sonner";
import type { QueryClient } from "@tanstack/react-query";
import { queryClient } from "../lib/query-client";
import type { Card, CardGenerateResult, CardJobResult } from "../../shared/types";
import type { ExpressionDetail } from "../../shared/expressions";
import { errorMessage, translate } from "../lib/i18n";
import { sessionFetch } from "../lib/session";
import { apiPost, ApiError } from "../lib/api";

export type TaskStatus = "running" | "done" | "failed" | "cancelled";
export type TaskKind = "cards" | "deep" | "deep-batch" | "annotate";

type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface DeepBatchProgress {
  done: number;
  total: number;
  fail: number;
}

type JobResponse = {
  id: string;
  status: JobStatus;
  result?: CardJobResult | DeepBatchProgress | { cardId?: number };
  error?: string | null;
};

export interface Task {
  id: string;
  kind?: TaskKind;
  label: string;
  status: TaskStatus;
  error?: string;
  errorText?: readonly [string, string];
  errorCause?: Error;
  result?: CardJobResult;
  deepCard?: Card;
  batchProgress?: DeepBatchProgress;
  cancelRequested?: boolean;
  createdAt: number;
  jobId?: string;
  wordCount?: number;
  cardId?: number;
  word?: string;
  expressionId?: number;
  expressionLabel?: string;
}

const EXPRESSIONS_KEY = ["expressions"] as const;
const STATS_KEY = [...EXPRESSIONS_KEY, "stats"] as const;
const DELETED_KEY = [...EXPRESSIONS_KEY, "deleted"] as const;

const submitControllers = new Map<string, AbortController>();
const pollTimers = new Map<string, number>();
// Consecutive failed polls per task. Transient errors (a 502 during a deploy,
// a dropped connection) are retried, but not forever: ~5 minutes of nothing
// but failures means the job's outcome is unknowable from here.
const pollFailures = new Map<string, number>();
const deepPromises = new Map<string, { resolve: (card: Card | null) => void; reject: (err: Error) => void; qc: QueryClient }>();
const annotatePromises = new Map<number, Promise<ExpressionDetail>>();
const POLL_RETRY_MS = 2500;
const MAX_POLL_FAILURES = 120;

function taskKindOf(task: Task): TaskKind {
  return task.kind ?? "cards";
}

function failurePrefix(task: Task): readonly [string, string] {
  switch (taskKindOf(task)) {
    case "deep":
      return task.word
        ? [`「${task.word}」深度分析失败：`, `Deep analysis failed for "${task.word}": `]
        : ["深度分析生成失败：", "Deep analysis failed: "];
    case "deep-batch":
      return ["批量深度分析失败：", "Batch deep analysis failed: "];
    case "annotate":
      return task.expressionLabel
        ? [`「${task.expressionLabel}」补注失败：`, `Annotation failed for "${task.expressionLabel}": `]
        : ["补注生成失败：", "Annotation failed: "];
    case "cards":
    default:
      return ["词卡生成失败：", "Card generation failed: "];
  }
}

function failTask(taskId: string, error: string | Error | readonly [string, string]) {
  clearPoll(taskId);
  // A task dropped while its poll was in flight (removed, or everything reset
  // at sign-out) has nobody left to report to.
  const current = useTaskStore.getState().tasks.find((t) => t.id === taskId);
  if (!current) return;
  // Keep labels or the original cause so a visible failure can be translated
  // again after a language switch. The string stays for existing task readers.
  const errorText = typeof error === "string" || error instanceof Error ? undefined : error;
  const errorCause = error instanceof Error ? error : undefined;
  const message = errorText ? translate(...errorText) : errorMessage(errorCause ?? new Error(error as string));
  updateTask(taskId, { status: "failed", error: message, errorText, errorCause });
  const prefix = translate(...failurePrefix(current));
  toast.error(`${prefix}${message}`);
  const pending = deepPromises.get(taskId);
  if (pending) {
    deepPromises.delete(taskId);
    pending.reject(errorCause ?? new Error(message));
  }
}

let seq = 0;

function genId() {
  return `t-${Date.now()}-${++seq}`;
}

function updateTask(id: string, patch: Partial<Task>) {
  useTaskStore.setState((s) => ({
    tasks: s.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t)),
  }));
}

function clearPoll(taskId: string) {
  const timer = pollTimers.get(taskId);
  if (timer) clearTimeout(timer);
  pollTimers.delete(taskId);
  pollFailures.delete(taskId);
}

function cardsDoneLabel(result: CardJobResult): string {
  const ok = result.success.length;
  const fail = result.failed.length;
  const existingCount = result.existing?.length ?? 0;
  const newCount = ok - existingCount;

  if (existingCount > 0 && newCount === 0) {
    return translate(`${existingCount} 个词已存在`, `${existingCount} words already exist`);
  }
  if (existingCount > 0) {
    return translate(`已创建 ${newCount} 张新卡，${existingCount} 个词已存在`, `${newCount} new cards created, ${existingCount} words already exist`);
  }
  if (fail > 0) {
    return translate(`已创建 ${ok} 张，${fail} 张失败`, `${ok} cards created, ${fail} failed`);
  }
  return translate(`已创建 ${ok} 张词卡`, `${ok} cards created`);
}

function deepBatchLabel(task: Task): string {
  const p = task.batchProgress;
  if (task.status === "done" && p) {
    if (p.total === 0) return translate("所有词卡都已有深度分析", "All cards already have deep analysis");
    if (p.fail > 0) return translate(`深度分析完成：成功 ${p.done - p.fail}，失败 ${p.fail}`, `Deep analysis done: ${p.done - p.fail} succeeded, ${p.fail} failed`);
    return translate(`已完成 ${p.done} 张词卡的深度分析`, `Deep analysis complete for ${p.done} cards`);
  }
  if (p && p.total > 0) {
    return translate(`补全深度分析 ${p.done}/${p.total}`, `Deep analysis ${p.done}/${p.total}`);
  }
  return translate("补全深度分析", "Batch deep analysis");
}

/** Stored task data stays language-neutral; labels are recomputed when the
 * panel rerenders so switching languages also updates work already in flight. */
export function taskLabel(task: Task): string {
  const kind = taskKindOf(task);
  if (kind === "deep") {
    const subject = task.word ? `「${task.word}」` : task.cardId != null ? `#${task.cardId}` : "";
    const enSubject = task.word ? `"${task.word}"` : task.cardId != null ? `#${task.cardId}` : "";
    if (task.status === "done") return translate(`${subject}深度分析已完成`, `Deep analysis ready for ${enSubject}`.trim());
    return translate(`生成${subject}深度分析`, `Deep analysis ${enSubject}`.trim());
  }
  if (kind === "deep-batch") return deepBatchLabel(task);
  if (kind === "annotate") {
    const subject = task.expressionLabel ? `「${task.expressionLabel}」` : "";
    const enSubject = task.expressionLabel ? `"${task.expressionLabel}"` : "";
    if (task.status === "done") return translate(`${subject}补注已完成`, `Annotation ready ${enSubject}`.trim());
    return translate(`生成${subject}补注`, `Annotating ${enSubject}`.trim());
  }
  if (task.result) return cardsDoneLabel(task.result);
  if (task.wordCount != null) return translate(`生成 ${task.wordCount} 张词卡`, `Generate ${task.wordCount} cards`);
  return task.label;
}

export function taskError(task: Task): string {
  if (task.errorText) return translate(...task.errorText);
  return errorMessage(task.errorCause ?? new Error(task.error ?? ""));
}

async function finishDeepJob(task: Task, qc: QueryClient) {
  let card: Card | null = null;
  if (task.cardId != null) {
    try {
      const res = await sessionFetch(`/api/cards/${task.cardId}`, { credentials: "include" });
      if (res.ok) card = (await res.json()) as Card;
    } catch {
      // Cache invalidation below will reload the card even if this fetch fails.
    }
  }
  const stillPresent = useTaskStore.getState().tasks.some((t) => t.id === task.id && t.status === "running");
  if (!stillPresent) return;
  const word = card?.word ?? task.word;
  const label = word
    ? translate(`「${word}」深度分析已完成`, `Deep analysis ready for "${word}"`)
    : translate("深度分析已完成", "Deep analysis ready");
  updateTask(task.id, { status: "done", word, deepCard: card ?? undefined, label });
  qc.invalidateQueries({ queryKey: ["cards"] });
  if (qc !== queryClient) queryClient.invalidateQueries({ queryKey: ["cards"] });
  toast.success(label);
  const pending = deepPromises.get(task.id);
  if (pending) {
    deepPromises.delete(task.id);
    pending.resolve(card);
  }
}

function finishDeepBatchJob(task: Task, job: JobResponse) {
  const progress = (job.result as DeepBatchProgress | undefined) ?? task.batchProgress ?? { done: 0, total: 0, fail: 0 };
  const updated: Task = { ...task, status: "done", batchProgress: progress };
  const label = deepBatchLabel(updated);
  updateTask(task.id, { status: "done", batchProgress: progress, label });
  queryClient.invalidateQueries({ queryKey: ["cards"] });
  if (progress.total === 0) {
    toast.info(label);
  } else if (progress.fail > 0) {
    toast.warning(label);
  } else {
    toast.success(label);
  }
}

function finishJob(taskId: string, job: JobResponse) {
  const current = useTaskStore.getState().tasks.find((t) => t.id === taskId && t.status === "running");
  if (!current) return;
  clearPoll(taskId);
  if (job.status === "cancelled") {
    updateTask(taskId, { status: "cancelled" });
    const pending = deepPromises.get(taskId);
    if (pending) {
      deepPromises.delete(taskId);
      pending.resolve(null);
    }
    return;
  }

  if (job.status === "failed") {
    failTask(taskId, job.error || ["未知错误", "Unknown error"]);
    return;
  }

  const kind = taskKindOf(current);
  if (kind === "deep") {
    const qc = deepPromises.get(taskId)?.qc ?? queryClient;
    void finishDeepJob(current, qc);
    return;
  }
  if (kind === "deep-batch") {
    finishDeepBatchJob(current, job);
    return;
  }

  // cards job done
  const result = job.result as CardJobResult | undefined;
  if (!result) throw new Error("Missing job result");
  const doneLabel = cardsDoneLabel(result);
  updateTask(taskId, { status: "done", result, label: doneLabel });
  queryClient.invalidateQueries({ queryKey: ["cards"] });

  const existingCount = result.existing?.length ?? 0;
  const newCount = result.success.length - existingCount;
  if (existingCount > 0 && newCount === 0) {
    toast.info(doneLabel);
  } else if (result.failed.length > 0) {
    toast.warning(doneLabel);
  } else {
    toast.success(doneLabel);
  }

  // Server auto-queues deep analysis for newly created cards (deepBatchJobId).
  // Attach to that exact job id when present so progress and failures show in TaskPanel & toasts.
  if (newCount > 0 && result.deepBatchJobId) {
    useTaskStore.getState().attachDeepBatch(result.deepBatchJobId);
  }
}

async function requestCancellation(id: string, jobId: string) {
  try {
    const job = await apiPost<JobResponse>(`/api/jobs/${jobId}/cancel`, {});
    if (job.status !== "running" && job.status !== "queued") finishJob(id, job);
  } catch {
    if (useTaskStore.getState().tasks.some((t) => t.id === id && t.status === "running")) {
      toast.error(translate("未能确认取消，仍在查询任务状态", "Cancellation was not confirmed. Checking job status."));
    }
  } finally {
    updateTask(id, { cancelRequested: false });
  }
}

async function pollJob(taskId: string) {
  const task = useTaskStore.getState().tasks.find((t) => t.id === taskId);
  if (!task || task.status !== "running" || !task.jobId) {
    clearPoll(taskId);
    return;
  }

  try {
    const res = await sessionFetch(`/api/jobs/${task.jobId}`, { credentials: "include" });
    // 404 is definitive — the server has no such job and never will.
    if (res.status === 404) {
      failTask(taskId, ["任务不存在或已过期", "The task does not exist or has expired"]);
      return;
    }
    // So is 401: jobs are the admin's, and asking again without a session
    // cannot start working. The job itself carries on regardless.
    if (res.status === 401) {
      failTask(taskId, ["登录已失效，重新登录后可在词库中查看结果", "Your session has expired. Sign in again to view the results"]);
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const job = (await res.json()) as JobResponse;
    pollFailures.delete(taskId);

    if (job.status === "queued" || job.status === "running") {
      if (taskKindOf(task) === "deep-batch" && job.result && "total" in job.result) {
        updateTask(taskId, { batchProgress: job.result as DeepBatchProgress });
        queryClient.invalidateQueries({ queryKey: ["cards", "missing-deep"] });
      }
      const timer = window.setTimeout(() => pollJob(taskId), taskKindOf(task) === "deep" ? 1000 : 1800);
      pollTimers.set(taskId, timer);
      return;
    }

    clearPoll(taskId);

    finishJob(taskId, job);
  } catch {
    const failures = (pollFailures.get(taskId) ?? 0) + 1;
    if (failures >= MAX_POLL_FAILURES) {
      failTask(taskId, ["长时间无法连接服务器，请稍后在列表中查看结果", "The server has been unreachable. Check the card list later"]);
      return;
    }
    pollFailures.set(taskId, failures);
    const timer = window.setTimeout(() => pollJob(taskId), POLL_RETRY_MS);
    pollTimers.set(taskId, timer);
  }
}

function startPolling(taskId: string, jobId: string, delayMs = 800) {
  updateTask(taskId, { jobId, status: "running" });
  clearPoll(taskId);
  const timer = window.setTimeout(() => pollJob(taskId), delayMs);
  pollTimers.set(taskId, timer);
}

async function parseErrorResponse(res: Response): Promise<ApiError> {
  const body = await res.json().catch(() => ({}));
  return new ApiError(
    typeof body.error === "string" ? body.error : `HTTP ${res.status}`,
    res.status,
    typeof body.code === "string" ? body.code : undefined,
    body,
  );
}

async function writeExpressionToCache(qc: QueryClient, detail: ExpressionDetail) {
  const signedOut = !qc.getQueryState(EXPRESSIONS_KEY);
  if (signedOut) return;
  const key = [...EXPRESSIONS_KEY, detail.id];
  await qc.cancelQueries({ queryKey: key, exact: true });
  if (!qc.getQueryState(EXPRESSIONS_KEY) || qc.getQueryData<Set<number>>(DELETED_KEY)?.has(detail.id)) return;
  qc.setQueryData<ExpressionDetail>(key, (current) => (current && current.updatedAt > detail.updatedAt ? current : detail));
  void qc.invalidateQueries({ queryKey: STATS_KEY });
  await qc.invalidateQueries({ queryKey: EXPRESSIONS_KEY, exact: true });
}

function shortSnippet(text?: string): string | undefined {
  if (!text) return undefined;
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  return clean.length > 22 ? `${clean.slice(0, 22)}…` : clean;
}

export const useTaskStore = create<{
  tasks: Task[];
  submitCards: (words: string[]) => string;
  submitDeep: (cardId: number, opts?: { word?: string; force?: boolean; qc?: QueryClient }) => Promise<Card | null>;
  submitDeepBatch: () => string;
  attachDeepBatch: (jobId: string) => string;
  submitAnnotate: (
    expressionId: number,
    opts?: { label?: string; silentSuccess?: boolean; join?: boolean; qc?: QueryClient },
  ) => Promise<ExpressionDetail>;
  cancelTask: (id: string) => Promise<void> | void;
  removeTask: (id: string) => void;
  clearDone: () => void;
  reset: () => void;
}>((set, get) => ({
  tasks: [],

  submitCards(words: string[]) {
    const id = genId();
    const ac = new AbortController();
    submitControllers.set(id, ac);

    const unique = Array.from(new Map(words.map((w) => [w.toLowerCase(), w])).values());

    set((s) => ({
      tasks: [
        {
          id,
          kind: "cards",
          label: translate(`生成 ${unique.length} 张词卡`, `Generate ${unique.length} cards`),
          wordCount: unique.length,
          status: "running" as const,
          createdAt: Date.now(),
        },
        ...s.tasks,
      ],
    }));

    sessionFetch("/api/cards/generate?async=1", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ words: unique }),
      credentials: "include",
      signal: ac.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw await parseErrorResponse(res);

        const body = (await res.json()) as { jobId?: string; status?: string } | CardGenerateResult;
        if ("jobId" in body && body.jobId) {
          const task = get().tasks.find((t) => t.id === id);
          if (!task) return;
          startPolling(id, body.jobId);
          if (task.cancelRequested) await requestCancellation(id, body.jobId);
          return;
        }

        // fallback for unexpected sync response
        const completed = body as CardGenerateResult;
        finishJob(id, { id, status: "done", result: { success: completed.success.map((c) => c.id), existing: completed.existing?.map((c) => c.id), failed: completed.failed } });
      })
      .catch((err) => {
        if (err.name === "AbortError") {
          updateTask(id, { status: "cancelled" });
        } else {
          failTask(id, err instanceof Error ? err : new Error(errorMessage(err)));
        }
      })
      .finally(() => submitControllers.delete(id));

    return id;
  },

  submitDeep(cardId: number, opts?: { word?: string; force?: boolean; qc?: QueryClient }) {
    const qc = opts?.qc ?? queryClient;
    // Reuse an active deep task for the same card so reopening/clicking twice doesn't duplicate UI entries.
    const existing = get().tasks.find((t) => taskKindOf(t) === "deep" && t.cardId === cardId && t.status === "running");
    if (existing) {
      return new Promise<Card | null>((resolve, reject) => {
        const prev = deepPromises.get(existing.id);
        deepPromises.set(existing.id, {
          qc,
          resolve: (card) => { prev?.resolve(card); resolve(card); },
          reject: (err) => { prev?.reject(err); reject(err); },
        });
      });
    }

    const id = genId();
    const ac = new AbortController();
    submitControllers.set(id, ac);
    const word = opts?.word;

    set((s) => ({
      tasks: [
        {
          id,
          kind: "deep",
          cardId,
          word,
          label: word
            ? translate(`生成「${word}」深度分析`, `Deep analysis "${word}"`)
            : translate(`生成 #${cardId} 深度分析`, `Deep analysis #${cardId}`),
          status: "running" as const,
          createdAt: Date.now(),
        },
        ...s.tasks.filter((t) => !(taskKindOf(t) === "deep" && t.cardId === cardId && t.status !== "running")),
      ],
    }));

    return new Promise<Card | null>((resolve, reject) => {
      deepPromises.set(id, { resolve, reject, qc });
      const url = `/api/cards/${cardId}/deep?async=1${opts?.force ? "&force=1" : ""}`;
      sessionFetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
        credentials: "include",
        signal: ac.signal,
      })
        .then(async (res) => {
          if (!res.ok) throw await parseErrorResponse(res);
          const body = (await res.json()) as Card | { jobId: string };
          if ("jobId" in body && body.jobId) {
            const task = get().tasks.find((t) => t.id === id);
            if (!task) {
              deepPromises.delete(id);
              resolve(null);
              return;
            }
            startPolling(id, body.jobId, 200);
            if (task.cancelRequested) await requestCancellation(id, body.jobId);
            return;
          }
          const card = body as Card;
          const cardWord = card.word ?? word;
          const label = cardWord
            ? translate(`「${cardWord}」深度分析已完成`, `Deep analysis ready for "${cardWord}"`)
            : translate("深度分析已完成", "Deep analysis ready");
          updateTask(id, { status: "done", word: cardWord, deepCard: card, label });
          qc.invalidateQueries({ queryKey: ["cards"] });
          if (qc !== queryClient) queryClient.invalidateQueries({ queryKey: ["cards"] });
          deepPromises.delete(id);
          resolve(card);
        })
        .catch((err) => {
          if (err.name === "AbortError") {
            updateTask(id, { status: "cancelled" });
            deepPromises.delete(id);
            resolve(null);
          } else {
            failTask(id, err instanceof Error ? err : new Error(errorMessage(err)));
          }
        })
        .finally(() => submitControllers.delete(id));
    });
  },

  submitDeepBatch() {
    const existing = get().tasks.find((t) => taskKindOf(t) === "deep-batch" && t.status === "running");
    if (existing) return existing.id;

    const id = genId();
    const ac = new AbortController();
    submitControllers.set(id, ac);

    set((s) => ({
      tasks: [
        {
          id,
          kind: "deep-batch",
          label: translate("补全深度分析", "Batch deep analysis"),
          status: "running" as const,
          createdAt: Date.now(),
        },
        ...s.tasks.filter((t) => !(taskKindOf(t) === "deep-batch" && t.status !== "running")),
      ],
    }));

    sessionFetch("/api/cards/deep-batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
      credentials: "include",
      signal: ac.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw await parseErrorResponse(res);
        const body = (await res.json()) as { jobId?: string };
        queryClient.invalidateQueries({ queryKey: ["cards", "missing-deep"] });
        if (body.jobId) {
          const task = get().tasks.find((t) => t.id === id);
          if (!task) return;
          startPolling(id, body.jobId);
          if (task.cancelRequested) await requestCancellation(id, body.jobId);
          return;
        }
        updateTask(id, { status: "done" });
      })
      .catch((err) => {
        if (err.name === "AbortError") {
          updateTask(id, { status: "cancelled" });
        } else {
          failTask(id, err instanceof Error ? err : new Error(errorMessage(err)));
        }
      })
      .finally(() => submitControllers.delete(id));

    return id;
  },

  attachDeepBatch(jobId: string) {
    const existing = get().tasks.find((t) => taskKindOf(t) === "deep-batch" && t.status === "running");
    if (existing) {
      if (!existing.jobId) startPolling(existing.id, jobId);
      return existing.id;
    }
    const id = genId();
    set((s) => ({
      tasks: [
        {
          id,
          kind: "deep-batch",
          jobId,
          label: translate("补全深度分析", "Batch deep analysis"),
          status: "running" as const,
          createdAt: Date.now(),
        },
        ...s.tasks.filter((t) => !(taskKindOf(t) === "deep-batch" && t.status !== "running")),
      ],
    }));
    startPolling(id, jobId);
    return id;
  },

  submitAnnotate(expressionId: number, opts?: { label?: string; silentSuccess?: boolean; join?: boolean; qc?: QueryClient }) {
    const inFlight = annotatePromises.get(expressionId);
    if (inFlight) return inFlight;

    const qc = opts?.qc ?? queryClient;
    const id = genId();
    const ac = new AbortController();
    submitControllers.set(id, ac);
    const snippet = shortSnippet(opts?.label);

    set((s) => ({
      tasks: [
        {
          id,
          kind: "annotate",
          expressionId,
          expressionLabel: snippet,
          label: snippet
            ? translate(`生成「${snippet}」补注`, `Annotating "${snippet}"`)
            : translate("生成补注", "Annotating expression"),
          status: "running" as const,
          createdAt: Date.now(),
        },
        ...s.tasks.filter((t) => !(taskKindOf(t) === "annotate" && t.expressionId === expressionId && t.status !== "running")),
      ],
    }));

    const url = `/api/expressions/${expressionId}/annotate${opts?.join ? "?join=1" : ""}`;
    const promise = sessionFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
      credentials: "include",
      signal: ac.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw await parseErrorResponse(res);
        const detail = (await res.json()) as ExpressionDetail;
        await writeExpressionToCache(qc, detail);
        if (qc !== queryClient) await writeExpressionToCache(queryClient, detail);

        const stillPresent = get().tasks.some((t) => t.id === id && t.status === "running");
        if (stillPresent) {
          const finalSnippet = snippet ?? shortSnippet(detail.focus || detail.text);
          const doneLabel = finalSnippet
            ? translate(`「${finalSnippet}」补注已完成`, `Annotation ready for "${finalSnippet}"`)
            : translate("补注已完成", "Annotation ready");
          updateTask(id, { status: "done", expressionLabel: finalSnippet, label: doneLabel });
          if (!opts?.silentSuccess) toast.success(doneLabel);
        }
        return detail;
      })
      .catch((err) => {
        if (err.name === "AbortError") {
          updateTask(id, { status: "cancelled" });
        } else {
          failTask(id, err instanceof Error ? err : new Error(errorMessage(err)));
        }
        throw err;
      })
      .finally(() => {
        submitControllers.delete(id);
        if (annotatePromises.get(expressionId) === promise) annotatePromises.delete(expressionId);
      });

    annotatePromises.set(expressionId, promise);
    return promise;
  },

  async cancelTask(id: string) {
    const task = get().tasks.find((t) => t.id === id);
    if (!task || task.status !== "running" || task.cancelRequested) return;
    updateTask(id, { cancelRequested: true });
    // Annotation requests don't have a server job row; abort the HTTP request directly.
    if (taskKindOf(task) === "annotate") {
      submitControllers.get(id)?.abort();
      updateTask(id, { cancelRequested: false, status: "cancelled" });
      return;
    }
    // A submitted job can already exist before its response arrives.
    if (task.jobId) await requestCancellation(id, task.jobId);
  },

  removeTask(id: string) {
    clearPoll(id);
    const submitController = submitControllers.get(id);
    if (submitController) submitController.abort();
    submitControllers.delete(id);
    const pending = deepPromises.get(id);
    if (pending) {
      deepPromises.delete(id);
      pending.resolve(null);
    }
    set((s) => ({ tasks: s.tasks.filter((t) => t.id !== id) }));
  },

  clearDone() {
    set((s) => ({
      tasks: s.tasks.filter((t) => t.status === "running"),
    }));
  },

  // Sign-out: the tasks were the admin's, and following them needs the session
  // that just ended. The jobs themselves are left to finish on the server.
  reset() {
    for (const id of [...pollTimers.keys()]) clearPoll(id);
    for (const controller of submitControllers.values()) controller.abort();
    submitControllers.clear();
    for (const pending of deepPromises.values()) pending.resolve(null);
    deepPromises.clear();
    annotatePromises.clear();
    set({ tasks: [] });
  },
}));
