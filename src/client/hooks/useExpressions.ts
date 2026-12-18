import { useCallback, useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ApiError, apiFetch, apiResponse } from "@/client/lib/api";
import { useTaskStore } from "@/client/store/tasks";
import { readSSE } from "@/shared/sse";
import type {
  AttemptRequest, AttemptResponse, BatchStatusRequest, BatchStatusResponse, CaptureRequest, EncounterRequest, ExpressionDetail, ExpressionListResponse, ExpressionPatch,
  OverturnRequest, PassageNoteChange, PickResponse, PracticeRequest, PracticeResponse, SceneResponse, StatsResponse,
  TalkFocusExpression, TalkFocusRequest, TalkListResponse, TalkRequest, TalkReview, TalkThreadResponse, TalkTurn,
  TryResponse,
} from "@/shared/expressions";

// Private data. Every key starts with this prefix, and signing out drops the
// whole cache (useLogout), so nothing under it outlives the session.
export const EXPRESSIONS_KEY = ["expressions"] as const;
const STATS_KEY = [...EXPRESSIONS_KEY, "stats"] as const;
const DELETED_KEY = [...EXPRESSIONS_KEY, "deleted"] as const;

// The open page holds the list in the cache, so a missing list means the cache
// was dropped. What is still on its way then must not put an entry back.
const signedOut = (qc: QueryClient) => !qc.getQueryState(EXPRESSIONS_KEY);

// An answer from the server is final (401, or 503 while AUTH_TOKEN is unset);
// only a request that got none is worth repeating.
const retry = (failures: number, error: Error) => failures < 1 && !(error instanceof ApiError);

const read = <T>(path: string) => apiFetch<T>(`/api/expressions${path}`);
const fetchDetail = (id: number) => read<ExpressionDetail>(`/${id}`);

const send = <T = ExpressionDetail>(method: string, path: string, body: unknown = {}) =>
  apiFetch<T>(`/api/expressions${path}`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** Admin-only on the server, so only ask when there is an admin to ask for. */
export function useExpressions(enabled: boolean) {
  return useQuery({ queryKey: EXPRESSIONS_KEY, queryFn: () => read<ExpressionListResponse>(""), enabled, retry });
}

export function useExpression(id: number | null) {
  return useQuery({ queryKey: [...EXPRESSIONS_KEY, id], queryFn: () => fetchDetail(id!), enabled: id !== null, retry });
}

/** The numbers on the page: how many entries were produced, and the two day counts. */
export function useStats(enabled: boolean) {
  return useQuery({ queryKey: STATS_KEY, queryFn: () => read<StatsResponse>("/stats"), enabled, retry });
}

/** The second hint in 试一条: where the entry was met, with its focus blanked out. Reading it writes nothing. */
export function useScene(id: number, enabled: boolean) {
  return useQuery({ queryKey: [...EXPRESSIONS_KEY, id, "scene"], queryFn: () => read<SceneResponse>(`/${id}/scene`), enabled, retry });
}

function useWrite<V>(request: (vars: V) => Promise<ExpressionDetail>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: request,
    // Every write answers with the entry as it now is: keep that, and reload
    // only the list and the numbers.
    onSuccess: async (detail) => {
      const key = [...EXPRESSIONS_KEY, detail.id];
      // A read started before the save (including a gloss poll) may still
      // contain the old annotations or the English of a now-masked entry.
      await qc.cancelQueries({ queryKey: key, exact: true });
      if (signedOut(qc) || qc.getQueryData<Set<number>>(DELETED_KEY)?.has(detail.id)) return;
      qc.setQueryData<ExpressionDetail>(key, (current) => current && current.updatedAt > detail.updatedAt ? current : detail);
      void qc.invalidateQueries({ queryKey: STATS_KEY });
      return qc.invalidateQueries({ queryKey: EXPRESSIONS_KEY, exact: true });
    },
  });
}

export const useCapture = () => useWrite((body: CaptureRequest) => send("POST", "", body));
export const useMetAgain = () =>
  useWrite(({ id, ...body }: EncounterRequest & { id: number }) => send("POST", `/${id}/encounters`, body));
export const usePatchExpression = () =>
  useWrite(({ id, ...patch }: ExpressionPatch & { id: number }) => send("PATCH", `/${id}`, patch));
export const useBatchStatus = () =>
  useAct((body: BatchStatusRequest) => send<BatchStatusResponse>("POST", "/batch-status", body));
export const useWritePassageNote = () =>
  useWrite(({ id, ...change }: PassageNoteChange & { id: number }) => send("PATCH", `/${id}/passage-notes`, change));

export function useAnnotate(expressionId?: number, label?: string) {
  const qc = useQueryClient();
  // Task state lives in useTaskStore so closing the dialog or switching entries
  // never kills the pending status or drops the failure toast.
  const task = useTaskStore((s) =>
    expressionId != null
      ? s.tasks.find((t) => t.kind === "annotate" && t.expressionId === expressionId)
      : s.tasks.find((t) => t.kind === "annotate" && t.status === "running"),
  );

  const mutateAsync = useCallback(
    (id: number, opts?: { label?: string; silentSuccess?: boolean }) =>
      useTaskStore.getState().submitAnnotate(id, {
        label: opts?.label ?? (id === expressionId ? label : undefined),
        silentSuccess: opts?.silentSuccess,
        qc,
      }),
    [expressionId, label, qc],
  );

  const mutate = useCallback(
    (
      id: number,
      callbacks?: {
        label?: string;
        silentSuccess?: boolean;
        onSuccess?: (detail: ExpressionDetail) => void;
        onError?: (err: Error) => void;
        onSettled?: () => void;
      },
    ) => {
      void mutateAsync(id, { label: callbacks?.label, silentSuccess: callbacks?.silentSuccess }).then(
        (detail) => {
          callbacks?.onSuccess?.(detail);
          callbacks?.onSettled?.();
        },
        (err) => {
          callbacks?.onError?.(err instanceof Error ? err : new Error(String(err)));
          callbacks?.onSettled?.();
        },
      );
    },
    [mutateAsync],
  );

  const isPending = task?.status === "running";
  const isError = task?.status === "failed";
  const error = isError ? (task.errorCause ?? new Error(task.error ?? "Annotation failed")) : null;

  return {
    mutate,
    mutateAsync,
    isPending,
    isError,
    error,
  };
}

export function useDeleteExpression() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => send<void>("DELETE", `/${id}`),
    gcTime: 0,
    onSuccess: async (_, id) => {
      if (signedOut(qc)) return;
      // A list read or annotation already in flight must not restore the entry
      // after deletion. The id-only markers are cleared with the private cache.
      qc.setQueryData<Set<number>>(DELETED_KEY, (ids) => new Set([...(ids ?? []), id]));
      await qc.cancelQueries({ queryKey: EXPRESSIONS_KEY });
      if (signedOut(qc)) return;
      qc.removeQueries({ queryKey: [...EXPRESSIONS_KEY, id] });
      qc.setQueryData<ExpressionListResponse>(EXPRESSIONS_KEY, (list) => list && ({ ...list, expressions: list.expressions.filter((entry) => entry.id !== id) }));
      void qc.invalidateQueries({ queryKey: EXPRESSIONS_KEY, predicate: (query) => query.queryKey[1] !== id && query.queryKey[2] !== "scene" });
    },
  });
}

/**
 * An attempt, a micro-output practice, a turn of 对谈, or a thread action.
 * The answer goes to the caller, and since each of them writes to timelines or
 * conversation state, whatever is on screen of the library is invalidated
 * (except scenes in 试一条, which only reflect where an entry was first met).
 */
function useAct<V, R>(request: (vars: V) => Promise<R>) {
  const qc = useQueryClient();
  // Not waited for: the caller gets its answer before the lists have reloaded.
  // After signing out there is nothing left to reload, so no guard is needed.
  const reload = () => void qc.invalidateQueries({ queryKey: EXPRESSIONS_KEY, predicate: (q) => q.queryKey[2] !== "scene" });
  return useMutation({ mutationFn: request, gcTime: 0, onSuccess: reload });
}

export const useAttempt = () =>
  useAct(({ id, ...body }: AttemptRequest & { id: number }) => send<AttemptResponse>("POST", `/${id}/attempts`, body));
/** Asks again for a judgement that did not come back; it lands on the same row. */
export const useJudge = () => useAct((encounterId: number) => send<AttemptResponse>("POST", `/attempts/${encounterId}/judge`));
export const useOverturn = () =>
  useAct(({ encounterId, outcome }: OverturnRequest & { encounterId: number }) =>
    send<AttemptResponse>("POST", `/attempts/${encounterId}/overturn`, { outcome }));
/** Micro-output: weave 1–3 due expressions into a short cohesive paragraph. */
export const usePractice = () =>
  useAct((body: PracticeRequest) => send<PracticeResponse>("POST", "/practice", body));
export function useTalk(onDelta?: (text: string) => void) {
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  return useAct(async (body: TalkRequest) => {
    if (!onDelta) return send<TalkTurn>("POST", "/talk", body);
    const controller = new AbortController();
    active.current = controller;
    try {
      const res = await apiResponse("/api/expressions/talk", {
        method: "POST", signal: controller.signal,
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" }, body: JSON.stringify(body),
      });
      if (!res.headers.get("content-type")?.includes("text/event-stream")) return await res.json() as TalkTurn;
      if (!res.body) throw new ApiError("Reply stream missing", 0);
      for await (const event of readSSE(res.body)) {
        const data = JSON.parse(event.data) as { text?: string; turn?: TalkTurn; error?: string; code?: string };
        if (event.event === "delta" && typeof data.text === "string") onDelta(data.text);
        if (event.event === "done" && data.turn) return data.turn;
        if (event.event === "error") {
          const status = data.code === "NOT_FOUND" ? 404 : data.code === "STREAM_FAILED" ? 0 : 502;
          throw new ApiError(data.error ?? "Reply failed", status, data.code, data);
        }
      }
      throw new ApiError("Reply stream interrupted", 0);
    } finally {
      if (active.current === controller) active.current = null;
    }
  });
}

/** On-demand turn breakdown (phrasing notes, rewrites, fresh suggestions). */
export const useCoachTurn = () => useAct((id: number) => send<TalkTurn>("POST", `/talk/turn/${id}/coach`));
/** Updates the 0–3 active focus expressions carried by an existing thread. */
export const useUpdateThreadFocus = () =>
  useAct(({ thread, focusIds }: TalkFocusRequest & { thread: number }) =>
    send<{ focus: TalkFocusExpression[] }>("PATCH", `/talk/${thread}/focus`, { focusIds }));
/** Generates or refreshes the end-of-thread review summary, gaps, takeaways, and memo suggestion. */
export const useReviewThread = () =>
  useAct((thread: number) => send<{ review: TalkReview }>("POST", `/talk/${thread}/review`));
/** Forgets a conversation: its turns, not what they left on the timelines. */
export const useDropThread = () => useAct((thread: number) => send<unknown>("DELETE", `/talk/${thread}`));

/** The conversations of 对谈, latest first. Titles only, each as the library stands now. */
export function useTalkThreads(enabled: boolean) {
  return useQuery({ queryKey: [...EXPRESSIONS_KEY, "talk"], queryFn: () => read<TalkListResponse>("/talk"), enabled, retry });
}

// Asked for by hand, held by whoever asked, never in the query cache. 帮我挑
// writes nothing. 试一条 must not change under a sentence being typed, which a
// query reloading itself after every write would do; nor may the turns of a
// conversation, where the answer to a message shows more than a later read does.
export const usePick = () => useMutation({ mutationFn: (text: string) => send<PickResponse>("POST", "/pick", { text }), gcTime: 0 });
export const useTalkThread = () => useMutation({ mutationFn: (thread: number) => read<TalkThreadResponse>(`/talk/${thread}`), gcTime: 0 });
/** At most three entries that are due; `exclude` is the ids already on screen (ids are not private text). */
export const useTry = () =>
  useMutation({ mutationFn: (exclude: number[]) => read<TryResponse>(`/try${exclude.length ? `?exclude=${exclude.join(",")}` : ""}`), gcTime: 0 });

/**
 * Tracks expression annotations in the global task store. Attaching via
 * POST /:id/annotate joins the server's in-flight background annotation
 * without duplicating the model call, keeps status alive across dialog close
 * and navigation, and always surfaces a toast if annotation fails.
 */
export function useGlossWatch() {
  const qc = useQueryClient();
  const runningIds = useTaskStore((s) => {
    let ids = "";
    for (const t of s.tasks) {
      if (t.kind === "annotate" && t.status === "running" && t.expressionId != null) {
        ids += `${t.expressionId},`;
      }
    }
    return ids;
  });
  const watching = new Set(runningIds ? runningIds.slice(0, -1).split(",").map(Number) : []);
  const watch = useCallback(
    (id: number, label?: string) => {
      const cached = qc.getQueryData<ExpressionDetail>([...EXPRESSIONS_KEY, id]);
      const resolvedLabel = label ?? (cached ? (cached.focus || cached.text) : undefined);
      void useTaskStore.getState().submitAnnotate(id, { label: resolvedLabel, silentSuccess: true, join: true, qc }).catch(() => {
        // Failure is already recorded on the task and toasted by useTaskStore.
      });
    },
    [qc],
  );
  return [watching, watch] as const;
}
