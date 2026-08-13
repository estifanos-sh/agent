/// <reference types="vite/client" />

import { createFunctionHandle, makeFunctionReference } from "convex/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import { action } from "./_generated/server.js";
import type { Id } from "./_generated/dataModel.js";
import { initConvexTest } from "./setup.test.js";
import { digest } from "./runs.js";
import { v } from "convex/values";
import { vMessage } from "../validators.js";

const vModelInputMessage = v.object({
  id: v.string(),
  order: v.number(),
  stepOrder: v.number(),
  message: v.union(vMessage, v.null()),
  fileIds: v.array(v.string()),
});

export const testModel = action({
  args: {
    runId: v.string(),
    input: v.object({ messages: v.array(vModelInputMessage) }),
    config: v.object({ revision: v.string(), value: v.any() }),
    idempotencyKey: v.string(),
  },
  returns: v.object({
    kind: v.literal("success"),
    output: v.object({
      message: v.object({ role: v.literal("assistant"), content: v.string() }),
      text: v.string(),
    }),
  }),
  handler: async (_ctx, args) => {
    const config = args.config.value as { prefix?: string };
    const prompt = args.input.messages.at(-1) as {
      message: { content: string };
    };
    const text = `${config.prefix ?? ""}${prompt.message.content}`;
    return {
      kind: "success" as const,
      output: { message: { role: "assistant" as const, content: text }, text },
    };
  },
});

afterEach(() => vi.useRealTimers());

async function setup() {
  const t = initConvexTest();
  const thread = await t.mutation(api.threads.createThread, { userId: "u1" });
  const model = makeFunctionReference<"action">("runs.test:testModel");
  const handle = await t.run(() => createFunctionHandle(model));
  const args = {
    threadId: thread._id as Id<"threads">,
    idempotencyKey: "intent-1",
    agentName: "support",
    message: { role: "user" as const, content: "hello" },
    modelHandle: handle,
    modelRevision: "support/v1",
    modelConfig: { prefix: "reply: " },
    selectionLimit: 100,
  };
  return { t, thread, args };
}

describe("v2 durable runs", () => {
  test("semantic digests preserve Convex special values", async () => {
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const digestA = await digest({
      bigint: 1n,
      bytes,
      nan: Number.NaN,
      infinity: Infinity,
      negativeZero: -0,
    });
    const digestB = await digest({
      negativeZero: 0,
      infinity: Infinity,
      nan: Number.NaN,
      bytes,
      bigint: 1n,
    });
    expect(digestA).toMatch(/^[a-f0-9]{64}$/);
    expect(digestA).not.toBe(digestB);
  });

  test("the bounded input ignores older rows but detects changes inside its window", async () => {
    const { t, args } = await setup();
    const old = await t.mutation(api.messages.addMessages, {
      threadId: args.threadId,
      messages: Array.from({ length: 101 }, (_, i) => ({
        message: { role: "user" as const, content: `old-${i}` },
      })),
    });
    const run = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "bounded",
      message: { role: "user", content: "latest" },
    });
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.run((ctx) =>
      ctx.db.patch("messages", old.messages[0]._id as Id<"messages">, {
        message: { role: "user", content: "outside-window" },
      }),
    );
    expect(
      await t.mutation(internal.runs.prepare, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).not.toBeNull();
    await t.run((ctx) =>
      ctx.db.patch("messages", run.promptMessageId as Id<"messages">, {
        message: { role: "user", content: "inside-window" },
      }),
    );
    expect(
      await t.mutation(internal.runs.prepare, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).toBeNull();
  });

  test("the checkpoint boundary excludes later same-order rows before applying the limit", async () => {
    const { t, args } = await setup();
    const run = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "same-order-boundary",
    });
    await t.mutation(api.messages.addMessages, {
      threadId: args.threadId,
      promptMessageId: run.promptMessageId,
      messages: Array.from({ length: 101 }, (_, index) => ({
        message: { role: "assistant" as const, content: `later-${index}` },
      })),
    });
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    expect(
      await t.mutation(internal.runs.prepare, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).not.toBeNull();
  });

  test("the exactly-once reconciler recovers a missed initial drive", async () => {
    const { t, args } = await setup();
    const run = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "missed-drive",
    });
    const scheduledBefore = await t.run((ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    await t.mutation(internal.runs.recover, { runId: run._id });
    const scheduledAfter = await t.run((ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    expect(scheduledAfter).toHaveLength(scheduledBefore.length + 2);
    // Execute the freshly enqueued work without ever running the original schedule.
    await t.action(internal.runs.drive, { runId: run._id });
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "completed",
    });
  });

  test("executes once and atomically commits canonical assistant output", async () => {
    vi.useFakeTimers();
    const { t, thread, args } = await setup();
    const run = await t.mutation(api.runs.start, args);
    vi.runOnlyPendingTimers();
    await t.finishInProgressScheduledFunctions();
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "completed",
    });
    const messages = await t.query(api.messages.listMessagesByThreadId, {
      threadId: thread._id as Id<"threads">,
      order: "asc",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(messages.page.map((message) => message.message)).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "reply: hello" },
    ]);
    expect(messages.page[1].agentName).toBe("support");
  });

  test("idempotency key anchors one prompt", async () => {
    const { t, thread, args } = await setup();
    const one = await t.mutation(api.runs.start, args);
    const two = await t.mutation(api.runs.start, {
      ...args,
      message: { role: "user", content: "different" },
    });
    expect(two._id).toBe(one._id);
    const messages = await t.query(api.messages.listMessagesByThreadId, {
      threadId: thread._id as Id<"threads">,
      order: "asc",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(messages.page).toHaveLength(1);
  });

  test("only pre-dispatch leases are reclaimable", async () => {
    const { t, args } = await setup();
    const run = await t.mutation(api.runs.start, args);
    const first = await t.mutation(internal.runs.claim, { runId: run._id });
    if (first.kind !== "claimed") throw new Error("expected initial claim");
    await t.run((ctx) =>
      ctx.db.patch("generations", first.generationId, { leaseExpiresAt: 0 }),
    );
    expect(first).toMatchObject({ kind: "claimed", fence: 1 });
    const second = await t.mutation(internal.runs.claim, { runId: run._id });
    if (second.kind !== "claimed")
      throw new Error("expected reclaimed generation");
    await t.mutation(internal.runs.markOutcomeUnknown, {
      generationId: second.generationId,
      fence: 2,
    });
    expect(await t.mutation(internal.runs.claim, { runId: run._id })).toEqual({
      kind: "not-runnable",
    });
  });

  test("changed legacy input safely stops before provider dispatch", async () => {
    const { t, args } = await setup();
    const run = await t.mutation(api.runs.start, args);
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.run((ctx) =>
      ctx.db.patch("messages", run.promptMessageId, {
        text: "mutated",
        message: { role: "user", content: "mutated" },
      }),
    );
    expect(
      await t.mutation(internal.runs.prepare, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).toBeNull();
    await t.mutation(internal.runs.markInputChanged, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "failed",
    });
  });

  test("same-fence output stages and finalizes idempotently", async () => {
    const { t, args } = await setup();
    const run = await t.mutation(api.runs.start, args);
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.markOutcomeUnknown, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    const output = {
      message: { role: "assistant" as const, content: "once" },
      text: "once",
    };
    expect(
      await t.mutation(internal.runs.stageOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
        output,
      }),
    ).toBe(true);
    expect(
      await t.mutation(internal.runs.stageOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
        output,
      }),
    ).toBe(true);
    expect(
      await t.mutation(internal.runs.finalizeOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).toBe(true);
    expect(
      await t.mutation(internal.runs.finalizeOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).toBe(true);
    expect(
      await t.mutation(internal.runs.stageOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
        output: {
          message: { role: "assistant", content: "different" },
          text: "different",
        },
      }),
    ).toBe(false);
  });

  test("cancel after dispatch is terminal while late success remains audit-only", async () => {
    const { t, args, thread } = await setup();
    const run = await t.mutation(api.runs.start, args);
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.markOutcomeUnknown, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    expect(await t.mutation(api.runs.cancel, { runId: run._id })).toMatchObject(
      {
        status: "canceled",
        cancelRequested: true,
      },
    );
    const output = {
      message: { role: "assistant" as const, content: "late" },
      text: "late",
    };
    expect(
      await t.mutation(internal.runs.stageOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
        output,
      }),
    ).toBe(true);
    expect(
      await t.mutation(internal.runs.finalizeOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).toBe(false);
    expect(
      await t.query(api.runs.getGeneration, {
        generationId: claim.generationId,
      }),
    ).toMatchObject({ status: "output_ready" });
    const messages = await t.query(api.messages.listMessagesByThreadId, {
      threadId: thread._id as Id<"threads">,
      order: "asc",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(messages.page.map((message) => message.message?.role)).toEqual([
      "user",
    ]);
  });
});
