import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const model = vi.hoisted(() => ({ reply: vi.fn(), coach: vi.fn(), review: vi.fn(), judge: vi.fn() }));
vi.mock("../../services/expressions-ai.js", async (original) => ({
  ...(await original<typeof import("../../services/expressions-ai.js")>()),
  replyConversation: model.reply,
  coachTurn: model.coach,
  reviewConversation: model.review,
  judge: model.judge,
}));

import { eq } from "drizzle-orm";
import { app } from "../../app.js";
import { db } from "../../db/index.js";
import { encounters, expressions, sessions, settings, talkThreads, talkTurns } from "../../db/schema.js";
import { hashSessionId } from "../../middleware/auth.js";
import type { TalkTurn } from "../../../shared/expressions.js";

const HOST = "wordloom.test";
const SESSION = "stream-session";
const DAY = 86_400_000;
const MARKER = "zq-stream-private-8821";
const originalEnv = { ...process.env };
type ReplyOptions = { onDelta: (text: string) => void | Promise<void>; signal?: AbortSignal };
type Event = { event: string; data: Record<string, unknown> };

function request(path: string, body?: unknown, stream = false, cookie = true, method?: string) {
  const headers = new Headers({ host: HOST, origin: `https://${HOST}`, "x-real-ip": "203.0.113.7" });
  if (cookie) headers.set("cookie", `session=${SESSION}`);
  if (stream) headers.set("accept", "text/event-stream");
  if (body !== undefined) headers.set("content-type", "application/json");
  return app.request(`https://${HOST}/api/expressions${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const say = (body: unknown = { said: "What do you think?" }) => request("/talk", body, true);
const turns = () => db.select().from(talkTurns).orderBy(talkTurns.id).all();
const usedRows = () => db.select().from(encounters).where(eq(encounters.kind, "used")).orderBy(encounters.id).all();

function events(text: string): Event[] {
  return text
    .replace(/\r/g, "")
    .split("\n\n")
    .flatMap((part) => {
      const lines = part.split("\n");
      const event = lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
      const data = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      return event && data ? [{ event, data: JSON.parse(data) as Record<string, unknown> }] : [];
    });
}
const deltas = (all: Event[]) => all.filter((event) => event.event === "delta").map((event) => event.data.text).join("");
const done = (all: Event[]) => all.find((event) => event.event === "done")?.data.turn as TalkTurn;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((ok) => {
    resolve = ok;
  });
  return { promise, resolve };
}
function reply(pieces: string[]) {
  model.reply.mockImplementationOnce(async (_material: unknown, opts: ReplyOptions) => {
    for (const piece of pieces) await opts.onDelta(piece);
    return pieces.join("");
  });
}
async function seed(target: string, active = true) {
  const createdAt = Date.now() - 10 * DAY;
  const [row] = await db
    .insert(expressions)
    .values({
      text: target,
      norm: target.trim().toLowerCase(),
      focus: null,
      createdAt,
      updatedAt: createdAt,
      ...(active ? { status: "active", intent: "我想说一种情况", activeSince: createdAt } : {}),
    })
    .returning();
  await db.insert(encounters).values({ expressionId: row.id, kind: "met", text: target, createdAt, occurredAt: createdAt });
  return row;
}
async function past(count: number) {
  const now = Date.now() - DAY;
  const threadRow = await db.insert(talkThreads).values({ createdAt: now }).returning().get();
  await db.insert(talkTurns).values(
    Array.from({ length: count }, (_, i) => ({
      thread: threadRow.id,
      said: `An earlier idea ${i}.`,
      reply: `An earlier answer ${i}.`,
      createdAt: now + i,
      notes: JSON.stringify({ coached: false, fix: null, rewrites: [], fresh: [], usedExpressions: [] }),
    })),
  );
  return threadRow.id;
}

beforeEach(async () => {
  process.env.AUTH_TOKEN = "stream-token";
  process.env.AUTH_SECRET = "stream-secret";
  delete process.env.EXPRESSIONS_OPEN_LOCALLY;
  delete process.env.ALLOWED_ORIGINS;
  for (const table of [talkTurns, talkThreads, encounters, expressions, sessions, settings]) await db.delete(table);
  const now = Date.now();
  await db
    .insert(sessions)
    .values({ sessionId: hashSessionId(SESSION), createdAt: now, expiresAt: now + DAY, revokedAt: null });
  for (const call of Object.values(model)) call.mockReset();
  model.coach.mockResolvedValue({ fix: null, rewrites: [], fresh: [] });
});
afterEach(() => {
  process.env = { ...originalEnv };
  vi.restoreAllMocks();
});

describe("对谈 v4 流式回复与按需精析", () => {
  it("streams directly without buffering or blanking active expressions and without auto-coaching", async () => {
    const active = await seed("kind of swamped", true);
    reply(["You seem kind ", "of swa", "mped today.", " Keep going."]);
    const res = await say({ said: "I am kind of swamped with deadlines." });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    const all = events(await res.text());
    expect(deltas(all)).toBe("You seem kind of swamped today. Keep going.");
    expect(all.at(-1)?.event).toBe("done");
    expect(done(all)).toMatchObject({
      reply: "You seem kind of swamped today. Keep going.",
      coached: false,
      fix: null,
      rewrites: [],
      fresh: [],
      usedExpressions: [{ id: active.id, counted: true }],
    });
    expect(model.coach).not.toHaveBeenCalled();
    expect(await usedRows()).toHaveLength(1);
  });

  it("coaches a saved turn on demand, validates rewrites/fresh, and is idempotent on repeat calls", async () => {
    reply(["That sounds like a solid plan. Let's put a pin in it for now."]);
    const all = events(await (await say({ said: "I want to talk about this more later." })).text());
    const turn = done(all);
    expect(turn.coached).toBe(false);

    model.coach.mockResolvedValueOnce({
      fix: { text: "Let's circle back to this later.", why: "More idiomatic in conversation." },
      rewrites: [
        { from: "talk about this more", to: "revisit this", why: "More concise." },
        { from: "not in said", to: "ignored", why: "Should be dropped." },
      ],
      fresh: [{ text: "put a pin in it", why: "Useful phrase for pausing a topic." }],
    });

    const coachRes = await request(`/talk/turn/${turn.id}/coach`, {});
    expect(coachRes.status).toBe(200);
    const coached = (await coachRes.json()) as TalkTurn;
    expect(coached).toMatchObject({
      id: turn.id,
      coached: true,
      fix: { text: "Let's circle back to this later." },
      rewrites: [{ from: "talk about this more", to: "revisit this" }],
      fresh: [{ text: "Let's put a pin in it for now.", focus: "put a pin in it" }],
    });

    // Second call returns cached coaching without calling the model again.
    const again = await request(`/talk/turn/${turn.id}/coach`, {});
    expect(again.status).toBe(200);
    expect(model.coach).toHaveBeenCalledTimes(1);
  });

  it("returns 502 COACH_FAILED when on-demand coaching fails without leaking private text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    reply(["Let's look at the idea together."]);
    const turn = done(events(await (await say({ said: `A thought ${MARKER}` })).text()));
    model.coach.mockRejectedValueOnce(new Error(`upstream echoed ${MARKER}`));
    const res = await request(`/talk/turn/${turn.id}/coach`, {});
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "COACH_FAILED", reason: "failed" });
    expect(warn.mock.calls.flat().join(" ")).not.toContain(MARKER);
  });

  it("shares one on-demand coaching request between concurrent callers", async () => {
    reply(["A saved reply."]);
    const turn = done(events(await (await say()).text()));
    const coaching = deferred<{ fix: null; rewrites: []; fresh: [] }>();
    model.coach.mockReturnValueOnce(coaching.promise);
    const reqs = [request(`/talk/turn/${turn.id}/coach`, {}), request(`/talk/turn/${turn.id}/coach`, {})];
    await vi.waitFor(() => expect(model.coach).toHaveBeenCalledTimes(1));
    coaching.resolve({ fix: null, rewrites: [], fresh: [] });
    const answers = await Promise.all(reqs);
    expect(answers.map((r) => r.status)).toEqual([200, 200]);
    expect(model.coach).toHaveBeenCalledTimes(1);
  });

  it("reports a reply failure with a fixed reason and writes nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    model.reply.mockRejectedValueOnce(new Error(`upstream echoed ${MARKER}`));
    const all = events(await (await say({ said: `A thought ${MARKER}` })).text());
    expect(all).toEqual([{ event: "error", data: expect.objectContaining({ code: "TALK_FAILED", reason: "failed" }) }]);
    expect(JSON.stringify(all)).not.toContain(MARKER);
    expect(warn.mock.calls.flat().join(" ")).not.toContain(MARKER);
    expect(await turns()).toEqual([]);
  });

  it("aborts the upstream request when the reader disconnects, without writing a partial reply", async () => {
    let upstream: AbortSignal | undefined;
    model.reply.mockImplementationOnce(async (_material: unknown, opts: ReplyOptions) => {
      upstream = opts.signal;
      await opts.onDelta("Started a visible reply.");
      return new Promise<string>((_resolve, reject) => {
        if (upstream?.aborted) reject(upstream.reason);
        else upstream?.addEventListener("abort", () => reject(upstream!.reason), { once: true });
      });
    });
    const res = await say();
    const reader = res.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    await vi.waitFor(() => expect(upstream?.aborted).toBe(true));
    expect(await turns()).toEqual([]);
  });

  it("rejects bad requests and a missing conversation before opening a stream", async () => {
    for (const body of [{ said: " " }, { said: "x".repeat(4001) }, { said: "Hello.", thread: 1.5 }]) {
      const res = await say(body);
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/json");
    }
    const missing = await say({ said: "Hello.", thread: 123456789 });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: "NOT_FOUND" });
    expect(model.reply).not.toHaveBeenCalled();
  });

  it("requires the same private guard for streaming as for ordinary conversation", async () => {
    const res = await request("/talk", { said: "Hello." }, true, false);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "AUTH_REQUIRED" });
    expect(model.reply).not.toHaveBeenCalled();
  });

  it("does not recreate a conversation deleted while the reply was streaming", async () => {
    const thread = await past(1);
    const released = deferred<void>();
    model.reply.mockImplementationOnce(async (_material: unknown, opts: ReplyOptions) => {
      await opts.onDelta("A reply that is still ");
      await released.promise;
      await opts.onDelta("being written.");
      return "A reply that is still being written.";
    });
    const res = await say({ said: "Another thought.", thread });
    const body = res.text();
    await vi.waitFor(() => expect(model.reply).toHaveBeenCalledTimes(1));
    expect((await request(`/talk/${thread}`, undefined, false, true, "DELETE")).status).toBe(204);
    released.resolve();
    const all = events(await body);
    expect(all.at(-1)).toMatchObject({ event: "error", data: { code: "NOT_FOUND" } });
    expect(await turns()).toEqual([]);
  });
});
