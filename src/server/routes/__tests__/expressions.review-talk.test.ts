import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const model = vi.hoisted(() => ({
  reply: vi.fn(),
  coach: vi.fn(),
  review: vi.fn(),
  judge: vi.fn(),
  judgePractice: vi.fn(),
}));
vi.mock("../../services/expressions-ai.js", async (original) => ({
  ...(await original<typeof import("../../services/expressions-ai.js")>()),
  replyConversation: model.reply,
  coachTurn: model.coach,
  reviewConversation: model.review,
  judge: model.judge,
  judgePractice: model.judgePractice,
}));

import { eq } from "drizzle-orm";
import { app } from "../../app.js";
import { db } from "../../db/index.js";
import { encounters, expressions, sessions, settings, talkThreads, talkTurns } from "../../db/schema.js";
import { hashSessionId } from "../../middleware/auth.js";
import { loadEntry } from "../../services/expressions-view.js";
import type {
  PracticeResponse,
  StatsResponse,
  TalkListResponse,
  TalkReview,
  TalkThreadResponse,
  TalkTurn,
} from "../../../shared/expressions.js";

const HOST = "wordloom.test";
const SESSION = "v4-talk-session";
const DAY = 86_400_000;
const NOW = 1_900_000_000_000;
const originalEnv = { ...process.env };
type ReplyOptions = { onDelta: (text: string) => Promise<void> };
type NewEntry = Partial<typeof expressions.$inferInsert>;

function request(path: string, body?: unknown, method?: string) {
  const headers = new Headers({ host: HOST, origin: `https://${HOST}`, cookie: `session=${SESSION}` });
  if (body !== undefined) headers.set("content-type", "application/json");
  return app.request(`https://${HOST}/api/expressions${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function seed(over: NewEntry = {}) {
  const text = over.text ?? "It suddenly dawned on me that we missed the point.";
  const focus = over.focus === undefined ? "dawn on" : over.focus;
  const createdAt = NOW - 10 * DAY;
  const row = await db
    .insert(expressions)
    .values({
      text,
      focus,
      norm: (focus ?? text).toLowerCase(),
      createdAt,
      updatedAt: createdAt,
      status: "active",
      activeSince: NOW - 5 * DAY,
      intent: "突然意识到",
      ...over,
    })
    .returning()
    .get();
  await db.insert(encounters).values({ expressionId: row.id, kind: "met", text: row.text, createdAt });
  return row;
}

beforeEach(async () => {
  process.env.AUTH_TOKEN = "v4-token";
  process.env.AUTH_SECRET = "v4-secret";
  delete process.env.EXPRESSIONS_OPEN_LOCALLY;
  delete process.env.ALLOWED_ORIGINS;
  for (const table of [talkTurns, talkThreads, encounters, expressions, sessions, settings]) await db.delete(table);
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await db
    .insert(sessions)
    .values({ sessionId: hashSessionId(SESSION), createdAt: NOW, expiresAt: NOW + DAY, revokedAt: null });
  for (const call of Object.values(model)) call.mockReset();
  model.reply.mockImplementation(async (_material: unknown, opts: ReplyOptions) => {
    const text = "That is an interesting angle. What made you notice it?";
    await opts.onDelta(text);
    return text;
  });
});

afterEach(() => {
  process.env = { ...originalEnv };
  vi.restoreAllMocks();
});

describe("v4 talk focus, spontaneous detection, review & micro-output", () => {
  it("detects spontaneous expression usage (including inflections) and blocks echoed usage", async () => {
    const dawn = await seed({ focus: "dawn on", text: "It dawned on me later." });
    const fence = await seed({ focus: "on the fence", text: "I am on the fence about moving." });

    // Turn 1: partner reply contains "on the fence"
    model.reply.mockImplementationOnce(async (_m: unknown, opts: ReplyOptions) => {
      const reply = "Sounds like you are still on the fence about it.";
      await opts.onDelta(reply);
      return reply;
    });
    const t1Res = await request("/talk", { said: "I am thinking about changing jobs.", focusIds: [dawn.id, fence.id] });
    expect(t1Res.status).toBe(201);
    const t1 = (await t1Res.json()) as TalkTurn;
    expect(t1.usedExpressions).toEqual([]);

    // Turn 2: learner uses "dawned on" spontaneously (inflected!) AND echoes "on the fence" from turn 1 reply
    const t2Res = await request("/talk", {
      said: "Yes, I am on the fence, though it dawned on me yesterday that I need more autonomy.",
      thread: t1.thread,
    });
    expect(t2Res.status).toBe(201);
    const t2 = (await t2Res.json()) as TalkTurn;
    expect(t2.usedExpressions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: dawn.id, counted: true }),
        expect.objectContaining({ id: fence.id, counted: false }),
      ]),
    );

    // Only the spontaneous use created a `used` encounter and promoted level.
    const dawnEntry = (await loadEntry(dawn.id))!;
    const fenceEntry = (await loadEntry(fence.id))!;
    expect(dawnEntry.folded.level).toBe(1);
    expect(dawnEntry.folded.usedInTalk).toBe(1);
    expect(fenceEntry.folded.level).toBe(0);
    expect(fenceEntry.folded.usedInTalk).toBe(0);

    const statsRes = await request("/stats");
    const stats = (await statsRes.json()) as StatsResponse;
    expect(stats).toMatchObject({ active: 2, produced: 1, usedInTalk: 1 });
  });

  it("persists thread focus expressions and updates them via PATCH /talk/:thread/focus", async () => {
    const a = await seed({ focus: "dawn on", text: "It dawned on me." });
    const b = await seed({ focus: "brush off", text: "Don't brush it off." });
    const t1 = (await (await request("/talk", { said: "Let's talk.", focusIds: [a.id] })).json()) as TalkTurn;

    const patchRes = await request(`/talk/${t1.thread}/focus`, { focusIds: [b.id, a.id] }, "PATCH");
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { focus: TalkThreadResponse["focus"] };
    expect(patched.focus.map((f) => f.id)).toEqual([b.id, a.id]);

    const threadRes = await request(`/talk/${t1.thread}`);
    const thread = (await threadRes.json()) as TalkThreadResponse;
    expect(thread.focus.map((f) => f.id)).toEqual([b.id, a.id]);

    const listRes = await request("/talk");
    const list = (await listRes.json()) as TalkListResponse;
    expect(list.threads[0]).toMatchObject({ thread: t1.thread, focusCount: 2, reviewedAt: null });
  });

  it("generates and persists an end-of-thread review via POST /talk/:thread/review", async () => {
    const a = await seed({ focus: "dawn on", text: "It dawned on me." });
    const t1 = (await (
      await request("/talk", { said: "It dawned on me that deadlines help me focus.", focusIds: [a.id] })
    ).json()) as TalkTurn;

    model.review.mockResolvedValueOnce({
      summary: "Explored how deadlines sharpen focus.",
      gaps: [
        {
          originalSaid: "deadlines help me focus",
          intent: "截止日期反而能逼出专注力",
          naturalEnglish: "Tight deadlines actually sharpen my focus.",
          focus: "sharpen my focus",
          why: "Stronger verb collocation.",
        },
      ],
      takeaways: [
        {
          text: "That is an interesting angle.",
          focus: "interesting angle",
          intent: "夸对方的切入点有意思",
          why: "Natural conversational bridge.",
        },
      ],
      suggestedMemo: "Tends to overuse 'help me'; prefers concrete work topics.",
    });

    const revRes = await request(`/talk/${t1.thread}/review`, {});
    expect(revRes.status).toBe(200);
    const { review } = (await revRes.json()) as { review: TalkReview };
    expect(review).toMatchObject({
      summary: "Explored how deadlines sharpen focus.",
      usedIds: [a.id],
      suggestedMemo: "Tends to overuse 'help me'; prefers concrete work topics.",
      reviewedAt: NOW,
    });
    expect(review.gaps).toHaveLength(1);
    expect(review.takeaways).toHaveLength(1);

    const thread = (await (await request(`/talk/${t1.thread}`)).json()) as TalkThreadResponse;
    expect(thread.review?.summary).toBe(review.summary);
    const list = (await (await request("/talk")).json()) as TalkListResponse;
    expect(list.threads[0].reviewedAt).toBe(NOW);
  });

  it("evaluates micro-output paragraphs against 1–3 active expressions via POST /practice", async () => {
    const a = await seed({ focus: "dawn on", text: "It dawned on me." });
    const b = await seed({ focus: "on the fence", text: "I'm on the fence." });

    model.judgePractice.mockResolvedValueOnce({
      overallFeedback: "Cohesive paragraph with clear voice.",
      rewrites: [{ from: "very big decision", to: "major decision", why: "Stronger collocation." }],
      items: [
        { expressionId: a.id, used: true, natural: true, comparison: "Natural fit with past tense." },
        { expressionId: b.id, used: true, natural: true, comparison: "Used naturally after peeking." },
      ],
    });

    const res = await request("/practice", {
      expressionIds: [a.id, b.id],
      revealedIds: [b.id],
      text: "It dawned on me that this is a very big decision, so I am still on the fence.",
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as PracticeResponse;
    expect(body.overallFeedback).toBe("Cohesive paragraph with clear voice.");
    expect(body.rewrites).toHaveLength(1);
    const itemA = body.items.find((i) => i.expressionId === a.id)!;
    const itemB = body.items.find((i) => i.expressionId === b.id)!;
    expect(itemA).toMatchObject({ used: true, natural: true, outcome: "pass", counted: true, nextDueAt: NOW + DAY });
    // b was revealed before writing, so it does not advance level.
    expect(itemB).toMatchObject({ used: true, natural: true, outcome: "pass", counted: false });

    expect((await loadEntry(a.id))!.folded.level).toBe(1);
    expect((await loadEntry(b.id))!.folded.level).toBe(0);
    const allAttempts = await db.select().from(encounters).where(eq(encounters.kind, "attempt")).all();
    expect(allAttempts).toHaveLength(2);
  });
});
