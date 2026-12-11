// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import type { AttemptResponse, PracticeResponse, SceneResponse, TryItem } from "@/shared/expressions";
import { TryPanel } from "../TryPanel";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

const INTENT = "想说：我突然明白了";
const ORIGINAL: SceneResponse = { scene: "It ____ me that I was wrong.", before: "We had argued all night." };
const ANSWER = { text: "It dawned on me that I was wrong.", focus: "dawned on", gloss: "to become clear to someone" };

const item = (over: Partial<TryItem> = {}): TryItem => ({
  id: 7,
  prompt: INTENT,
  cue: "need",
  intent: INTENT,
  aiIntent: null,
  text: ANSWER.text,
  focus: ANSWER.focus,
  gloss: ANSWER.gloss,
  level: 1,
  dueAt: Date.now(),
  hasScene: true,
  ...over,
});

const judged = (over: Partial<AttemptResponse> = {}): AttemptResponse => ({
  encounterId: 31,
  status: "done",
  verdict: "used",
  outcome: "pass",
  overturned: false,
  comparison: "Great match with the target phrasing.",
  rewrites: [],
  answer: ANSWER,
  intent: INTENT,
  counted: true,
  nextDueAt: Date.now() + 3 * 86_400_000,
  ...over,
});

const practiced = (): PracticeResponse => ({
  overallFeedback: "Natural, cohesive mini-paragraph.",
  rewrites: [],
  items: [
    {
      expressionId: 7,
      target: "dawned on",
      text: ANSWER.text,
      focus: ANSWER.focus,
      used: true,
      natural: true,
      comparison: "Used naturally.",
      encounterId: 40,
      outcome: "pass",
      counted: true,
      nextDueAt: Date.now() + 3 * 86_400_000,
    },
  ],
});

let sent: Array<{ method: string; url: string; body: unknown }>;
let dueQueue: TryItem[][];

beforeEach(() => {
  sent = [];
  dueQueue = [[item()]];
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.info).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      sent.push({ method: init?.method ?? "GET", url, body });
      if (url.startsWith("/api/expressions/try")) return new Response(JSON.stringify({ items: dueQueue.shift() ?? [] }), { status: 200 });
      if (url.endsWith("/scene")) return new Response(JSON.stringify(ORIGINAL), { status: 200 });
      if (url.endsWith("/attempts")) return new Response(JSON.stringify(judged()), { status: 201 });
      if (url === "/api/expressions/practice") return new Response(JSON.stringify(practiced()), { status: 201 });
      if (init?.method === "PATCH") return new Response(JSON.stringify({ id: 7, updatedAt: 1 }), { status: 200 });
      return new Response(JSON.stringify({}), { status: 200 });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><TryPanel /></QueryClientProvider>);
}

describe("TryPanel v4", () => {
  it("folds target expression locally without server call and marks peeked submission as revealed warm-up", async () => {
    renderPanel();
    const cardEl = (await screen.findByText(INTENT)).closest("li")!;
    const card = within(cardEl);
    expect(card.getByText("第 1/4 阶")).toBeInTheDocument();
    expect(cardEl.textContent).not.toContain("dawned on");

    fireEvent.click(card.getByRole("button", { name: "偷看原句" }));
    expect(cardEl.querySelector("mark")).toHaveTextContent("dawned on");
    expect(card.getByText(/跟写热身/)).toBeInTheDocument();
    // Pure local state: no /reveal server request
    expect(sent.some((r) => r.url.includes("reveal"))).toBe(false);

    fireEvent.change(card.getByRole("textbox", { name: "你的句子" }), { target: { value: "It dawned on me." } });
    fireEvent.click(card.getByRole("button", { name: "提交" }));

    await card.findByText("用上了");
    const post = sent.find((r) => r.url === "/api/expressions/7/attempts")!;
    expect(post.body).toMatchObject({ text: "It dawned on me.", cue: "revealed", prompt: INTENT });
  });

  it("loads original scene gently and submits blind recall with cue: need", async () => {
    renderPanel();
    const cardEl = (await screen.findByText(INTENT)).closest("li")!;
    const card = within(cardEl);
    fireEvent.click(card.getByRole("button", { name: "原句语境" }));
    expect(await card.findByText(ORIGINAL.scene)).toBeInTheDocument();

    fireEvent.change(card.getByRole("textbox", { name: "你的句子" }), { target: { value: "It dawned on me." } });
    fireEvent.click(card.getByRole("button", { name: "提交" }));

    await card.findByText("用上了");
    const post = sent.find((r) => r.url === "/api/expressions/7/attempts")!;
    expect(post.body).toMatchObject({ cue: "need" });
  });

  it("supports snoozing a due item to tomorrow", async () => {
    renderPanel();
    const cardEl = (await screen.findByText(INTENT)).closest("li")!;
    fireEvent.click(within(cardEl).getByRole("button", { name: "明天再练" }));
    await waitFor(() => expect(screen.queryByText(INTENT)).toBeNull());
    expect(sent.some((r) => r.method === "PATCH" && r.url === "/api/expressions/7")).toBe(true);
  });

  it("switches to 合写一段话 micro-output mode, supports open-book toggle, and renders per-item checklist", async () => {
    renderPanel();
    await screen.findByText(INTENT);
    fireEvent.click(screen.getByRole("tab", { name: "合写一段话" }));

    expect(screen.getByText(/用 2–4 句连贯的英文/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "明牌热身（看着表达写）" }));
    expect(document.querySelector("mark")).toHaveTextContent("dawned on");

    fireEvent.change(screen.getByRole("textbox", { name: "合写一段话" }), { target: { value: "Eventually it dawned on me that we needed a reset." } });
    fireEvent.click(screen.getByRole("button", { name: "提交合写" }));

    expect(await screen.findByText("Natural, cohesive mini-paragraph.")).toBeInTheDocument();
    expect(screen.getByText("已用上")).toBeInTheDocument();
    expect(screen.getByText("自然")).toBeInTheDocument();
    const post = sent.find((r) => r.url === "/api/expressions/practice")!;
    expect(post.body).toMatchObject({ expressionIds: [7], revealedIds: [7] });
  });

  it("shows empty state when nothing is due", async () => {
    dueQueue = [[]];
    renderPanel();
    expect(await screen.findByText(/现在没有到时间的/)).toBeInTheDocument();
    await act(async () => {});
  });
});
