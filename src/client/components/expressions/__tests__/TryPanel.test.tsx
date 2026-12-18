// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import type { AttemptResponse, PracticeResponse, SceneResponse, TryItem } from "@/shared/expressions";
import { TryPanel } from "../TryPanel";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

const INTENT = "想说：我突然明白了";
const SCENE = "和朋友复盘完一场误会后，你回到家突然想通了整件事的来龙去脉。";
const ORIGINAL: SceneResponse = { scene: "It ____ me that I was wrong.", before: "We had argued all night." };
const ANSWER = { text: "It dawned on me that I was wrong.", focus: "dawned on", gloss: "to become clear to someone" };

const item = (over: Partial<TryItem> = {}): TryItem => ({
  id: 7,
  prompt: SCENE,
  cue: "need",
  scene: SCENE,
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
      if (url.endsWith("/annotate")) return new Response(JSON.stringify({ id: 7, updatedAt: 2, gloss: ANSWER.gloss, aiIntent: INTENT }), { status: 200 });
      if (url.endsWith("/attempts")) return new Response(JSON.stringify(judged()), { status: 201 });
      if (url.endsWith("/overturn")) return new Response(JSON.stringify(judged({ outcome: "pass", overturned: true, counted: true })), { status: 200 });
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

describe("TryPanel v4 focused recall", () => {
  it("shows scenario first with intent anchor, folds target locally, and marks peeked submission as revealed warm-up", async () => {
    renderPanel();
    expect(await screen.findByText(SCENE)).toBeInTheDocument();
    expect(screen.getByText(/意图锚点：/)).toHaveTextContent(INTENT);
    expect(screen.getByText("1 / 1")).toBeInTheDocument();
    expect(screen.getByText("第 1/4 阶")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("dawned on");

    fireEvent.click(screen.getByRole("button", { name: "偷看原句" }));
    expect(document.querySelector("mark")).toHaveTextContent("dawned on");
    expect(screen.getByText(/跟写热身/)).toBeInTheDocument();
    expect(sent.some((r) => r.url.includes("reveal"))).toBe(false);

    fireEvent.change(screen.getByRole("textbox", { name: "你的句子" }), { target: { value: "It dawned on me." } });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));

    expect(await screen.findByText("用上了")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "加载下一批" })).toBeInTheDocument();
    const post = sent.find((r) => r.url === "/api/expressions/7/attempts")!;
    expect(post.body).toMatchObject({ text: "It dawned on me.", cue: "revealed", prompt: SCENE });
  });

  it("loads original scene gently and submits blind recall with cue: need", async () => {
    renderPanel();
    await screen.findByText(SCENE);
    fireEvent.click(screen.getByRole("button", { name: "原句语境" }));
    expect(await screen.findByText(ORIGINAL.scene)).toBeInTheDocument();

    fireEvent.change(screen.getByRole("textbox", { name: "你的句子" }), { target: { value: "It dawned on me." } });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));

    expect(await screen.findByText("用上了")).toBeInTheDocument();
    const post = sent.find((r) => r.url === "/api/expressions/7/attempts")!;
    expect(post.body).toMatchObject({ cue: "need" });
  });

  it("shows only one card at a time and steps cleanly to the next expression", async () => {
    const second = item({
      id: 8,
      scene: "周末出游天气不稳定，你打算先不把行程定死。",
      prompt: "周末出游天气不稳定，你打算先不把行程定死。",
      intent: "想说：走一步看一步",
      text: "Let's play it by ear.",
      focus: "play it by ear",
      level: 3,
    });
    dueQueue = [[item(), second]];
    renderPanel();

    expect(await screen.findByText(SCENE)).toBeInTheDocument();
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    expect(screen.queryByText(second.scene!)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "先跳下一条" }));
    expect(screen.getByText(second.scene!)).toBeInTheDocument();
    expect(screen.getByText("2 / 2")).toBeInTheDocument();
    expect(screen.getByText("本次通过即自动毕业")).toBeInTheDocument();
  });

  it("never leaks raw English when both scene and intent are missing, and generates scenario on click", async () => {
    const rawOnly = item({
      id: 51,
      prompt: "",
      cue: "none",
      scene: null,
      intent: "",
      aiIntent: null,
      text: "I put so much energy into preparing.",
      focus: null,
    });
    const hydrated = item({
      id: 51,
      prompt: "为了这次演讲你熬了好几个晚上准备，最后结果却不尽如人意。",
      cue: "need",
      scene: "为了这次演讲你熬了好几个晚上准备，最后结果却不尽如人意。",
      intent: "",
      aiIntent: "我想说我花了太多精力准备",
      text: "I put so much energy into preparing.",
      focus: null,
    });
    dueQueue = [[rawOnly], [hydrated]];
    renderPanel();

    expect(await screen.findByText(/还没有生成中文练习场景/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("I put so much energy into preparing.");

    fireEvent.click(screen.getByRole("button", { name: "生成练习场景" }));
    expect(await screen.findByText(hydrated.scene!)).toBeInTheDocument();
    expect(sent.some((r) => r.method === "POST" && r.url === "/api/expressions/51/annotate")).toBe(true);
  });

  it("switches to 合写一段话 micro-output mode, supports open-book toggle, and renders per-item checklist", async () => {
    renderPanel();
    await screen.findByText(SCENE);
    fireEvent.click(screen.getByRole("tab", { name: "合写一段话" }));

    expect(screen.getByText(/用 2–4 句连贯的英文/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "明牌热身（看着表达写）" }));
    expect(document.querySelector("mark")).toHaveTextContent("dawned on");

    fireEvent.change(screen.getByRole("textbox", { name: "合写一段话" }), { target: { value: "Eventually it dawned on me that we needed a reset." } });
    fireEvent.click(screen.getByRole("button", { name: "提交合写" }));

    expect(await screen.findByText("Natural, cohesive mini-paragraph.")).toBeInTheDocument();
    expect(screen.getByText("已用上")).toBeInTheDocument();
    expect(screen.getByText("自然")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "其实没用上" })).toBeInTheDocument();
    const post = sent.find((r) => r.url === "/api/expressions/practice")!;
    expect(post.body).toMatchObject({ expressionIds: [7], revealedIds: [7] });
  });

  it("excludes cards already advanced in single mode when switching to 合写一段话", async () => {
    const second = item({
      id: 8,
      scene: "周末出游天气不稳定，你打算先不把行程定死。",
      prompt: "周末出游天气不稳定，你打算先不把行程定死。",
      intent: "想说：走一步看一步",
      text: "Let's play it by ear.",
      focus: "play it by ear",
      level: 3,
    });
    dueQueue = [[item(), second]];
    renderPanel();
    await screen.findByText(SCENE);

    // Advance item 7 in single mode.
    fireEvent.change(screen.getByRole("textbox", { name: "你的句子" }), { target: { value: "It dawned on me." } });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    expect(await screen.findByText("用上了")).toBeInTheDocument();

    // Switching to micro-output should only include item 8 (item 7 was already advanced).
    fireEvent.click(screen.getByRole("tab", { name: "合写一段话" }));
    expect(screen.queryByText(INTENT)).toBeNull();
    expect(screen.getByText("想说：走一步看一步")).toBeInTheDocument();
  });

  it("allows unchecking one target in 合写一段话 and overturning a micro-output item", async () => {
    const second = item({
      id: 8,
      prompt: "想说：走一步看一步",
      scene: null,
      intent: "想说：走一步看一步",
      text: "Let's play it by ear.",
      focus: "play it by ear",
    });
    dueQueue = [[item(), second]];
    renderPanel();
    await screen.findByText(SCENE);
    fireEvent.click(screen.getByRole("tab", { name: "合写一段话" }));

    fireEvent.click(screen.getByRole("checkbox", { name: "选入合写：play it by ear" }));
    fireEvent.change(screen.getByRole("textbox", { name: "合写一段话" }), { target: { value: "It dawned on me." } });
    fireEvent.click(screen.getByRole("button", { name: "提交合写" }));

    await screen.findByText("Natural, cohesive mini-paragraph.");
    const post = sent.find((r) => r.url === "/api/expressions/practice")!;
    expect(post.body).toEqual({ expressionIds: [7], text: "It dawned on me." });

    fireEvent.click(screen.getByRole("button", { name: "其实没用上" }));
    await waitFor(() => expect(sent.some((r) => r.url === "/api/expressions/attempts/40/overturn")).toBe(true));
  });

  it("shows empty state when nothing is due", async () => {
    dueQueue = [[]];
    renderPanel();
    expect(await screen.findByText(/现在没有到时间的/)).toBeInTheDocument();
    await act(async () => {});
  });
});
