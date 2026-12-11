import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/client/lib/api";
import type { Card, CardSummary } from "@/shared/types";

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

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

export function useGenerateDeep() {
  const qc = useQueryClient();
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [isCancelling, setIsCancelling] = useState(false);
  const activeJobIdRef = useRef<string | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const cancelledByUserRef = useRef(false);

  useEffect(() => () => {
    pollAbortRef.current?.abort();
  }, []);

  const mutation = useMutation({
    mutationFn: async (cardId: number): Promise<Card | null> => {
      cancelledByUserRef.current = false;
      const pollAbort = new AbortController();
      pollAbortRef.current = pollAbort;
      try {
        const result = await apiPost<Card | { jobId: string }>(`/api/cards/${cardId}/deep?async=1`, {});
        if (!("jobId" in result)) return result;
        activeJobIdRef.current = result.jobId;
        setActiveJobId(result.jobId);
        for (;;) {
          if (pollAbort.signal.aborted) return null;
          const job = await apiFetch<{ status: string; error?: string }>(`/api/jobs/${result.jobId}`);
          if (job.status === "done") return apiFetch<Card>(`/api/cards/${cardId}`);
          if (job.status === "cancelled" && cancelledByUserRef.current) return null;
          if (job.status === "failed" || job.status === "cancelled") {
            throw new Error(job.error || "Generation stopped");
          }
          await sleep(1000, pollAbort.signal);
        }
      } finally {
        if (pollAbortRef.current === pollAbort) pollAbortRef.current = null;
        activeJobIdRef.current = null;
        setActiveJobId(null);
        setIsCancelling(false);
      }
    },
    // Both the open detail and the count of cards awaiting analysis change.
    onSuccess: (card) => {
      if (card) qc.invalidateQueries({ queryKey: ["cards"] });
    },
  });

  const cancel = useCallback(async () => {
    const jobId = activeJobIdRef.current;
    if (!jobId) return;
    cancelledByUserRef.current = true;
    setIsCancelling(true);
    try {
      const res = await apiPost<{ status?: string }>(`/api/jobs/${jobId}/cancel`, {});
      if (res?.status === "done") {
        cancelledByUserRef.current = false;
        qc.invalidateQueries({ queryKey: ["cards"] });
      }
    } catch {
      // If the cancel call fails, wake the poll loop so it observes the real job status.
    } finally {
      pollAbortRef.current?.abort();
    }
  }, [qc]);

  return {
    ...mutation,
    cancel,
    canCancel: activeJobId !== null,
    isCancelling,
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
