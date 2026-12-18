// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import type { ExpressionSummary, TalkFocusExpression, TalkReview, TalkThread, TalkTurn } from "@/shared/expressions";
import { TalkPage } from "../TalkPage";
import { useOpenThread } from "../shared";
import { useAppStore } from "@/client/store";

useAppStore.persist.setOptions({
  storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
});

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

const turnOf = (id: number, thread: number, said: string, createdAt = thread): TalkTurn => ({
  id,
  thread,
  createdAt,
  said,
  reply: `reply to ${said}`,
  coached: false,
  fix: null,
  rewrites: [],
  fresh: [],
  usedExpressions: [],
});

const D20 = new Date(2026, 10, 20, 9).getTime();
const D24 = new Date(2026, 10, 24, 9).getTime();
const OLD = [turnOf(1, D20, "old question"), turnOf(2, D20, "old follow-up", D20 + 60_000)];
const LATEST = [turnOf(3, D24, "latest question"), turnOf(4, D24, "latest follow-up", D24 + 60_000)];

type Next = { hold?: Promise<void>; status?: number; body?: unknown; raw?: string; lost?: true; stream?: ReadableStream<Uint8Array> };

let server: {
  authenticated: boolean;
  configured: boolean;
  turns: TalkTurn[];
  expressions: ExpressionSummary[];
  focusByThread: Record<number, TalkFocusExpression[]>;
  reviewByThread: Record<number, TalkReview>;
  settings: Record<string, string>;
  next: Next[];
  failReads: number;
};
let requests: Array<{ method: string; url: string; body: Record<string, unknown> | null }>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const gone = () => json({ error: "Conversation not found", code: "NOT_FOUND" }, 404);

function threads(): TalkThread[] {
  const ids = [...new Set(server.turns.map((t) => t.thread))];
  return ids
    .map((thread) => {
      const own = server.turns.filter((t) => t.thread === thread);
      return {
        thread,
        title: own[0].said,
        turns: own.length,
        updatedAt: own[own.length - 1].createdAt,
        focusCount: server.focusByThread[thread]?.length ?? 0,
        reviewedAt: server.reviewByThread[thread]?.reviewedAt ?? null,
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

async function answer(method: string, url: string, body: Record<string, unknown> | null): Promise<Response> {
  if (url === "/api/auth/me") return json({ authenticated: server.authenticated });
  if (url === "/api/settings") {
    if (method === "PUT" && body?.key) {
      server.settings[String(body.key)] = String(body.value ?? "");
      return json({ ok: true, revision: "rev-2" });
    }
    return json(server.settings);
  }
  if (!server.configured) return json({ error: "Set AUTH_TOKEN to use private routes", code: "AUTH_NOT_CONFIGURED" }, 503);
  if (url === "/api/expressions" && method === "GET") return json({ expressions: server.expressions });
  if (url === "/api/expressions" && method === "POST") return json({ id: 999 }, 201);

  const focusMatch = /^\/api\/expressions\/talk\/(\d+)\/focus$/.exec(url);
  if (focusMatch && method === "PATCH") {
    const tid = Number(focusMatch[1]);
    const ids = (body?.focusIds as number[]) ?? [];
    const focus = ids
      .map((id) => server.expressions.find((e) => e.id === id))
      .filter((e): e is ExpressionSummary => !!e)
      .map((e) => ({ id: e.id, text: e.text, focus: e.focus, intent: e.intent, aiIntent: e.aiIntent, gloss: null, level: e.level, usedInThread: false }));
    server.focusByThread[tid] = focus;
    return json({ focus });
  }

  const reviewMatch = /^\/api\/expressions\/talk\/(\d+)\/review$/.exec(url);
  if (reviewMatch && method === "POST") {
    const tid = Number(reviewMatch[1]);
    const review: TalkReview = {
      summary: "Great chat about shifting plans.",
      gaps: [{ originalSaid: "change plan suddenly", intent: "临时改计划", naturalEnglish: "I changed my plans at the last minute.", focus: "at the last minute", why: "idiomatic" }],
      takeaways: [{ text: "Play it by ear.", focus: "play it by ear", intent: "见机行事", why: "useful idiom" }],
      usedIds: [],
      suggestedMemo: "Practice time idioms like at the last minute.",
      reviewedAt: D24 + 120_000,
    };
    server.reviewByThread[tid] = review;
    return json({ review });
  }

  const [whole, id] = /^\/api\/expressions\/talk(?:\/(\d+))?$/.exec(url) ?? [];
  if (!whole) return json({ error: "Not found" }, 404);
  const own = server.turns.filter((t) => t.thread === Number(id ?? body?.thread));
  if (method === "DELETE") {
    server.turns = server.turns.filter((t) => !own.includes(t));
    return new Response(null, { status: 204 });
  }
  if (method === "GET" && !id) return json({ threads: threads() });
  if (method === "GET") {
    if (server.failReads-- > 0) return json({ error: "boom" }, 500);
    const tid = Number(id);
    return own.length
      ? json({ thread: tid, turns: own, focus: server.focusByThread[tid] ?? [], review: server.reviewByThread[tid] ?? null })
      : gone();
  }
  const next = server.next.shift() ?? {};
  if (next.stream) return new Response(next.stream, { headers: { "Content-Type": "text/event-stream" } });
  await next.hold;
  if (next.lost) throw new TypeError("Failed to fetch");
  if (next.raw) return new Response(next.raw, { status: next.status });
  if (next.status) return json(next.body, next.status);
  if (body?.thread != null && !own.length) return gone();
  const n = server.turns.length + 1;
  const turn = turnOf(100 + n, (body?.thread as number) ?? D24 + n * 3_600_000, String(body?.said), D24 + n * 3_600_000);
  server.turns.push(turn);
  return json(turn, 201);
}

const asked = (method: string, url: string) => requests.filter((r) => r.method === method && r.url === url);
const posted = () => asked("POST", "/api/expressions/talk").map((r) => r.body);

beforeEach(() => {
  useAppStore.setState({ uiLanguage: "zh-CN" });
  server = {
    authenticated: true,
    configured: true,
    turns: [],
    expressions: [],
    focusByThread: {},
    reviewByThread: {},
    settings: {},
    next: [],
    failReads: 0,
  };
  requests = [];
  useOpenThread.setState({ thread: undefined, visit: 0 });
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.info).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const request = { method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : null };
      requests.push(request);
      return answer(request.method, url, request.body);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState({ uiLanguage: "zh-CN" });
});

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <TalkPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "说点什么" });
const picker = () => screen.getByRole<HTMLSelectElement>("combobox", { name: "对话" });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const enter = (init: object = {}) => fireEvent.keyDown(box(), { key: "Enter", ...init });

function say(text: string) {
  fireEvent.change(box(), { target: { value: text } });
  enter();
}

async function openNew() {
  const view = renderPage();
  await screen.findByText(/想到什么说什么/);
  return view;
}

async function openLatest() {
  server.turns = [...OLD, ...LATEST];
  const view = renderPage();
  await screen.findByText("reply to latest follow-up");
  return view;
}

describe("TalkPage v4", () => {
  it("streams replies cleanly without coaching noise and clears draft on completion", async () => {
    let writer!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { writer = controller; } });
    server.next.push({ stream });
    renderPage();
    await screen.findByRole("textbox", { name: "说点什么" });
    say("A thought about reading.");
    await waitFor(() => expect(posted()).toHaveLength(1));
    writer.enqueue(new TextEncoder().encode(`event: delta\ndata: ${JSON.stringify({ text: "Reading gives us" })}\n\n`));
    await screen.findByText("Reading gives us");
    const turn = { ...turnOf(41, D24, "A thought about reading."), reply: "Reading gives us another view." };
    server.turns.push(turn);
    writer.enqueue(new TextEncoder().encode(`event: done\ndata: ${JSON.stringify({ turn })}\n\n`));
    writer.close();
    expect(await screen.findByText("Reading gives us another view.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "拆解这句" })).toBeInTheDocument();
    expect(box()).toHaveValue("");
  });

  it("carries due expressions via Focus Deck into a new thread and excludes graduated expressions", async () => {
    server.expressions = [
      {
        id: 10, status: "active", masked: false, text: "Let's play it by ear.", focus: "play it by ear",
        intent: "见机行事", intentBy: "self", aiIntent: null, sourceType: "chat", sourceTitle: null,
        occurredAt: D20, createdAt: D20, updatedAt: D20, level: 1, dueAt: D20, due: true,
        snoozedUntil: null, produced: false, graduated: false, queued: false,
      },
      {
        id: 11, status: "active", masked: false, text: "Already mastered idiom.", focus: "mastered idiom",
        intent: "已掌握的表达", intentBy: "self", aiIntent: null, sourceType: "chat", sourceTitle: null,
        occurredAt: D20, createdAt: D20, updatedAt: D20, level: 4, dueAt: null, due: false,
        snoozedUntil: null, produced: true, graduated: true, queued: false,
      },
    ];
    await openNew();
    click("挑选表达");
    expect(screen.queryByText("Already mastered idiom.")).toBeNull();
    click("完成挑选");
    click("带入到期表达");
    expect(screen.getByText("见机行事")).toBeInTheDocument();
    say("Let's talk about plans.");
    await screen.findByText("reply to Let's talk about plans.");
    expect(posted()[0]).toMatchObject({ said: "Let's talk about plans.", focusIds: [10] });
  });

  it("opens Learning Memo drawer and saves to settings.learning_memo", async () => {
    server.settings = { learning_memo: "Old memo" };
    await openNew();
    click("学习便签");
    const memoBox = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "学习便签内容" });
    expect(memoBox).toHaveValue("Old memo");
    fireEvent.change(memoBox, { target: { value: "Focus on natural transitions" } });
    click("保存便签");
    await waitFor(() => expect(server.settings.learning_memo).toBe("Focus on natural transitions"));
  });

  it("runs end-of-thread review, saves a gap to practice, and updates learning memo", async () => {
    await openLatest();
    click("复盘这场对话");
    expect(await screen.findByText("Great chat about shifting plans.")).toBeInTheDocument();
    expect(screen.getByText("卡壳与表达盲点")).toBeInTheDocument();
    expect(screen.getByText("值得带走的表达")).toBeInTheDocument();

    click("收下并加入练习");
    expect(await screen.findByText("已收下并加入练习")).toBeInTheDocument();
    expect(asked("POST", "/api/expressions")[0].body).toMatchObject({
      text: "I changed my plans at the last minute.",
      focus: "at the last minute",
      intent: "临时改计划",
      status: "active",
    });

    click("更新学习便签");
    await waitFor(() => expect(server.settings.learning_memo).toBe("Practice time idioms like at the last minute."));
  });

  it("changes UI language without clearing the draft", async () => {
    await openLatest();
    const draft = box();
    fireEvent.change(draft, { target: { value: "still typing" } });
    act(() => useAppStore.getState().setUiLanguage("en"));
    expect(screen.getByRole("heading", { name: "Conversation" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Say something" })).toHaveValue("still typing");
  });

  it("deletes a thread in two clicks", async () => {
    await openLatest();
    click("删除");
    click("删掉");
    expect(await screen.findByText(/想到什么说什么/)).toBeInTheDocument();
    expect(asked("DELETE", `/api/expressions/talk/${D24}`)).toHaveLength(1);
    await waitFor(() => expect(within(picker()).getAllByRole("option")).toHaveLength(2));
  });

  it("shows updated privacy footer note", async () => {
    await openNew();
    expect(screen.getByText(/发给你配置的模型/)).toHaveTextContent("对话消息、本场选中的焦点表达和你的学习便签会发给你配置的模型");
  });
});
