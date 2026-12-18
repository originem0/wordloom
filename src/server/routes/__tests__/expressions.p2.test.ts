import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { format } from "node:util";

// The same harness as expressions.test.ts: the real app, SQLite in memory, the
// model replaced at ai-router, and everything the server prints captured.
const consoleCalls = vi.hoisted(() => {
  const calls: unknown[][] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      calls.push(args);
      original(...args);
    };
  }
  return calls;
});
const printed = () => consoleCalls.map((args) => format(...args)).join("\n");

type JsonOpts = { system: string; user: string; label: string };
type StreamOpts = { system: string; user: string; label: string; onDelta: (text: string) => Promise<void> };
const model = vi.fn<(route: string, opts: JsonOpts) => Promise<unknown>>();
const streamModel = vi.fn<(route: string, opts: StreamOpts) => Promise<string>>();
vi.mock("../../services/ai-router.js", () => ({
  generateCards: vi.fn(),
  generateDeepLayer: vi.fn(),
  extractWords: vi.fn(),
  generateJson: (route: string, opts: JsonOpts) => model(route, opts),
  generateTextStream: (route: string, opts: StreamOpts) => streamModel(route, opts),
}));

import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { app } from "../../app.js";
import { db } from "../../db/index.js";
import { cards, encounters, expressions, jobs, sessions, settings, talkThreads, talkTurns } from "../../db/schema.js";
import { hashSessionId } from "../../middleware/auth.js";
import type {
  AttemptFeedback,
  AttemptRequest,
  AttemptResponse,
  ExpressionDetail,
  PickResponse,
  SceneResponse,
  StatsResponse,
  TalkListResponse,
  TalkRequest,
  TalkThreadResponse,
  TalkTurn,
  TryResponse,
} from "../../../shared/expressions.js";

const HOST = "wordloom.test";
const SESSION = "admin-session";
const MARKER = "zq-marker-7731";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const INTENT = "我想说手头有点忙";
const SCENE = "同事下班前来问你能不能帮忙看一份文档，你手上还有两件事没做完。";
const NEXT = "周五下午朋友约你晚上看电影，可你还有一堆事要收尾。";
const never = () => new Promise<unknown>(() => {});

function req(path: string, init: { method?: string; body?: unknown; raw?: string } = {}) {
  const headers = new Headers({
    host: HOST,
    origin: `https://${HOST}`,
    "x-real-ip": "203.0.113.7",
    cookie: `session=${SESSION}`,
  });
  const body = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
  if (body !== undefined) headers.set("content-type", "application/json");
  return app.request(`https://${HOST}/api/expressions${path}`, {
    method: init.method ?? (body === undefined ? "GET" : "POST"),
    headers,
    body,
  });
}
const post = (path: string, body: unknown = {}) => req(path, { body });
const json = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;

type NewEntry = Partial<typeof expressions.$inferInsert>;
type NewRow = Partial<typeof encounters.$inferInsert>;
const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

async function seed(over: NewEntry = {}, met: NewRow = {}) {
  const createdAt = over.createdAt ?? Date.now() - 10 * DAY;
  const text = over.text ?? "I'm kind of swamped right now.";
  const focus = "focus" in over ? over.focus : "kind of swamped";
  const [row] = await db
    .insert(expressions)
    .values({ norm: norm(focus ?? text), updatedAt: createdAt, ...over, text, focus, createdAt })
    .returning();
  await db.insert(encounters).values({ expressionId: row.id, kind: "met", text, occurredAt: createdAt, createdAt, ...met });
  return row;
}
const active = (over: NewEntry = {}, days = 5, met: NewRow = {}) =>
  seed({ status: "active", intent: INTENT, intentBy: "self", activeSince: Date.now() - days * DAY, ...over }, met);
const add = (expressionId: number | null, kind: string, createdAt: number, over: NewRow = {}) =>
  db.insert(encounters).values({ expressionId, kind, text: "", createdAt, ...over });

const rows = () => db.select().from(encounters).orderBy(encounters.id).all();
const rowsOf = (id: number) => db.select().from(encounters).where(eq(encounters.expressionId, id)).orderBy(encounters.id).all();
const entry = async (id: number) => (await db.select().from(expressions).where(eq(expressions.id, id)).get())!;
const feedbackOf = async (encounterId: number) =>
  JSON.parse((await db.select().from(encounters).where(eq(encounters.id, encounterId)).get())!.feedback!) as AttemptFeedback;
const detailOf = (id: number) => json<ExpressionDetail>(req(`/${id}`));
const tryIds = async (query = "") => (await json<TryResponse>(req(`/try${query}`))).items.map((i) => i.id);

const USED = { used: true, conveyed: true, comparison: "Natural and idiomatic.", rewrites: [], nextScene: NEXT };
const MISSED = {
  used: false,
  conveyed: false,
  comparison: "Your wording was literal; the target is softer.",
  rewrites: [{ from: "very busy", to: "kind of swamped", why: "更自然" }],
  nextScene: NEXT,
};

async function attempt(id: number, body: Partial<AttemptRequest> = {}) {
  const res = await post(`/${id}/attempts`, { text: "I'm kind of swamped today.", cue: "need", prompt: INTENT, ...body });
  return { res, body: (await res.json()) as AttemptResponse };
}
const judgeAgain = (encounterId: number) => post(`/attempts/${encounterId}/judge`);
const overturn = (encounterId: number, outcome: unknown) => post(`/attempts/${encounterId}/overturn`, { outcome });
const say = (body: Partial<TalkRequest> = {}) => post("/talk", { said: "想说我现在很忙", ...body });
const heard = (body: Partial<TalkRequest> = {}) => json<TalkTurn>(say(body));

const originalEnv = { ...process.env };

beforeEach(async () => {
  process.env.AUTH_TOKEN = "secret-token";
  process.env.AUTH_SECRET = "secret";
  delete process.env.ALLOWED_ORIGINS;
  for (const t of [talkTurns, talkThreads, encounters, expressions, cards, jobs, sessions, settings]) await db.delete(t);
  const now = Date.now();
  await db
    .insert(sessions)
    .values({ sessionId: hashSessionId(SESSION), createdAt: now, expiresAt: now + 60_000, revokedAt: null });
  model.mockReset();
  model.mockImplementation(never);
  streamModel.mockReset();
  streamModel.mockImplementation(async (_route, opts) => {
    const reply = "Sounds like a busy week. What's on your plate?";
    await opts.onDelta(reply);
    return reply;
  });
  consoleCalls.length = 0;
});

afterEach(() => {
  process.env = { ...originalEnv };
});

describe("试一条: what it asks", () => {
  it("asks at most three, the longest overdue first, and skips what was just shown", async () => {
    const ids: number[] = [];
    for (const days of [5, 7, 3, 6, 4]) ids.push((await active({}, days)).id);
    const [five, seven, three, six, four] = ids;
    expect(await tryIds()).toEqual([seven, six, five]);
    expect(await tryIds(`?exclude=${seven},${five}`)).toEqual([six, four, three]);
    expect(await tryIds(`?exclude=${ids.join(",")}`)).toEqual([]);
    expect(await tryIds("?exclude=abc,,")).toEqual([seven, six, five]);
  });

  it("asks only active, non-graduated, non-snoozed entries", async () => {
    await seed();
    await seed({ status: "retired", intent: INTENT });
    await active({ snoozedUntil: Date.now() + DAY }, 5);
    const dueNow = await active({}, 0);
    expect(await tryIds()).toEqual([dueNow.id]);
  });

  it("returns scenario-first prompt and never falls back to raw English when cues are missing", async () => {
    const first = await active({ nextScene: SCENE, gloss: "softens busy" }, 7);
    const plain = await active({ text: "Fair enough.", focus: null, intent: null, aiIntent: "表示认可" }, 5);
    const unannotated = await active({ text: "I put so much energy into preparing.", focus: null, intent: null, aiIntent: null, nextScene: null }, 3);
    const res = await req("/try");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { items } = (await res.json()) as TryResponse;
    expect(items).toEqual([
      {
        id: first.id,
        prompt: SCENE,
        cue: "need",
        scene: SCENE,
        intent: INTENT,
        aiIntent: null,
        text: first.text,
        focus: first.focus,
        gloss: "softens busy",
        level: 0,
        dueAt: first.activeSince,
        hasScene: true,
      },
      {
        id: plain.id,
        prompt: "表示认可",
        cue: "need",
        scene: null,
        intent: "",
        aiIntent: "表示认可",
        text: "Fair enough.",
        focus: null,
        gloss: null,
        level: 0,
        dueAt: plain.activeSince,
        hasScene: false,
      },
      {
        id: unannotated.id,
        prompt: "",
        cue: "none",
        scene: null,
        intent: "",
        aiIntent: null,
        text: "I put so much energy into preparing.",
        focus: null,
        gloss: null,
        level: 0,
        dueAt: unannotated.activeSince,
        hasScene: false,
      },
    ]);
  });
});

describe("试一条: the scene an entry came from", () => {
  const scene = (id: number) => req(`/${id}/scene`);

  it("blanks the focus wherever it stands, however it is cased or spaced", async () => {
    const e = await active(
      { text: `I'm kind of ${MARKER} right now. Kind  of\n${MARKER.toUpperCase()}, really.`, focus: `kind of ${MARKER}` },
      5,
      { textBefore: `Are you KIND OF ${MARKER} too?` },
    );
    await add(e.id, "met", Date.now(), { text: `still kind of ${MARKER}` });
    const res = await scene(e.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      scene: "I'm ____ right now. ____, really.",
      before: "Are you ____ too?",
    } satisfies SceneResponse);
    expect(await rowsOf(e.id)).toHaveLength(2);
  });

  it("has no scene without a focus, without the focus in the sentence, or with nothing left around it", async () => {
    const cases = [
      await active({ focus: null }),
      await active({ focus: "sort of" }),
      await active({ text: "Kind of swamped.", focus: "kind of swamped" }),
    ];
    for (const e of cases) {
      const res = await scene(e.id);
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: "NO_SCENE" });
    }
    expect((await json<TryResponse>(req("/try"))).items.map((i) => i.hasScene)).toEqual([false, false, false]);
    const led = await active({ text: "Kind of swamped.", focus: "kind of swamped" }, 5, { textBefore: "How's your week?" });
    expect(await json(scene(led.id))).toEqual({ scene: "____.", before: "How's your week?" });

    const gone = await scene(999);
    expect(gone.status).toBe(404);
    expect(await gone.json()).toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("试一条: an answer", () => {
  const SENTENCE = "I'm kind of swamped today.";

  it("stores the sentence, judges it with honest comparison, and returns answer + nextDueAt", async () => {
    const e = await active({ gloss: "softens it" });
    model.mockResolvedValueOnce(USED);
    const before = Date.now();
    const { res, body } = await attempt(e.id);
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const [, row] = await rowsOf(e.id);
    expect(row).toMatchObject({ kind: "attempt", text: SENTENCE, cue: "need", outcome: "pass" });
    const feedback = JSON.parse(row.feedback!) as AttemptFeedback;
    expect(feedback).toMatchObject({
      prompt: INTENT,
      status: "done",
      used: true,
      conveyed: true,
      comparison: "Natural and idiomatic.",
      rewrites: [],
    });
    expect(feedback.judgedAt).toBeGreaterThanOrEqual(before);
    expect(body).toEqual({
      encounterId: row.id,
      status: "done",
      verdict: "used",
      outcome: "pass",
      overturned: false,
      comparison: "Natural and idiomatic.",
      rewrites: [],
      answer: { text: e.text, focus: e.focus, gloss: "softens it" },
      intent: INTENT,
      counted: true,
      nextDueAt: row.createdAt + DAY,
    } satisfies AttemptResponse);
    expect(await detailOf(e.id)).toMatchObject({ produced: true, masked: false, level: 1 });
  });

  it("never withholds the answer even on misses or revealed warm-ups, and marks revealed warm-ups counted=false", async () => {
    const e = await active({ gloss: "softens it" });
    model.mockResolvedValueOnce(USED);
    const { body: warmUp } = await attempt(e.id, { cue: "revealed" });
    expect(warmUp).toMatchObject({
      status: "done",
      outcome: "pass",
      counted: false,
      answer: { text: e.text, focus: e.focus, gloss: "softens it" },
    });
    expect((await detailOf(e.id)).level).toBe(0);

    model.mockResolvedValueOnce(MISSED);
    const { body: miss } = await attempt(e.id, { cue: "none", prompt: SCENE });
    expect(miss).toMatchObject({
      status: "done",
      verdict: "missed",
      outcome: "fail",
      counted: false,
      comparison: MISSED.comparison,
      rewrites: MISSED.rewrites,
      answer: { text: e.text, focus: e.focus, gloss: "softens it" },
    });
  });

  it("refuses non-active entries and bad input", async () => {
    const seenEntry = await seed();
    expect((await attempt(seenEntry.id)).res.status).toBe(409);

    const e = await active();
    for (const over of [{ text: " \n" }, { cue: "masked" }, { prompt: "" }, { text: "a".repeat(2001) }]) {
      const { res, body } = await attempt(e.id, over as Partial<AttemptRequest>);
      expect(res.status).toBe(400);
      expect(body).toEqual({ error: "Invalid request", code: "VALIDATION_ERROR" });
    }
    expect(model).not.toHaveBeenCalled();
  });

  it("keeps the sentence when judgement fails and fills the same row on retry", async () => {
    const e = await active({ gloss: "softens it" });
    model.mockRejectedValueOnce(new Error("upstream timeout"));
    const { res, body } = await attempt(e.id);
    expect(res.status).toBe(201);
    expect(body).toMatchObject({
      encounterId: expect.any(Number),
      status: "failed",
      verdict: null,
      outcome: null,
      counted: false,
      answer: { text: e.text, focus: e.focus, gloss: "softens it" },
    });
    const [, row] = await rowsOf(e.id);
    expect(printed()).toContain(`[expressions] judge #${row.id} failed: timeout`);

    model.mockResolvedValueOnce(USED);
    const again = await judgeAgain(row.id);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({
      encounterId: row.id,
      status: "done",
      verdict: "used",
      outcome: "pass",
      counted: true,
    });

    model.mockClear();
    expect(await json(judgeAgain(row.id))).toMatchObject({ status: "done", outcome: "pass" });
    expect(model).not.toHaveBeenCalled();
  });

  it("lets the first of two overlapping judgements stand", async () => {
    const e = await active();
    model.mockRejectedValueOnce(new Error("down"));
    const { body } = await attempt(e.id);
    const answers: ((value: unknown) => void)[] = [];
    model.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const [first, second] = [judgeAgain(body.encounterId), judgeAgain(body.encounterId)];
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]({ ...MISSED, nextScene: null });
    expect(await json(second)).toMatchObject({ outcome: "fail", verdict: "missed" });
    answers[0](USED);
    expect(await json(first)).toMatchObject({ outcome: "fail", verdict: "missed" });
    expect((await entry(e.id)).nextScene).toBeNull();
  });
});

describe("试一条: the user's verdict (overturn)", () => {
  it("cannot be given before the model's", async () => {
    const e = await active();
    model.mockRejectedValueOnce(new Error("down"));
    const { body } = await attempt(e.id);
    const res = await overturn(body.encounterId, "pass");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "NOT_JUDGED" });
  });

  it("replaces the outcome both ways and recomputes counted + nextDueAt", async () => {
    const e = await active({ gloss: "softens it" });
    model.mockResolvedValueOnce(MISSED);
    const { body } = await attempt(e.id);
    expect(body).toMatchObject({ outcome: "fail", counted: false });

    const passed = await json<AttemptResponse>(overturn(body.encounterId, "pass"));
    expect(passed).toMatchObject({
      encounterId: body.encounterId,
      status: "done",
      verdict: "missed",
      outcome: "pass",
      overturned: true,
      counted: true,
      answer: { text: e.text, focus: e.focus, gloss: "softens it" },
    });
    expect(await feedbackOf(body.encounterId)).toMatchObject({ modelOutcome: "fail", overturned: true });

    const reverted = await json<AttemptResponse>(overturn(body.encounterId, "fail"));
    expect(reverted).toMatchObject({ outcome: "fail", overturned: false, counted: false });
  });
});

describe("对谈 (JSON mode, history, idempotency, thread management)", () => {
  it("passes the opening turn and the latest eleven turns as history", async () => {
    const first = await heard({ said: "Turn 0 opening" });
    for (let i = 1; i <= 14; i++) await heard({ said: `Turn ${i}`, thread: first.thread });
    const lastCall = streamModel.mock.calls.at(-1)![1];
    const parsed = JSON.parse(lastCall.user) as { history: { said: string; reply: string }[] };
    expect(parsed.history).toHaveLength(12);
    expect(parsed.history[0].said).toBe("Turn 0 opening");
    expect(parsed.history.at(-1)!.said).toBe("Turn 13");
  });

  it("reuses a saved messageId and returns 404 for a missing thread", async () => {
    const messageId = randomUUID();
    const first = await heard({ said: "Same message", messageId });
    const second = await heard({ said: "Same message", messageId });
    expect(second.id).toBe(first.id);
    expect(streamModel).toHaveBeenCalledTimes(1);

    const missing = await say({ said: "Hello", thread: 999999 });
    expect(missing.status).toBe(404);
    expect(streamModel).toHaveBeenCalledTimes(1);
  });

  it("lists conversations latest first and deletes a conversation while keeping timeline rows", async () => {
    const target = await active({ focus: "swamped" });
    const first = await heard({ said: "I feel swamped today." });
    const second = await heard({ said: "Second thread opening" });

    const list = await json<TalkListResponse>(req("/talk"));
    expect(list.threads.map((t) => t.thread)).toEqual([second.thread, first.thread]);
    expect(list.threads[1].title).toBe("I feel swamped today.");

    const del = await req(`/talk/${first.thread}`, { method: "DELETE" });
    expect(del.status).toBe(204);
    expect((await req(`/talk/${first.thread}`)).status).toBe(404);
    // Spontaneous `used` encounter stays on the expression's timeline.
    expect((await rowsOf(target.id)).some((r) => r.kind === "used")).toBe(true);
  });

  it("reads legacy coached turns gracefully with coached=true and usedExpressions=[]", async () => {
    const threadRow = await db.insert(talkThreads).values({ createdAt: Date.now() }).returning().get();
    await db.insert(talkTurns).values({
      thread: threadRow.id,
      said: "Old message",
      reply: "Old reply",
      createdAt: Date.now(),
      notes: JSON.stringify({
        fix: { text: "Better phrasing", why: "clearer" },
        rewrites: [],
        fresh: [],
        mine: [],
        searched: 0,
        total: 0,
      }),
    });
    const res = await json<TalkThreadResponse>(req(`/talk/${threadRow.id}`));
    expect(res.turns[0]).toMatchObject({
      coached: true,
      fix: { text: "Better phrasing", why: "clearer" },
      usedExpressions: [],
    });
  });
});

describe("帮我挑", () => {
  const PASTED = [
    "Me: I very busy this week, can not come.",
    `AI: You could say: "I'm swamped this week, so I can't make it."`,
    "Me: thanks",
  ].join("\n");

  it("keeps only what stands in the paste word for word, three at most, and stores nothing", async () => {
    await seed();
    model.mockResolvedValueOnce({
      picks: [
        { text: "  I'm swamped this week, so I can't make it. ", before: " I very busy this week, can not come.", why: "a natural rewrite" },
        { text: "I'm snowed under this week.", before: null, why: "the model's own sentence" },
        { text: "thanks", before: "something the model wrote", why: "w" },
        { text: " ", why: "nothing" },
        { text: "can not come" },
        { text: "Me: thanks", before: null, why: "a fourth" },
      ],
    });
    const res = await post("/pick", { text: PASTED });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      picks: [
        { text: "I'm swamped this week, so I can't make it.", before: "I very busy this week, can not come.", why: "a natural rewrite" },
        { text: "thanks", before: null, why: "w" },
        { text: "can not come", before: null, why: "" },
      ],
    } satisfies PickResponse);
    expect(await rows()).toHaveLength(1);
    expect(await db.select().from(expressions).all()).toHaveLength(1);
  });

  it("offers nothing longer than an entry takes and returns 502 on model error", async () => {
    const long = "a".repeat(4001);
    model.mockResolvedValueOnce({
      picks: [
        { text: long, before: null, why: "too long to keep" },
        { text: "it dawned on me", before: long, why: "fine" },
      ],
    });
    expect(await json(post("/pick", { text: `${long}\nYou could say: it dawned on me.` }))).toEqual({
      picks: [{ text: "it dawned on me", before: null, why: "fine" }],
    });

    model.mockRejectedValueOnce(new Error("not configured"));
    const failRes = await post("/pick", { text: PASTED });
    expect(failRes.status).toBe(502);
    expect(await failRes.json()).toEqual({ error: "Picking failed", code: "PICK_FAILED" });
  });
});

describe("首页的数 (v4 stats)", () => {
  const stats = () => json<StatsResponse>(req("/stats"));

  it("returns zeros in an empty library", async () => {
    expect(await stats()).toEqual({ active: 0, due: 0, produced: 0, graduated: 0, usedInTalk: 0 });
  });

  it("counts active, due, produced, graduated, and usedInTalk accurately", async () => {
    await seed(); // seen
    const dueEntry = await active({}, 2); // active, due
    const snoozed = await active({ snoozedUntil: Date.now() + 2 * DAY }, 2); // active, not due
    const talked = await active({}, 5); // active, used in talk (now level 1, due in +1d so not due)
    await add(talked.id, "used", Date.now(), { outcome: "pass" });

    const grad = await active({}, 30);
    let t = grad.activeSince!;
    for (const d of [0, 1, 3, 7]) {
      t += d * DAY;
      await add(grad.id, "attempt", t, { cue: "need", outcome: "pass" });
    }

    expect(dueEntry.id).toBeGreaterThan(0);
    expect(snoozed.id).toBeGreaterThan(0);
    expect(await stats()).toEqual({
      active: 4,
      due: 1,
      produced: 2,
      graduated: 1,
      usedInTalk: 1,
    });
  });
});

describe("what the routes of 对谈 and 试一条 print", () => {
  it("never includes the user's text or the model's, on any route or failure", async () => {
    const e = await active({ text: `I'm kind of ${MARKER}.`, focus: `kind of ${MARKER}` });
    model.mockRejectedValueOnce(new Error(`upstream echoed ${MARKER}`));
    await attempt(e.id, { text: `my sentence ${MARKER}` });
    streamModel.mockRejectedValueOnce(new Error(`upstream echoed ${MARKER}`));
    await say({ said: `message ${MARKER}` });
    model.mockRejectedValueOnce(new Error(`upstream echoed ${MARKER}`));
    await post("/pick", { text: `paste ${MARKER}` });
    expect(printed()).not.toContain(MARKER);
  });
});
