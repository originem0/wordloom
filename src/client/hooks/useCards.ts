import { useCallback, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/client/lib/api";
import { useTaskStore } from "@/client/store/tasks";
import type { Card, CardSummary } from "@/shared/types";

export function useCards(
  params: { search?: string; cefr?: string; page?: number; limit?: number },
  { enabled = true }: { enabled?: boolean } = {},
) {
  return useQuery({
    queryKey: ["cards", params],
    networkMode: "offlineFirst",
    queryFn: () => {
      const sp = new URLSearchParams();
      if (params.search) sp.set("search", params.search);
      if (params.cefr) sp.set("cefr", params.cefr);
      if (params.page) sp.set("page", String(params.page));
      if (params.limit) sp.set("limit", String(params.limit));
      return apiFetch<{ cards: CardSummary[]; total: number; page: number; limit: number }>(`/api/cards?${sp}`);
    },
    placeholderData: (prev) => prev,
    enabled,
  });
}

export function useExtractWords() {
  return useMutation({
    mutationFn: (text: string) =>
      apiPost<{ words: string[] }>("/api/cards/extract", { text }),
  });
}

/** Older cached lists can seed the full card. Current summaries need a detail request. */
export function useCard(id: number | null, initialData?: Card) {
  return useQuery({
    queryKey: ["cards", "detail", id],
    networkMode: "offlineFirst",
    queryFn: () => apiFetch<Card>(`/api/cards/${id}`),
    enabled: id !== null,
    initialData,
  });
}

export function useGenerateDeep(cardId?: number, word?: string) {
  const qc = useQueryClient();
  const [lastId, setLastId] = useState<number | undefined>(cardId);
  const effectiveId = cardId ?? lastId;

  // Task state lives in useTaskStore so closing the dialog or switching cards
  // never aborts polling or swallows completion/failure toasts.
  const task = useTaskStore((s) =>
    effectiveId != null
      ? s.tasks.find((t) => t.kind === "deep" && t.cardId === effectiveId)
      : undefined,
  );

  const mutate = useCallback(
    (targetId: number, opts?: { force?: boolean; word?: string }) => {
      setLastId(targetId);
      void useTaskStore.getState().submitDeep(targetId, {
        word: opts?.word ?? (targetId === cardId ? word : undefined),
        force: opts?.force,
        qc,
      }).catch(() => {
        // Error is already stored on the task and toasted by useTaskStore.
      });
    },
    [cardId, word, qc],
  );

  const mutateAsync = useCallback(
    (targetId: number, opts?: { force?: boolean; word?: string }) => {
      setLastId(targetId);
      return useTaskStore.getState().submitDeep(targetId, {
        word: opts?.word ?? (targetId === cardId ? word : undefined),
        force: opts?.force,
        qc,
      });
    },
    [cardId, word, qc],
  );

  const cancel = useCallback(async () => {
    if (!task || task.status !== "running") return;
    await useTaskStore.getState().cancelTask(task.id);
  }, [task]);

  const isPending = task?.status === "running";
  const isError = task?.status === "failed";
  const isSuccess = task?.status === "done";
  const error = isError ? (task.errorCause ?? new Error(task.error ?? "Generation failed")) : null;

  return {
    mutate,
    mutateAsync,
    isPending,
    isError,
    isSuccess,
    error,
    data: task?.deepCard ?? null,
    cancel,
    canCancel: Boolean(isPending && task?.jobId),
    isCancelling: Boolean(task?.cancelRequested),
  };
}

/** Admin-only on the server, so only ask when there is an admin to ask for. */
export function useMissingDeep(enabled: boolean) {
  return useQuery({
    queryKey: ["cards", "missing-deep"],
    queryFn: () => apiFetch<{ cards: Array<{ id: number; word: string }>; total: number; batch?: { id: string; status: string; progress: { done: number; total: number; fail: number } | null } }>("/api/cards/missing-deep"),
    refetchInterval: (query) => ["running","queued"].includes(query.state.data?.batch?.status ?? "") ? 1500 : false,
    enabled,
  });
}

export function useDeleteCard() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (cardId: number) =>
      apiFetch(`/api/cards/${cardId}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["cards"] }),
  });
}
