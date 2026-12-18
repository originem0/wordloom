// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import type { TalkTurn } from "@/shared/expressions";
import { TurnView } from "../TalkTurn";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

const SAID = "我突然意识到我错了";
const REPLY = "That moment of realising it is rarely comfortable. What gave it away?";
const FRESH = { text: "It struck me that something was off.", focus: "It struck me that", why: "more abrupt, like a blow" };

const turn = (over: Partial<TalkTurn> = {}): TalkTurn => ({
  id: 1,
  thread: 100,
  createdAt: 100,
  said: SAID,
  reply: REPLY,
  coached: false,
  fix: null,
  rewrites: [],
  fresh: [],
  usedExpressions: [],
  ...over,
});

let sent: Array<{ method: string; url: string; body: unknown }>;
let answers: Array<{ status: number; body: unknown }>;

beforeEach(() => {
  sent = [];
  answers = [];
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.info).mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      sent.push({ method: init?.method ?? "GET", url, body: JSON.parse(String(init?.body ?? "null")) });
      const { status, body } = answers.shift() ?? { status: 201, body: { id: 1 } };
      return new Response(JSON.stringify(body), { status });
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

function show(t: TalkTurn, onTurnUpdated?: (u: TalkTurn) => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ol>
        <TurnView turn={t} onTurnUpdated={onTurnUpdated} />
      </ol>
    </QueryClientProvider>,
  );
}

describe("TurnView v4", () => {
  it("shows only message, reply, TTS, and on-demand breakdown button by default", () => {
    show(turn({ said: "I changed my plans at the last minute." }));
    expect(screen.getByText("I changed my plans at the last minute.")).toBeInTheDocument();
    expect(screen.getByText(REPLY)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "听语音" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "拆解这句" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "单句拆解" })).toBeNull();
  });

  it("shows 看地道说法 when the user wrote Chinese and loads coaching on demand", async () => {
    const onUpdated = vi.fn();
    const coachedTurn = turn({
      coached: true,
      fix: { text: "It dawned on me that I'd been wrong.", focus: "dawned on", why: "more idiomatic" },
      fresh: [FRESH],
    });
    answers.push({ status: 200, body: coachedTurn });

    show(turn(), onUpdated);
    fireEvent.click(screen.getByRole("button", { name: "看地道说法" }));

    expect(await screen.findByText("更自然的整句说法")).toBeInTheDocument();
    expect(screen.getByText("值得带走的表达")).toBeInTheDocument();
    expect(onUpdated).toHaveBeenCalledWith(coachedTurn);
    expect(sent).toEqual([{ method: "POST", url: "/api/expressions/talk/turn/1/coach", body: {} }]);
  });

  it("shows subtle spontaneous-use pills distinguishing promoted, mastered, and logged", () => {
    show(turn({
      said: "It dawned on me yesterday.",
      usedExpressions: [
        { id: 7, text: "It dawned on me that I was wrong.", focus: "dawned on", counted: true, promoted: true },
        { id: 8, text: "Let's play it by ear.", focus: "play it by ear", counted: true, promoted: false },
        { id: 9, text: "Break the ice.", focus: "break the ice", counted: true, promoted: true, graduated: true },
      ],
    }));
    expect(screen.getByText(/自然用出：dawned on/)).toBeInTheDocument();
    expect(screen.getByText(/· 已推进/)).toBeInTheDocument();
    expect(screen.getByText(/· 已记录/)).toBeInTheDocument();
    expect(screen.getByText(/· 已掌握/)).toBeInTheDocument();
  });

  it("omits raw English turn text from intent when saving from breakdown so recall cues stay clean", async () => {
    show(turn({
      said: "I very like this movie.",
      coached: true,
      rewrites: [{ from: "I very like", to: "I really like", why: "very does not modify verbs" }],
    }));
    answers.push({ status: 201, body: { id: 15 } });
    fireEvent.click(screen.getByRole("button", { name: "收并练" }));
    expect(await screen.findByText("已收并加入练习")).toBeInTheDocument();
    expect(sent[0].body).toEqual({
      text: "I really like",
      status: "active",
      found: { need: "I very like this movie.", attempt: "I very like" },
    });
  });

  it("captures suggestions with 收下 (seen) or 收并练 (active + intent)", async () => {
    show(turn({
      coached: true,
      rewrites: [{ from: "I very like it", to: "I really like it", why: "very does not modify verbs" }],
      fresh: [FRESH],
    }));

    answers.push({ status: 201, body: { id: 12 } });
    fireEvent.click(screen.getAllByRole("button", { name: "收下" })[0]);
    expect(await screen.findByText("已收下")).toBeInTheDocument();
    expect(sent[0]).toEqual({
      method: "POST",
      url: "/api/expressions",
      body: {
        text: "I really like it",
        intent: SAID,
        intentBy: "find",
        status: "seen",
        found: { need: SAID, attempt: "I very like it" },
      },
    });

    answers.push({ status: 201, body: { id: 13 } });
    fireEvent.click(screen.getByRole("button", { name: "收并练" }));
    expect(await screen.findByText("已收并加入练习")).toBeInTheDocument();
    expect(sent[1]).toEqual({
      method: "POST",
      url: "/api/expressions",
      body: {
        text: FRESH.text,
        focus: FRESH.focus,
        intent: SAID,
        intentBy: "find",
        status: "active",
        found: { need: SAID },
      },
    });
  });

  it("handles duplicate capture gracefully", async () => {
    show(turn({ coached: true, fresh: [FRESH] }));
    answers.push({ status: 409, body: { error: "dup", code: "DUPLICATE", existing: [] } });
    fireEvent.click(screen.getByRole("button", { name: "收下" }));
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith("已经收过同样的"));
    expect(screen.getByText("已收过")).toBeInTheDocument();
  });

  it("renders user and model text literally, never as HTML", () => {
    const HOSTILE = '<img src=x onerror="alert(1)">';
    show(turn({
      said: `said ${HOSTILE}`,
      reply: `reply ${HOSTILE}`,
      coached: true,
      rewrites: [{ from: `from ${HOSTILE}`, to: `to ${HOSTILE}`, why: `why ${HOSTILE}` }],
      fix: { text: `fix ${HOSTILE}`, why: `fixwhy ${HOSTILE}` },
      fresh: [{ text: `fresh ${HOSTILE}`, focus: "fresh", why: `freshwhy ${HOSTILE}` }],
    }));
    expect(document.querySelector("img, script")).toBeNull();
    expect(document.body.textContent).toContain(`reply ${HOSTILE}`);
    expect(document.body.textContent).toContain(`fix ${HOSTILE}`);
  });
});
