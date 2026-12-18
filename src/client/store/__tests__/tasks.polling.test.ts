// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

import { toast } from "sonner";
import { taskError, useTaskStore } from "../tasks";
import { useAppStore } from "..";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

/** Answers the submit with a job id, then every poll with `pollResponse()`. */
function stubServer(pollResponse: () => Response | Promise<Response>) {
  const polls = vi.fn(pollResponse);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.startsWith("/api/cards/generate")) return json({ jobId: "job-1", status: "queued" }, 202);
      if (url === "/api/jobs/job-1") return polls();
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
  return polls;
}

const task = (id: string) => useTaskStore.getState().tasks.find((t) => t.id === id)!;

beforeEach(() => {
  useAppStore.setState({ uiLanguage: "zh-CN" });
  vi.useFakeTimers();
  vi.mocked(toast.error).mockClear();
  useTaskStore.setState({ tasks: [] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("job polling", () => {
  it("keeps polling through a transient server error and completes", async () => {
    let n = 0;
    stubServer(() => (++n === 1 ? json({ error: "bad gateway" }, 502) : json({ id: "job-1", type: "cards", status: "done", result: { success: [], failed: [] } })));
    const id = useTaskStore.getState().submitCards(["anchor"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(task(id).status).toBe("done");
  });

  // The server forgets nothing on its own, so 404 means the job is gone for
  // good (wrong DB, pruned row). Retrying it every 2.5s forever helps nobody.
  it("stops and reports failure when the server no longer knows the job", async () => {
    const polls = stubServer(() => json({ error: "Job not found", code: "NOT_FOUND" }, 404));
    const id = useTaskStore.getState().submitCards(["anchor"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(task(id).status).toBe("failed");
    const settled = polls.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(polls.mock.calls.length).toBe(settled);
  });

  // So is 401. Jobs are the admin's: once the session is gone every poll is
  // refused, and five minutes of retrying would only delay saying so.
  it("stops at the first poll the server refuses for want of a session", async () => {
    const polls = stubServer(() => json({ error: "Unauthorized", code: "AUTH_REQUIRED" }, 401));
    const id = useTaskStore.getState().submitCards(["anchor"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(task(id).status).toBe("failed");
    expect(task(id).error).toMatch(/登录/);
    useAppStore.getState().setUiLanguage("en");
    expect(taskError(task(id))).toBe("Your session has expired. Sign in again to view the results");
    expect(polls).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(polls).toHaveBeenCalledTimes(1);
  });

  it("gives up after the server has been unreachable for a sustained stretch", async () => {
    const polls = stubServer(() => {
      throw new TypeError("Failed to fetch");
    });
    const id = useTaskStore.getState().submitCards(["anchor"]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(task(id).status).toBe("failed");
    const settled = polls.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(polls.mock.calls.length).toBe(settled);
  });
});

it("waits for a job id and an acknowledged cancellation before showing cancelled", async () => {
  let accept!: (response: Response) => void;
  let cancelled!: (response: Response) => void;
  const network = vi.fn((url: string) => new Promise<Response>((resolve) => {
    if (url.includes("/generate")) accept = resolve;
    if (url.endsWith("/cancel")) cancelled = resolve;
  }));
  vi.stubGlobal("fetch", network);
  const { submitCards, cancelTask } = useTaskStore.getState();
  const id = submitCards(["anchor"]);
  await cancelTask(id);
  expect(task(id)).toMatchObject({ status: "running", cancelRequested: true });
  accept(json({ jobId: "delayed" }, 202));
  await vi.advanceTimersByTimeAsync(0);
  expect(network.mock.calls.at(-1)?.[0]).toBe("/api/jobs/delayed/cancel");
  expect(task(id).status).toBe("running");
  cancelled(json({ id: "delayed", status: "cancelled" }));
  await vi.advanceTimersByTimeAsync(0);
  expect(task(id).status).toBe("cancelled");
});

it("continues polling when the server cannot confirm cancellation", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("/generate") ? json({ jobId: "in-flight" }, 202)
    : url.endsWith("/cancel") ? json({}, 503) : json({ status: "done", result: { success: [7], existing: [], failed: [] } })));
  const id = useTaskStore.getState().submitCards(["anchor"]);
  await vi.advanceTimersByTimeAsync(0);
  await useTaskStore.getState().cancelTask(id);
  expect(task(id).status).toBe("running");
  await vi.advanceTimersByTimeAsync(1000);
  expect(task(id)).toMatchObject({ status: "done", result: { success: [7] } });
});

it("uses the current language for submission failures and retranslates the stored error", async () => {
  useAppStore.getState().setUiLanguage("en");
  vi.stubGlobal("fetch", vi.fn(async () => json({ error: "Unauthorized", code: "AUTH_REQUIRED" }, 401)));
  const id = useTaskStore.getState().submitCards(["anchor"]);
  await vi.advanceTimersByTimeAsync(1_000);

  expect(task(id).status).toBe("failed");
  expect(toast.error).toHaveBeenCalledWith("Card generation failed: Please sign in as an administrator.");
  expect(taskError(task(id))).toBe("Please sign in as an administrator.");
  useAppStore.getState().setUiLanguage("zh-CN");
  expect(taskError(task(id))).toBe("请先登录管理员账号。");
});

// Signing out empties the list: the tasks were the admin's, and following
// them takes the session that has just ended.
describe("reset at sign-out", () => {
  it("drops the tasks and stops following them", async () => {
    const polls = stubServer(() => json({ id: "job-1", type: "cards", status: "running" }));
    useTaskStore.getState().submitCards(["anchor"]);
    await vi.advanceTimersByTimeAsync(5_000);
    const before = polls.mock.calls.length;
    expect(before).toBeGreaterThan(0);

    useTaskStore.getState().reset();
    expect(useTaskStore.getState().tasks).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(polls.mock.calls.length).toBe(before);
    expect(toast.error).not.toHaveBeenCalled();
  });

  // The poll that was already on its way comes back 401. There is no task
  // left to mark as failed, and nobody to tell.
  it("reports no failure for a poll that was in flight", async () => {
    let answer!: (res: Response) => void;
    const polls = stubServer(() => new Promise<Response>((resolve) => (answer = resolve)));
    useTaskStore.getState().submitCards(["anchor"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(polls).toHaveBeenCalledTimes(1);

    useTaskStore.getState().reset();
    answer(json({ error: "Unauthorized", code: "AUTH_REQUIRED" }, 401));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(useTaskStore.getState().tasks).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
    expect(polls).toHaveBeenCalledTimes(1);
  });

  it("abandons a submission the server has not answered yet", async () => {
    let aborted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            });
          }),
      ),
    );
    useTaskStore.getState().submitCards(["anchor"]);
    useTaskStore.getState().reset();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(aborted).toBe(true);
    expect(useTaskStore.getState().tasks).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe("persistent deep analysis and annotation tasks", () => {
  it("tracks deep analysis globally, polls to completion, and reports failure via toast", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/cards/42/deep?async=1") return json({ jobId: "deep-42" }, 202);
        if (url === "/api/jobs/deep-42") return json({ id: "deep-42", status: "failed", error: "timeout after 45000ms" });
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    const pending = useTaskStore.getState().submitDeep(42, { word: "dignity" }).catch((err) => err);
    await vi.advanceTimersByTimeAsync(1_000);
    const err = await pending;
    expect(err).toBeInstanceOf(Error);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("dignity"));
    expect(useTaskStore.getState().tasks[0]).toMatchObject({ kind: "deep", cardId: 42, status: "failed" });
  });

  it("auto-attaches to deepBatchJobId when card generation creates new cards", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/cards/generate?async=1") return json({ jobId: "cards-1" }, 202);
        if (url === "/api/jobs/cards-1") {
          return json({ id: "cards-1", status: "done", result: { success: [10], existing: [], failed: [], deepBatchJobId: "batch-1" } });
        }
        if (url === "/api/jobs/batch-1") {
          return json({ id: "batch-1", status: "done", result: { done: 1, total: 1, fail: 0 } });
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    useTaskStore.getState().submitCards(["dignity"]);
    await vi.advanceTimersByTimeAsync(5_000);
    const batch = useTaskStore.getState().tasks.find((t) => t.kind === "deep-batch");
    expect(batch).toMatchObject({ jobId: "batch-1", status: "done", batchProgress: { done: 1, total: 1, fail: 0 } });
  });

  it("toasts expression annotation failures even when no component is listening", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/expressions/51/annotate?join=1") {
          return json({ error: "Annotation failed", code: "ANNOTATE_FAILED", reason: "timeout" }, 502);
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    const err = await useTaskStore
      .getState()
      .submitAnnotate(51, { label: "put energy into", join: true })
      .catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("超时"));
    expect(useTaskStore.getState().tasks[0]).toMatchObject({ kind: "annotate", expressionId: 51, status: "failed" });
  });
});
