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
import { Agent, appendLiveOutput } from "../index.js";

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
    generationId: v.string(),
    sequence: v.number(),
    invocationKey: v.string(),
    input: v.object({ messages: v.array(vModelInputMessage) }),
    config: v.object({ revision: v.string(), value: v.any() }),
    runIdempotencyKey: v.string(),
    liveOutput: v.object({ fence: v.number() }),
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
  test("live projection failures cannot poison the durable model result", async () => {
    const runMutation = vi
      .fn()
      .mockRejectedValue(new Error("projection unavailable"));
    expect(
      await appendLiveOutput({ runMutation } as never, {} as never, {
        generationId: "generation",
        fence: 1,
        text: "delta",
      }),
    ).toBe(false);
  });

  test("the public Agent starts a typed durable Run", async () => {
    const t = initConvexTest();
    const thread = await t.mutation(api.threads.createThread, { userId: "u1" });
    const agent = new Agent(api as never, {
      name: "support",
      model: makeFunctionReference("runs.test:testModel") as never,
      modelConfig: {
        revision: "support/v1",
        validator: v.object({ prefix: v.string() }),
        value: { prefix: "public: " },
      },
      recentMessages: 7,
    });

    const run = await t.run((ctx) =>
      agent.runs.start(ctx as never, {
        threadId: thread._id,
        idempotencyKey: "public-api",
        message: { role: "user", content: "hello" },
      }),
    );

    expect(run).toMatchObject({ status: "queued", agentName: "support" });
    expect(
      await t.run((ctx) =>
        agent.runs.getGeneration(ctx as never, {
          generationId: run.activeGenerationId!,
        }),
      ),
    ).toMatchObject({
      status: "queued",
      modelRevision: "support/v1",
      sequence: 0,
    });
    expect(
      await t.run(async (ctx) => {
        const generation = await ctx.db.get(
          "generations",
          run.activeGenerationId! as Id<"generations">,
        );
        return (
          generation &&
          (await ctx.db.get("generationInputs", generation.inputId))
        );
      }),
    ).toMatchObject({ selectionLimit: 7 });
  });

  test("start accepts only a user prompt at the generated API boundary", async () => {
    const { t, args } = await setup();
    await expect(
      t.mutation(api.runs.start as any, {
        ...args,
        message: { role: "assistant", content: "not a prompt" },
      }),
    ).rejects.toThrow();
  });

  test("a deleting thread cannot accept a new Run", async () => {
    const { t, thread, args } = await setup();
    await t.run((ctx) =>
      ctx.db.patch("threads", thread._id as Id<"threads">, { deleting: true }),
    );
    await expect(t.mutation(api.runs.start, args)).rejects.toThrow(
      "Thread not found or is being deleted",
    );
  });

  test("dispatch atomically rejects a thread that began deleting before the provider boundary", async () => {
    const { t, thread, args } = await setup();
    const run = await t.mutation(api.runs.start, args);
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.run((ctx) =>
      ctx.db.patch("threads", thread._id as Id<"threads">, { deleting: true }),
    );

    expect(
      await t.mutation(internal.runs.dispatch, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).toEqual({ kind: "not-runnable" });
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "running",
    });
    expect(
      await t.query(api.runs.getGeneration, {
        generationId: claim.generationId,
      }),
    ).toMatchObject({ status: "dispatching" });
  });

  test("dispatch atomically stops when the checkpoint prompt is no longer successful", async () => {
    const { t, args } = await setup();
    const run = await t.mutation(api.runs.start, args);
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.run((ctx) =>
      ctx.db.patch("messages", run.promptMessageId, {
        status: "failed",
        error: "retracted before dispatch",
      }),
    );

    expect(
      await t.mutation(internal.runs.dispatch, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).toEqual({ kind: "input-changed" });
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "failed",
      error: "Generation input changed",
    });
    expect(
      await t.query(api.runs.getGeneration, {
        generationId: claim.generationId,
      }),
    ).toMatchObject({ status: "input_changed" });
  });

  test("projects fenced text through a Run-scoped opaque cursor", async () => {
    const { t, args } = await setup();
    const run = await t.mutation(api.runs.start, args);
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    const prepared = await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    if (prepared.kind !== "prepared")
      throw new Error("expected prepared input");

    expect(prepared.liveOutput).toEqual({ fence: claim.fence });
    expect(
      await t.mutation(api.runs.appendLiveOutput, {
        generationId: claim.generationId,
        fence: prepared.liveOutput.fence,
        text: "partial reply",
      }),
    ).toBe(true);
    expect(
      await t.mutation(api.runs.appendLiveOutput, {
        generationId: claim.generationId,
        fence: prepared.liveOutput.fence - 1,
        text: "stale reply",
      }),
    ).toBe(false);
    expect(
      await t.mutation(api.runs.appendLiveOutput, {
        generationId: claim.generationId,
        fence: prepared.liveOutput.fence,
        text: " continued",
      }),
    ).toBe(true);

    const firstPage = await t.query(api.runs.readLiveOutput, {
      runId: run._id,
      generationId: claim.generationId,
      streamArgs: { cursor: null, numItems: 1 },
    });
    expect(firstPage).toMatchObject({
      page: [{ event: "partial reply" }],
      caughtUp: false,
      attempt: 0,
      status: "streaming",
    });
    const secondPage = await t.query(api.runs.readLiveOutput, {
      runId: run._id,
      generationId: claim.generationId,
      streamArgs: { cursor: firstPage.continueCursor, numItems: 1 },
    });
    expect(secondPage).toMatchObject({
      page: [{ event: " continued" }],
      caughtUp: false,
      attempt: 0,
      status: "streaming",
      streamId: firstPage.streamId,
    });
    expect(
      await t.query(api.runs.readLiveOutput, {
        runId: run._id,
        generationId: claim.generationId,
        streamArgs: { cursor: secondPage.continueCursor, numItems: 1 },
      }),
    ).toMatchObject({ page: [], caughtUp: true, status: "streaming" });

    const otherThread = await t.mutation(api.threads.createThread, {
      userId: "u1",
    });
    const otherRun = await t.mutation(api.runs.start, {
      ...args,
      threadId: otherThread._id as Id<"threads">,
      idempotencyKey: "other-live-output",
    });
    const otherGenerationId = otherRun.activeGenerationId!;
    const rebound = await t.query(api.runs.readLiveOutput, {
      runId: otherRun._id,
      generationId: otherGenerationId,
      streamArgs: { cursor: firstPage.continueCursor, numItems: 1 },
    });
    expect(rebound.streamId).not.toBe(firstPage.streamId);
    expect(rebound).toMatchObject({ page: [], caughtUp: true });

    await t.mutation(internal.runs.failKnown, {
      generationId: claim.generationId,
      fence: claim.fence,
      code: "provider_error",
      message: "provider stopped",
    });
    // The read facade reflects durable terminal state immediately, even if
    // the disposable Stream settlement callback has not run yet.
    expect(
      await t.query(api.runs.readLiveOutput, {
        runId: run._id,
        generationId: claim.generationId,
        streamArgs: { cursor: null, numItems: 10 },
      }),
    ).toMatchObject({ status: "failed", caughtUp: true });
    await t.mutation(internal.runs.settleLiveOutput, {
      generationId: claim.generationId,
      status: "failed",
      error: "provider_error: provider stopped",
    });
    // Terminal streams remain readable through the reconnect grace period;
    // expiry later starts the package-managed bounded deletion drain.
    expect(
      await t.query(api.runs.readLiveOutput, {
        runId: run._id,
        generationId: claim.generationId,
        streamArgs: { cursor: null, numItems: 10 },
      }),
    ).toMatchObject({
      page: [{ event: "partial reply" }, { event: " continued" }],
      caughtUp: true,
      status: "failed",
    });
  });

  test("deleting every live-output row leaves canonical completion intact", async () => {
    const { t, args, thread } = await setup();
    const run = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "delete-live-output",
    });
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    await t.mutation(api.runs.appendLiveOutput, {
      generationId: claim.generationId,
      fence: claim.fence,
      text: "disposable",
    });
    await t.mutation(internal.runs.stageOutput, {
      generationId: claim.generationId,
      fence: claim.fence,
      output: {
        message: { role: "assistant", content: "canonical" },
        text: "canonical",
      },
    });
    await t.mutation(internal.runs.finalizeOutput, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    const generation = await t.run((ctx) =>
      ctx.db.get("generations", claim.generationId),
    );
    const streamId = generation!.liveOutputStreamId!;
    await t.run((ctx) =>
      ctx.db.patch("generationText", streamId, { expiresAt: 0 }),
    );
    await t.mutation(internal.runs.expireLiveOutput, { streamId });

    expect(
      await t.run((ctx) => ctx.db.get("generationText", streamId)),
    ).toBeNull();
    expect(
      await t.run((ctx) => ctx.db.query("generationTextEvents").collect()),
    ).toEqual([]);
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "completed",
      finalMessageId: expect.any(String),
    });
    const messages = await t.query(api.messages.listMessagesByThreadId, {
      threadId: thread._id as Id<"threads">,
      order: "asc",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(messages.page.at(-1)?.message).toEqual({
      role: "assistant",
      content: "canonical",
    });
  });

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

  test("semantic digests ignore object key insertion order", async () => {
    const first = await digest({
      alpha: { first: 1, second: 2 },
      omega: ["a", "b"],
    });
    const second = await digest({
      omega: ["a", "b"],
      alpha: { second: 2, first: 1 },
    });
    expect(second).toBe(first);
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
      await t.mutation(internal.runs.dispatch, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).toMatchObject({ kind: "prepared" });
    await t.run((ctx) =>
      ctx.db.patch("messages", run.promptMessageId as Id<"messages">, {
        message: { role: "user", content: "inside-window" },
      }),
    );
    // Dispatch is the one-way provider boundary. A second call cannot expose
    // a fresh snapshot after the first has made the outcome ambiguous.
    expect(
      await t.mutation(internal.runs.dispatch, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).toEqual({ kind: "not-runnable" });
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
      await t.mutation(internal.runs.dispatch, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).toMatchObject({ kind: "prepared" });
  });

  test("a row limit never splits a historical tool turn", async () => {
    const { t, args } = await setup();
    await t.mutation(api.messages.addMessages, {
      threadId: args.threadId,
      messages: [
        { message: { role: "user" as const, content: "before" } },
        {
          message: {
            role: "assistant" as const,
            content: [
              {
                type: "tool-call" as const,
                input: { q: "x" },
                toolCallId: "call-1",
                toolName: "lookup",
              },
            ],
          },
        },
        {
          message: {
            role: "tool" as const,
            content: [
              {
                type: "tool-result" as const,
                result: "result",
                toolCallId: "call-1",
                toolName: "lookup",
              },
            ],
          },
        },
        { message: { role: "assistant" as const, content: "after tool" } },
      ],
    });
    const run = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "complete-tool-turns",
      selectionLimit: 2,
    });
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    const prepared = await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    if (prepared.kind !== "prepared")
      throw new Error("expected prepared input");
    expect(
      prepared?.messages.some((message) => message.message?.role === "tool"),
    ).toBe(false);
  });

  test("a truncated shard excludes older complete rows from every shard", async () => {
    const { t, args } = await setup();
    const old = await t.mutation(api.messages.addMessages, {
      threadId: args.threadId,
      messages: [{ message: { role: "user", content: "old turn" } }],
    });
    await t.mutation(api.messages.addMessages, {
      threadId: args.threadId,
      promptMessageId: old.messages[0]._id as Id<"messages">,
      messages: [
        {
          message: {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                input: { q: "old" },
                toolCallId: "old-call",
                toolName: "lookup",
              },
            ],
          },
        },
        {
          message: {
            role: "tool",
            content: [
              {
                type: "tool-result",
                result: "old result",
                toolCallId: "old-call",
                toolName: "lookup",
              },
            ],
          },
        },
      ],
    });
    const dense = await t.mutation(api.messages.addMessages, {
      threadId: args.threadId,
      messages: [{ message: { role: "user", content: "dense turn" } }],
    });
    await t.mutation(api.messages.addMessages, {
      threadId: args.threadId,
      promptMessageId: dense.messages[0]._id as Id<"messages">,
      messages: Array.from({ length: 5 }, (_, index) => ({
        message: { role: "assistant" as const, content: `dense-${index}` },
      })),
    });
    const run = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "shard-skew",
      selectionLimit: 3,
    });
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    const prepared = await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    if (prepared.kind !== "prepared")
      throw new Error("expected prepared input");
    expect(prepared?.messages.map((message) => message.message?.role)).toEqual([
      "user",
    ]);
    expect(prepared?.messages[0]?.message).toMatchObject({ content: "hello" });
  });

  test("an oversized checkpoint turn fails permanently before provider dispatch", async () => {
    const { t, args } = await setup();
    const run = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "input-byte-limit",
      message: {
        role: "user",
        // Binary-rich content contributes to model input without duplicating
        // into Message.text, so it remains a valid stored Message while
        // exceeding the Run's stricter input budget.
        content: [
          {
            type: "image",
            image: "x".repeat(600 * 1024),
            mediaType: "image/png",
          },
        ],
      },
    });
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "failed",
    });
    expect(await t.mutation(internal.runs.claim, { runId: run._id })).toEqual({
      kind: "not-runnable",
    });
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
    const generation = await t.run((ctx) =>
      ctx.db.get("generations", run.activeGenerationId!),
    );
    await t.mutation(internal.runs.recover, {
      runId: run._id,
      generationId: run.activeGenerationId!,
      watchdogEpoch: generation!.watchdogEpoch,
    });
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

  test("recovery finalizes an escrowed output after a driver crash", async () => {
    const { t, thread, args } = await setup();
    const run = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "recover-output-ready",
    });
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    expect(
      await t.mutation(internal.runs.stageOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
        output: {
          message: { role: "assistant", content: "recovered output" },
          text: "recovered output",
        },
      }),
    ).toBe(true);
    const staged = await t.run((ctx) =>
      ctx.db.get("generations", claim.generationId),
    );
    expect(staged).toMatchObject({ status: "output_ready" });

    // Simulate a driver crash after staging and before finalization. Recovery
    // must schedule the output-ready path, which commits the escrow once.
    await t.mutation(internal.runs.recover, {
      runId: run._id,
      generationId: claim.generationId,
      watchdogEpoch: staged!.watchdogEpoch,
    });
    await t.action(internal.runs.drive, { runId: run._id });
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
      { role: "assistant", content: "recovered output" },
    ]);
  });

  test("stale watchdog epochs are no-ops and a generation has stable invocation identity", async () => {
    const { t, args } = await setup();
    const run = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "watchdog-fence",
    });
    const generation = await t.run((ctx) =>
      ctx.db.get("generations", run.activeGenerationId!),
    );
    const scheduledBefore = await t.run((ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    await t.mutation(internal.runs.recover, {
      runId: run._id,
      generationId: run.activeGenerationId!,
      watchdogEpoch: generation!.watchdogEpoch - 1,
    });
    expect(
      await t.run((ctx) =>
        ctx.db.system.query("_scheduled_functions").collect(),
      ),
    ).toHaveLength(scheduledBefore.length);
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    const prepared = await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    expect(prepared).toMatchObject({
      kind: "prepared",
      generationId: claim.generationId,
      sequence: 0,
      invocationKey: `${claim.generationId}:0`,
      runIdempotencyKey: "watchdog-fence",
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

  test("a thread has one nonterminal Run, without inserting a rejected prompt", async () => {
    const { t, thread, args } = await setup();
    const first = await t.mutation(api.runs.start, args);
    const retry = await t.mutation(api.runs.start, {
      ...args,
      message: { role: "user", content: "same key retry" },
    });
    expect(retry._id).toBe(first._id);
    await expect(
      t.mutation(api.runs.start, {
        ...args,
        idempotencyKey: "second-intent",
        message: { role: "user", content: "must not insert" },
      }),
    ).rejects.toThrow("Thread already has an active Run");
    const beforeCancellation = await t.query(
      api.messages.listMessagesByThreadId,
      {
        threadId: thread._id as Id<"threads">,
        order: "asc",
        paginationOpts: { cursor: null, numItems: 10 },
      },
    );
    expect(beforeCancellation.page.map((message) => message.message)).toEqual([
      { role: "user", content: "hello" },
    ]);
    await t.mutation(api.runs.cancel, { runId: first._id });
    const next = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "second-intent",
      message: { role: "user", content: "allowed after cancellation" },
    });
    expect(next._id).not.toBe(first._id);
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
    await t.mutation(internal.runs.dispatch, {
      generationId: second.generationId,
      fence: 2,
    });
    expect(await t.mutation(internal.runs.claim, { runId: run._id })).toEqual({
      kind: "not-runnable",
    });
  });

  test("a reclaimed fence rejects every stale completion path", async () => {
    const { t, thread, args } = await setup();
    const run = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "all-stale-paths",
    });
    const first = await t.mutation(internal.runs.claim, { runId: run._id });
    if (first.kind !== "claimed") throw new Error("expected initial claim");
    await t.run((ctx) =>
      ctx.db.patch("generations", first.generationId, { leaseExpiresAt: 0 }),
    );
    const reclaimed = await t.mutation(internal.runs.claim, { runId: run._id });
    if (reclaimed.kind !== "claimed")
      throw new Error("expected reclaimed claim");

    expect(
      await t.mutation(internal.runs.dispatch, {
        generationId: first.generationId,
        fence: first.fence,
      }),
    ).toEqual({ kind: "not-runnable" });
    expect(
      await t.mutation(internal.runs.dispatch, {
        generationId: reclaimed.generationId,
        fence: reclaimed.fence,
      }),
    ).toMatchObject({ kind: "prepared" });
    const staleOutput = {
      message: { role: "assistant" as const, content: "stale" },
      text: "stale",
    };
    expect(
      await t.mutation(internal.runs.stageOutput, {
        generationId: first.generationId,
        fence: first.fence,
        output: staleOutput,
      }),
    ).toBe(false);
    expect(
      await t.mutation(internal.runs.failKnown, {
        generationId: first.generationId,
        fence: first.fence,
        code: "STALE",
        message: "must not win",
      }),
    ).toBe(false);
    expect(
      await t.mutation(internal.runs.recordUnknown, {
        generationId: first.generationId,
        fence: first.fence,
        error: "must not win",
      }),
    ).toBe(false);
    expect(
      await t.mutation(internal.runs.finalizeOutput, {
        generationId: first.generationId,
        fence: first.fence,
      }),
    ).toBe(false);

    expect(
      await t.mutation(internal.runs.stageOutput, {
        generationId: reclaimed.generationId,
        fence: reclaimed.fence,
        output: {
          message: { role: "assistant", content: "fresh" },
          text: "fresh",
        },
      }),
    ).toBe(true);
    expect(
      await t.mutation(internal.runs.finalizeOutput, {
        generationId: reclaimed.generationId,
        fence: reclaimed.fence,
      }),
    ).toBe(true);
    const messages = await t.query(api.messages.listMessagesByThreadId, {
      threadId: thread._id as Id<"threads">,
      order: "asc",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(messages.page.map((message) => message.message)).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "fresh" },
    ]);
  });

  test("an unrecorded provider outcome reaches requires_attention without replay", async () => {
    const { t, args } = await setup();
    const run = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "unknown-deadline",
    });
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    const unknown = await t.run((ctx) =>
      ctx.db.get("generations", claim.generationId),
    );
    expect(unknown?.watchdogDeadline).toBeTypeOf("number");
    expect(unknown!.watchdogDeadline! - Date.now()).toBeGreaterThan(
      29 * 60 * 1_000,
    );
    expect(unknown!.watchdogDeadline! - Date.now()).toBeLessThanOrEqual(
      30 * 60 * 1_000,
    );
    await t.run((ctx) =>
      ctx.db.patch("generations", claim.generationId, { watchdogDeadline: 0 }),
    );
    await t.mutation(internal.runs.recover, {
      runId: run._id,
      generationId: claim.generationId,
      watchdogEpoch: unknown!.watchdogEpoch,
    });
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "requires_attention",
    });
    const expired = await t.run((ctx) =>
      ctx.db.get("generations", claim.generationId),
    );
    expect(expired).toMatchObject({ status: "outcome_unknown" });
    expect(expired?.watchdogDeadline).toBeUndefined();
    // A later result has the same fence, but no stale watchdog can overwrite
    // its final state or replay the provider invocation.
    expect(
      await t.mutation(internal.runs.stageOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
        output: { message: { role: "assistant", content: "late success" } },
      }),
    ).toBe(true);
    expect(
      await t.mutation(internal.runs.finalizeOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).toBe(true);
    const completedRun = await t.query(api.runs.get, { runId: run._id });
    expect(completedRun).toMatchObject({ status: "completed" });
    expect(completedRun).not.toHaveProperty("error");
    const completedGeneration = await t.query(api.runs.getGeneration, {
      generationId: claim.generationId,
    });
    expect(completedGeneration).toMatchObject({ status: "completed" });
    expect(completedGeneration).not.toHaveProperty("error");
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
      await t.mutation(internal.runs.dispatch, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).toEqual({ kind: "input-changed" });
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "failed",
    });
  });

  test("same-fence output stages and finalizes idempotently", async () => {
    const { t, args } = await setup();
    const run = await t.mutation(api.runs.start, args);
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.dispatch, {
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
    // A conflicting replay must be rejected while escrow still exists, not
    // simply because finalization has already made the Generation terminal.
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
  });

  test("normalizes provider output before digesting and escrowing it", async () => {
    const { t, args } = await setup();
    const file = await t.mutation(api.files.addFile, {
      storageId: "store/normalized-output",
      hash: "normalized-output",
    });
    const run = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "normalized-output",
    });
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    expect(
      await t.mutation(internal.runs.stageOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
        output: {
          message: { role: "assistant", content: "canonical" },
          text: "redundant".repeat(80 * 1024),
          fileIds: [file.fileId, file.fileId],
        },
      }),
    ).toBe(true);
    const staged = await t.run((ctx) =>
      ctx.db
        .query("generationOutputs")
        .withIndex("generationId", (q) =>
          q.eq("generationId", claim.generationId),
        )
        .unique(),
    );
    expect(staged?.output).not.toHaveProperty("text");
    expect(staged?.output.fileIds).toEqual([file.fileId]);
    expect(await t.query(api.files.get, { fileId: file.fileId })).toMatchObject(
      { refcount: 1 },
    );
  });

  test("rejects output with too many distinct file owners before escrow", async () => {
    const { t, args } = await setup();
    const fileIds = await t.run(async (ctx) => {
      const ids: Id<"files">[] = [];
      for (let index = 0; index <= 128; index++) {
        ids.push(
          await ctx.db.insert("files", {
            storageId: `store/limit-${index}`,
            hash: `limit-${index}`,
            refcount: 0,
            lastTouchedAt: 0,
          }),
        );
      }
      return ids;
    });
    const run = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "output-file-limit",
    });
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    expect(
      await t.mutation(internal.runs.stageOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
        output: {
          message: { role: "assistant", content: "too many files" },
          fileIds,
        },
      }),
    ).toBe(false);
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "failed",
    });
    expect(await t.query(api.files.get, { fileId: fileIds[0] })).toMatchObject({
      refcount: 0,
    });
  });

  test("rejects an output that fits staging but not its canonical Message", async () => {
    const { t, args } = await setup();
    const run = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "canonical-output-limit",
    });
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });

    // The staged payload contains this content once. Canonical Message
    // materialization also derives its searchable `text`, so it must reject
    // the output before it can acquire escrowed file ownership.
    expect(
      await t.mutation(internal.runs.stageOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
        output: {
          message: { role: "assistant", content: "x".repeat(600 * 1024) },
        },
      }),
    ).toBe(false);
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "failed",
    });
    expect(
      await t.query(api.runs.getGeneration, {
        generationId: claim.generationId,
      }),
    ).toMatchObject({ status: "failed" });
    expect(
      await t.run((ctx) =>
        ctx.db
          .query("generationOutputs")
          .withIndex("generationId", (q) =>
            q.eq("generationId", claim.generationId),
          )
          .unique(),
      ),
    ).toBeNull();
  });

  test("cancel after dispatch is terminal and rejects late success", async () => {
    const { t, args, thread } = await setup();
    const run = await t.mutation(api.runs.start, args);
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    const unknown = await t.run((ctx) =>
      ctx.db.get("generations", claim.generationId),
    );
    expect(await t.mutation(api.runs.cancel, { runId: run._id })).toMatchObject(
      {
        status: "canceled",
        cancelRequested: true,
      },
    );
    const canceled = await t.run((ctx) =>
      ctx.db.get("generations", claim.generationId),
    );
    expect(canceled?.watchdogEpoch).toBe(unknown!.watchdogEpoch + 1);
    expect(canceled?.watchdogDeadline).toBeUndefined();
    expect(
      await t.mutation(api.runs.appendLiveOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
        text: "must not commit after cancellation",
      }),
    ).toBe(false);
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
    ).toBe(false);
    expect(
      await t.query(api.runs.getGeneration, {
        generationId: claim.generationId,
      }),
    ).toMatchObject({ status: "canceled" });
    const messages = await t.query(api.messages.listMessagesByThreadId, {
      threadId: thread._id as Id<"threads">,
      order: "asc",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(messages.page.map((message) => message.message?.role)).toEqual([
      "user",
    ]);
  });

  test("late known failure is ignored after cancellation", async () => {
    const { t, args } = await setup();
    const run = await t.mutation(api.runs.start, args);
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    await t.mutation(api.runs.cancel, { runId: run._id });
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "canceled",
    });
    expect(
      await t.mutation(internal.runs.failKnown, {
        generationId: claim.generationId,
        fence: claim.fence,
        code: "DECLINED",
        message: "late provider failure",
      }),
    ).toBe(false);
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "canceled",
    });
  });

  test("recorded unknown provider outcome propagates requires_attention", async () => {
    const { t, args } = await setup();
    const run = await t.mutation(api.runs.start, args);
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    await t.mutation(internal.runs.recordUnknown, {
      generationId: claim.generationId,
      fence: claim.fence,
      error: "driver did not report a durable outcome",
    });
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "requires_attention",
    });
  });

  test("staged output owns files until finalization transfers ownership", async () => {
    const { t, args } = await setup();
    const file = await t.mutation(api.files.addFile, {
      storageId: "store/output",
      hash: "output-file",
    });
    const run = await t.mutation(api.runs.start, args);
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    expect(
      await t.mutation(internal.runs.stageOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
        output: {
          message: { role: "assistant", content: "with file" },
          fileIds: [file.fileId],
        },
      }),
    ).toBe(true);
    expect(await t.query(api.files.get, { fileId: file.fileId })).toMatchObject(
      {
        refcount: 1,
      },
    );
    await t.mutation(internal.runs.finalizeOutput, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    expect(await t.query(api.files.get, { fileId: file.fileId })).toMatchObject(
      {
        refcount: 1,
      },
    );
    const staged = await t.run((ctx) =>
      ctx.db
        .query("generationOutputs")
        .withIndex("generationId", (q) =>
          q.eq("generationId", claim.generationId),
        )
        .unique(),
    );
    expect(staged).toBeNull();
  });

  test("cancellation releases staged-output file ownership", async () => {
    vi.useFakeTimers();
    const { t, args } = await setup();
    const file = await t.mutation(api.files.addFile, {
      storageId: "store/cancelled-output",
      hash: `cancelled-output-file-${crypto.randomUUID()}`,
    });
    expect(await t.query(api.files.get, { fileId: file.fileId })).toMatchObject(
      {
        refcount: 0,
      },
    );
    const run = await t.mutation(api.runs.start, args);
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    expect(
      await t.mutation(internal.runs.stageOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
        output: {
          message: { role: "assistant", content: "staged" },
          fileIds: [file.fileId],
        },
      }),
    ).toBe(true);
    expect(await t.query(api.files.get, { fileId: file.fileId })).toMatchObject(
      {
        refcount: 1,
      },
    );
    expect(
      await t.run((ctx) => ctx.db.get("files", file.fileId)),
    ).toMatchObject({
      refcount: 1,
    });

    await t.mutation(api.runs.cancel, { runId: run._id });
    expect(await t.query(api.files.get, { fileId: file.fileId })).toMatchObject(
      {
        refcount: 0,
      },
    );
    expect(
      await t.run((ctx) =>
        ctx.db
          .query("generationOutputs")
          .withIndex("generationId", (q) =>
            q.eq("generationId", claim.generationId),
          )
          .unique(),
      ),
    ).toBeNull();
    expect(
      await t.query(api.runs.getGeneration, {
        generationId: claim.generationId,
      }),
    ).toMatchObject({ status: "canceled" });
  });

  test("missing prompt reaches a durable terminal failure", async () => {
    const { t, args } = await setup();
    const run = await t.mutation(api.runs.start, args);
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    await t.mutation(internal.runs.stageOutput, {
      generationId: claim.generationId,
      fence: claim.fence,
      output: { message: { role: "assistant", content: "late" } },
    });
    await t.run((ctx) => ctx.db.delete("messages", run.promptMessageId));
    expect(
      await t.mutation(internal.runs.finalizeOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).toBe(false);
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "failed",
      error: "Run prompt message no longer exists",
    });
  });

  test("post-stage checkpoint mutation discards output before canonical insertion", async () => {
    const { t, args, thread } = await setup();
    const file = await t.mutation(api.files.addFile, {
      storageId: "store/post-stage-checkpoint",
      hash: "post-stage-checkpoint",
    });
    const run = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "post-stage-checkpoint",
    });
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    await t.mutation(internal.runs.stageOutput, {
      generationId: claim.generationId,
      fence: claim.fence,
      output: {
        message: { role: "assistant", content: "must not persist" },
        fileIds: [file.fileId],
      },
    });
    await t.run((ctx) =>
      ctx.db.patch("messages", run.promptMessageId, {
        text: "changed after provider output",
        message: { role: "user", content: "changed after provider output" },
      }),
    );
    expect(
      await t.mutation(internal.runs.finalizeOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).toBe(false);
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "failed",
      error: "Stored input no longer matches the Generation checkpoint",
    });
    expect(
      await t.query(api.runs.getGeneration, {
        generationId: claim.generationId,
      }),
    ).toMatchObject({ status: "input_changed" });
    expect(await t.query(api.files.get, { fileId: file.fileId })).toMatchObject(
      {
        refcount: 0,
      },
    );
    const messages = await t.query(api.messages.listMessagesByThreadId, {
      threadId: thread._id as Id<"threads">,
      order: "asc",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(messages.page.map((message) => message.message?.role)).toEqual([
      "user",
    ]);
  });

  test("post-stage prompt status change cannot commit a canonical output", async () => {
    const { t, args } = await setup();
    const run = await t.mutation(api.runs.start, {
      ...args,
      idempotencyKey: "post-stage-status",
    });
    const claim = await t.mutation(internal.runs.claim, { runId: run._id });
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await t.mutation(internal.runs.dispatch, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    await t.mutation(internal.runs.stageOutput, {
      generationId: claim.generationId,
      fence: claim.fence,
      output: { message: { role: "assistant", content: "must not persist" } },
    });
    await t.run((ctx) =>
      ctx.db.patch("messages", run.promptMessageId, {
        status: "failed",
        error: "retracted",
      }),
    );
    expect(
      await t.mutation(internal.runs.finalizeOutput, {
        generationId: claim.generationId,
        fence: claim.fence,
      }),
    ).toBe(false);
    expect(await t.query(api.runs.get, { runId: run._id })).toMatchObject({
      status: "failed",
      error: "Stored input no longer matches the Generation checkpoint",
    });
    expect(
      await t.query(api.runs.getGeneration, {
        generationId: claim.generationId,
      }),
    ).toMatchObject({ status: "input_changed" });
  });
});
