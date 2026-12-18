// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { createMemoryRouter, RouterProvider, useLocation, useNavigate, type InitialEntry } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import type { EncounterView, ExpressionDetail, PassageNoteChange, StatsResponse } from "@/shared/expressions";
import { ExpressionsPage } from "../ExpressionsPage";
import { useLastSource } from "../shared";
import { useAppStore } from "@/client/store";
import { useReadingStore } from "@/client/store/reading";

useAppStore.persist.setOptions({
  storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
});

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

const MET_AT = new Date(2026, 10, 20, 9, 30).getTime();

function entry(over: Partial<ExpressionDetail> & { id: number; text: string }): ExpressionDetail {
  const row: EncounterView = {
    id: 100 + over.id,
    kind: "met",
    createdAt: MET_AT,
    cue: null,
    outcome: null,
    text: over.text,
    textBefore: null,
    myAttempt: null,
    sourceType: over.sourceType ?? null,
    sourceTitle: over.sourceTitle ?? null,
    sourceLocator: null,
    occurredAt: MET_AT,
    feedback: null,
  };
  return {
    status: "seen",
    masked: false,
    focus: null,
    intent: null,
    intentBy: null,
    aiIntent: null,
    sourceType: null,
    sourceTitle: null,
    occurredAt: MET_AT,
    createdAt: MET_AT,
    updatedAt: MET_AT,
    level: 0,
    dueAt: null,
    due: false,
    snoozedUntil: null,
    produced: false,
    graduated: false,
    queued: false,
    note: null,
    passageNotes: [],
    gloss: null,
    annotated: false,
    activeSince: null,
    timeline: [row],
    ...over,
  };
}

const NO_STATS: StatsResponse = { active: 0, due: 0, produced: 0, graduated: 0, usedInTalk: 0 };

let server: {
  authenticated: boolean;
  configured: boolean;
  entries: ExpressionDetail[];
  glossOnAnnotate: string | null;
  draftOnAnnotate: string | null;
  deleteFails: boolean;
  stats: StatsResponse | null;
};
let requests: Array<{ method: string; url: string; body: Record<string, unknown> | null }>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function answer(method: string, url: string, body: Record<string, unknown> | null): Response {
  if (url === "/api/auth/me") return json({ authenticated: server.authenticated });
  if (!server.configured) return json({ error: "Set AUTH_TOKEN to use private routes", code: "AUTH_NOT_CONFIGURED" }, 503);
  if (url === "/api/expressions/stats") return server.stats ? json(server.stats) : json({ error: "boom" }, 500);
  if (/^\/api\/expressions\/try(\?exclude=[\d,]+)?$/.test(url)) return json({ items: [] });
  if (url === "/api/expressions/batch-status" && method === "POST") {
    const ids = (body?.ids as number[]) ?? [];
    const status = String(body?.status ?? "seen") as ExpressionDetail["status"];
    const updated: number[] = [];
    for (const e of server.entries) {
      if (ids.includes(e.id) && e.status !== status) {
        e.status = status;
        e.updatedAt += 1;
        updated.push(e.id);
      }
    }
    return json({ updated: updated.length, ids: updated });
  }

  const [, id, action] = /^\/api\/expressions(?:\/(\d+))?(?:\/([\w-]+))?$/.exec(url) ?? [];
  if (!id && method === "GET") return json({ expressions: server.entries });
  if (!id) {
    const created = entry({ id: 50 + server.entries.length, text: String(body?.text), focus: (body?.focus as string) ?? null });
    server.entries.unshift(created);
    return json(created, 201);
  }
  const found = server.entries.find((e) => e.id === Number(id));
  if (!found) return json({ error: "Not found" }, 404);
  if (action === "passage-notes" && method === "PATCH") {
    const { start, end, after } = body as unknown as PassageNoteChange;
    found.passageNotes = found.passageNotes.filter((n) => n.start !== start || n.end !== end);
    if (after) found.passageNotes.push({ start, end, ...after });
    found.passageNotes.sort((a, b) => a.start - b.start || a.end - b.end);
    return json(found);
  }
  if (method === "DELETE") {
    if (server.deleteFails) return json({ error: "Unavailable" }, 500);
    server.entries = server.entries.filter((e) => e.id !== found.id);
    return new Response(null, { status: 204 });
  }
  if (method === "PATCH") {
    if (body?.expectedUpdatedAt !== undefined && body.expectedUpdatedAt !== found.updatedAt) return json({ error: "Edit conflict" }, 409);
    Object.assign(found, body, { updatedAt: found.updatedAt + 1 });
  }
  if (action === "annotate") {
    if (!server.glossOnAnnotate) return json({ error: "The model did not answer", code: "ANNOTATE_FAILED" }, 502);
    Object.assign(found, { gloss: found.gloss ?? server.glossOnAnnotate, aiIntent: found.aiIntent ?? server.draftOnAnnotate, annotated: true });
  }
  return json(found);
}

const asked = (method: string, url: string) => requests.filter((r) => r.method === method && r.url === url);

beforeEach(() => {
  useReadingStore.getState().reset();
  useAppStore.setState({ uiLanguage: "zh-CN" });
  server = {
    authenticated: true,
    configured: true,
    entries: [],
    glossOnAnnotate: "to begin to be understood",
    draftOnAnnotate: "想说：突然明白了",
    deleteFails: false,
    stats: NO_STATS,
  };
  requests = [];
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.info).mockClear();
  useLastSource.setState({ source: null });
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
  act(() => useAppStore.setState({ uiLanguage: "zh-CN" }));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

let client: QueryClient;

function LocationProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return <div hidden>
    <output data-testid="location">{location.pathname + location.search + location.hash}</output>
    <button type="button" data-testid="back" onClick={() => navigate(-1)}>Back</button>
  </div>;
}

function renderPage(initialEntries?: InitialEntry[]) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={createMemoryRouter([{ path: "*", element: <>{initialEntries && <LocationProbe />}<ExpressionsPage /></> }], { initialEntries })} />
    </QueryClientProvider>,
  );
}

const rows = () => Array.from(document.querySelectorAll("ul > li > button")).map((b) => b.textContent);

async function openRow(part: string) {
  await waitFor(() => expect(rows().some((text) => text?.includes(part))).toBe(true));
  fireEvent.click(Array.from(document.querySelectorAll("ul > li > button")).find((b) => b.textContent?.includes(part))!);
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(dialog.querySelector(".reading-details, .text-destructive")).not.toBeNull());
  return dialog;
}

async function moreItem(name: string, trigger = "更多") {
  const more = await screen.findByRole("button", { name: trigger });
  if (more.getAttribute("aria-expanded") !== "true") fireEvent.keyDown(more, { key: "Enter" });
  return screen.findByRole("menuitem", { name });
}

describe("ExpressionsPage v4", () => {
  it("always shows original English text and clean practice metadata in the list", async () => {
    server.entries = [
      entry({ id: 4, text: "Sleep on it.", focus: "sleep on", status: "active", due: true, level: 2, intent: "先放一放" }),
      entry({ id: 3, text: "Break the ice.", status: "active", graduated: true, produced: true, level: 4 }),
      entry({ id: 2, text: "It dawned on me.", focus: "dawned on", sourceType: "video", sourceTitle: "Friends" }),
    ];
    renderPage();
    await screen.findByText("Break the ice.");
    expect(rows()[0]).toContain("Sleep on it.");
    expect(rows()[0]).toContain("在练 · 第 2/4 阶 · 待练");
    expect(rows()[1]).toContain("已掌握 · 用出过");
    expect(rows()[2]).toContain("影视 · Friends");
  });

  it("supports batch adding expressions to practice from the list and sorts Practicing due-first", async () => {
    const future = MET_AT + 5 * 86_400_000;
    server.entries = [
      entry({ id: 11, text: "Take it for granted.", status: "seen" }),
      entry({ id: 12, text: "Bring it up.", status: "seen" }),
      entry({ id: 13, text: "Mastered one.", status: "active", graduated: true, level: 4 }),
      entry({ id: 14, text: "Upcoming one.", status: "active", due: false, dueAt: future, level: 2 }),
      entry({ id: 15, text: "Due now.", status: "active", due: true, dueAt: MET_AT, level: 1 }),
    ];
    renderPage();
    await screen.findByText("Take it for granted.");

    // Switch to Practicing tab: due-first -> upcoming -> mastered.
    fireEvent.click(screen.getByRole("button", { name: "在练" }));
    expect(rows()[0]).toContain("Due now.");
    expect(rows()[1]).toContain("Upcoming one.");
    expect(rows()[1]).toContain("第 2/4 阶");
    expect(rows()[2]).toContain("Mastered one.");

    // Switch to Seen tab and batch-add both entries to practice.
    fireEvent.click(screen.getByRole("button", { name: "见过" }));
    fireEvent.click(screen.getByRole("button", { name: "批量管理" }));
    fireEvent.click(screen.getByRole("button", { name: "全选本页" }));
    expect(screen.getByText("已选 2 条")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "批量加入练习" }));

    await waitFor(() => expect(asked("POST", "/api/expressions/batch-status")).toHaveLength(1));
    expect(asked("POST", "/api/expressions/batch-status")[0].body).toEqual({ ids: [11, 12], status: "active" });
    expect(server.entries.find((e) => e.id === 11)?.status).toBe("active");
    expect(server.entries.find((e) => e.id === 12)?.status).toBe("active");
  });

  it("displays v4 honest stats summary with talk count and graduated count", async () => {
    server.entries = [entry({ id: 1, text: "One." })];
    server.stats = { active: 8, due: 3, produced: 5, graduated: 2, usedInTalk: 4 };
    renderPage();
    expect(await screen.findByText("在练 8 条 · 待练 3 条 · 已用出 5 条（对谈自发 4） · 已掌握 2 条")).toBeInTheDocument();
  });

  it("allows zero-friction 加入练习 without requiring a cue first and keeps originals visible", async () => {
    server.entries = [entry({ id: 88, text: "Let's call it a day.", aiIntent: "今天就到这里吧" })];
    renderPage(["/?expression=88"]);
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("今天就到这里吧")).toBeVisible();
    const joinBtn = within(dialog).getByRole("button", { name: "加入练习" });
    expect(joinBtn).toBeEnabled();

    fireEvent.click(joinBtn);
    await waitFor(() => expect(server.entries[0].status).toBe("active"));
    expect(asked("PATCH", "/api/expressions/88")[0].body).toMatchObject({ status: "active" });
    // Original remains fully visible and editable, never masked.
    expect(within(dialog).getByText("Let's call it a day.")).toBeVisible();
    expect(within(dialog).getByText("第 0/4 阶")).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: "看答案" })).toBeNull();
  });

  it("shows level/due badge, snooze, and remove-from-practice for active expressions", async () => {
    server.entries = [entry({ id: 9, text: "Play it by ear.", status: "active", level: 2, due: true, dueAt: MET_AT })];
    renderPage(["/?expression=9"]);
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("第 2/4 阶")).toBeVisible();
    expect(within(dialog).getByText("今天待练")).toBeVisible();

    fireEvent.click(within(dialog).getByRole("button", { name: "明天再练" }));
    await waitFor(() => expect(asked("PATCH", "/api/expressions/9")).toHaveLength(1));
    expect((asked("PATCH", "/api/expressions/9")[0].body as { snoozedUntil: number }).snoozedUntil).toBeGreaterThan(Date.now());

    fireEvent.click(within(dialog).getByRole("button", { name: "移出练习" }));
    await waitFor(() => expect(server.entries[0].status).toBe("seen"));
  });

  it("sets a passage note span as practice focus without wiping the saved cue", async () => {
    const text = "Would I have gotten to the truth some other way?";
    const start = text.indexOf("some other way");
    const end = start + "some other way".length;
    server.entries = [
      entry({
        id: 90,
        text,
        intent: "想说换一种办法",
        passageNotes: [{ start, end, body: "设想另一种办法", examples: null }],
      }),
    ];
    renderPage(["/?expression=90"]);
    fireEvent.click(await screen.findByRole("button", { name: "设为练习焦点" }));
    await waitFor(() => expect(asked("PATCH", "/api/expressions/90")).toHaveLength(1));
    expect(asked("PATCH", "/api/expressions/90")[0].body).toMatchObject({
      focus: "some other way",
      focusRange: { start, end },
    });
    expect(server.entries[0].intent).toBe("想说换一种办法");
  });

  it("permanently deletes an expression after confirmation", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    server.entries = [entry({ id: 71, text: "Delete this expression." })];
    renderPage(["/?expression=71"]);
    fireEvent.click(await moreItem("永久删除"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(asked("DELETE", "/api/expressions/71")).toHaveLength(1);
    expect(server.entries).toEqual([]);
    vi.mocked(window.confirm).mockRestore();
  });

  it("never materialises pasted HTML in list or detail", async () => {
    const HOSTILE = '<img src=x onerror="alert(1)">';
    server.entries = [entry({ id: 9, text: `It dawned on me ${HOSTILE}`, focus: HOSTILE, gloss: `gloss ${HOSTILE}`, annotated: true })];
    renderPage();
    await openRow("It dawned on me");
    expect(document.querySelector("img, script")).toBeNull();
    expect(screen.getByRole("dialog").querySelector("mark")).toHaveTextContent(HOSTILE);
  });

  it("handles unconfigured AUTH_TOKEN gracefully", async () => {
    server.configured = false;
    renderPage();
    expect(await screen.findByText(/请设置 AUTH_TOKEN、重启服务，然后登录/)).toBeInTheDocument();
  });
});
