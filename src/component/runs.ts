import { assert } from "convex-helpers";
import { paginationOptsValidator, type FunctionHandle } from "convex/server";
import { convexToJson, type Value } from "convex/values";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  internalAction,
  internalMutation,
  mutation,
  query,
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server.js";
import { addMessagesHandler } from "./messages.js";
import { v } from "./schema.js";
import { vMessage, vMessageWithMetadataInternal } from "../validators.js";

const LEASE_MS = 30_000;
const generationStatus = v.union(
  v.literal("queued"),
  v.literal("dispatching"),
  v.literal("outcome_unknown"),
  v.literal("output_ready"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("input_changed"),
  v.literal("canceled"),
);
const runStatus = v.union(
  v.literal("queued"),
  v.literal("running"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("canceled"),
);
const publicRun = v.object({
  _id: v.id("runs"),
  _creationTime: v.number(),
  threadId: v.id("threads"),
  idempotencyKey: v.string(),
  status: runStatus,
  promptMessageId: v.id("messages"),
  activeGenerationId: v.optional(v.id("generations")),
  finalMessageId: v.optional(v.id("messages")),
  cancelRequested: v.boolean(),
  agentName: v.string(),
  error: v.optional(v.string()),
});
const publicGeneration = v.object({
  _id: v.id("generations"),
  _creationTime: v.number(),
  runId: v.id("runs"),
  sequence: v.number(),
  status: generationStatus,
  modelRevision: v.string(),
  attempt: v.number(),
  error: v.optional(v.string()),
});
const modelInputMessage = v.object({
  id: v.string(),
  order: v.number(),
  stepOrder: v.number(),
  message: v.union(vMessage, v.null()),
  fileIds: v.array(v.string()),
});

function exposeRun(run: Doc<"runs">) {
  return run;
}
function exposeGeneration(generation: Doc<"generations">) {
  const {
    modelHandle: _h,
    modelConfig: _c,
    inputId: _i,
    fence: _f,
    leaseExpiresAt: _l,
    output: _out,
    outputDigest: _od,
    ...value
  } = generation;
  return value;
}
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(",")}}`;
}
export async function digest(value: Value) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalJson(convexToJson(value))),
  );
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
function semanticMessage(
  message: Doc<"messages">,
): typeof modelInputMessage.type {
  return {
    id: message._id,
    order: message.order,
    stepOrder: message.stepOrder,
    message: message.message ?? null,
    fileIds: message.fileIds ?? [],
  };
}
async function selectedMessages(
  ctx: QueryCtx | MutationCtx,
  threadId: Id<"threads">,
  order: number,
  stepOrder: number,
  limit: number,
) {
  const sameOrder = await ctx.db
    .query("messages")
    .withIndex("threadId_status_order_stepOrder", (q) =>
      q
        .eq("threadId", threadId)
        .eq("status", "success")
        .eq("order", order)
        .lte("stepOrder", stepOrder),
    )
    .order("desc")
    .take(limit);
  const priorOrders =
    sameOrder.length === limit
      ? []
      : await ctx.db
          .query("messages")
          .withIndex("threadId_status_order_stepOrder", (q) =>
            q
              .eq("threadId", threadId)
              .eq("status", "success")
              .lt("order", order),
          )
          .order("desc")
          .take(limit - sameOrder.length);
  return [...sameOrder, ...priorOrders].sort(
    (a, b) => a.order - b.order || a.stepOrder - b.stepOrder,
  );
}

export const start = mutation({
  args: {
    threadId: v.id("threads"),
    idempotencyKey: v.string(),
    agentName: v.string(),
    message: vMessage,
    modelHandle: v.string(),
    modelRevision: v.string(),
    modelConfig: v.any(),
    selectionLimit: v.number(),
  },
  returns: publicRun,
  handler: async (ctx, args) => {
    assert(args.message.role === "user", "runs.start requires a user message");
    const existing = await ctx.db
      .query("runs")
      .withIndex("threadId_idempotencyKey", (q) =>
        q
          .eq("threadId", args.threadId)
          .eq("idempotencyKey", args.idempotencyKey),
      )
      .unique();
    if (existing) return exposeRun(existing);
    assert(await ctx.db.get("threads", args.threadId), "Thread not found");
    const saved = await addMessagesHandler(ctx, {
      threadId: args.threadId,
      messages: [{ message: args.message }],
      embeddings: undefined,
      failPendingSteps: false,
    });
    const prompt = saved.messages[0];
    const promptMessageId = prompt._id as Id<"messages">;
    assert(
      Number.isSafeInteger(args.selectionLimit) &&
        args.selectionLimit >= 1 &&
        args.selectionLimit <= 1_000,
      "selectionLimit must be an integer from 1 through 1000",
    );
    const rows = await selectedMessages(
      ctx,
      args.threadId,
      prompt.order,
      prompt.stepOrder,
      args.selectionLimit,
    );
    const runId = await ctx.db.insert("runs", {
      threadId: args.threadId,
      idempotencyKey: args.idempotencyKey,
      status: "queued",
      promptMessageId,
      cancelRequested: false,
      agentName: args.agentName,
    });
    const inputId = await ctx.db.insert("generationInputs", {
      threadId: args.threadId,
      throughMessageId: promptMessageId,
      throughOrder: prompt.order,
      throughStepOrder: prompt.stepOrder,
      messageCount: rows.length,
      messageDigest: await digest(rows.map(semanticMessage)),
      selectionVersion: "thread-through/v1",
      selectionLimit: args.selectionLimit,
    });
    const generationId = await ctx.db.insert("generations", {
      runId,
      inputId,
      sequence: 0,
      status: "queued",
      modelHandle: args.modelHandle,
      modelRevision: args.modelRevision,
      modelConfig: args.modelConfig,
      fence: 0,
      attempt: 0,
    });
    await ctx.db.patch("runs", runId, { activeGenerationId: generationId });
    await ctx.scheduler.runAfter(0, internal.runs.drive, { runId });
    // Scheduled mutations are exactly-once, so this keeps safely reclaimable work live
    // even if an at-most-once drive action fails before claiming the Generation.
    await ctx.scheduler.runAfter(LEASE_MS, internal.runs.recover, { runId });
    return exposeRun((await ctx.db.get("runs", runId))!);
  },
});

export const get = query({
  args: { runId: v.id("runs") },
  returns: v.union(publicRun, v.null()),
  handler: async (ctx, args) => {
    const run = await ctx.db.get("runs", args.runId);
    return run ? exposeRun(run) : null;
  },
});
export const getGeneration = query({
  args: { generationId: v.id("generations") },
  returns: v.union(publicGeneration, v.null()),
  handler: async (ctx, args) => {
    const generation = await ctx.db.get("generations", args.generationId);
    return generation ? exposeGeneration(generation) : null;
  },
});
export const list = query({
  args: { threadId: v.id("threads"), paginationOpts: paginationOptsValidator },
  returns: v.object({
    page: v.array(publicRun),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("runs")
      .withIndex("threadId", (q) => q.eq("threadId", args.threadId))
      .order("desc")
      .paginate(args.paginationOpts);
    return { ...page, page: page.page.map(exposeRun) };
  },
});
export const cancel = mutation({
  args: { runId: v.id("runs") },
  returns: publicRun,
  handler: async (ctx, args) => {
    const run = await ctx.db.get("runs", args.runId);
    assert(run, "Run not found");
    if (
      run.status === "completed" ||
      run.status === "failed" ||
      run.status === "canceled"
    )
      return exposeRun(run);
    const generation = run.activeGenerationId
      ? await ctx.db.get("generations", run.activeGenerationId)
      : null;
    if (
      generation &&
      (generation.status === "queued" || generation.status === "dispatching")
    )
      await ctx.db.patch("generations", generation._id, {
        status: "canceled",
        leaseExpiresAt: undefined,
      });
    await ctx.db.patch("runs", run._id, {
      status: "canceled",
      cancelRequested: true,
    });
    return exposeRun((await ctx.db.get("runs", run._id))!);
  },
});

const claimResult = v.union(
  v.object({
    kind: v.literal("claimed"),
    generationId: v.id("generations"),
    fence: v.number(),
  }),
  v.object({
    kind: v.literal("output-ready"),
    generationId: v.id("generations"),
    fence: v.number(),
  }),
  v.object({ kind: v.literal("not-runnable") }),
);
export const claim = internalMutation({
  args: { runId: v.id("runs") },
  returns: claimResult,
  handler: async (ctx, args) => {
    const run = await ctx.db.get("runs", args.runId);
    if (!run?.activeGenerationId || run.cancelRequested)
      return { kind: "not-runnable" as const };
    const generation = await ctx.db.get("generations", run.activeGenerationId);
    if (!generation) return { kind: "not-runnable" as const };
    if (generation.status === "output_ready")
      return {
        kind: "output-ready" as const,
        generationId: generation._id,
        fence: generation.fence,
      };
    const now = Date.now();
    if (
      generation.status !== "queued" &&
      !(
        generation.status === "dispatching" &&
        (generation.leaseExpiresAt ?? Infinity) <= now
      )
    )
      return { kind: "not-runnable" as const };
    const fence = generation.fence + 1;
    await ctx.db.patch("generations", generation._id, {
      status: "dispatching",
      fence,
      attempt: generation.attempt + 1,
      leaseExpiresAt: now + LEASE_MS,
    });
    await ctx.db.patch("runs", run._id, { status: "running" });
    await ctx.scheduler.runAfter(LEASE_MS, internal.runs.recover, {
      runId: run._id,
    });
    return { kind: "claimed" as const, generationId: generation._id, fence };
  },
});

const prepared = v.object({
  modelHandle: v.string(),
  modelRevision: v.string(),
  modelConfig: v.any(),
  idempotencyKey: v.string(),
  messages: v.array(modelInputMessage),
});
export const prepare = internalMutation({
  args: { generationId: v.id("generations"), fence: v.number() },
  returns: v.union(prepared, v.null()),
  handler: async (ctx, args) => {
    const generation = await ctx.db.get("generations", args.generationId);
    if (generation?.status !== "dispatching" || generation.fence !== args.fence)
      return null;
    const run = await ctx.db.get("runs", generation.runId);
    const input = await ctx.db.get("generationInputs", generation.inputId);
    if (!run || !input || run.cancelRequested) return null;
    const rows = await selectedMessages(
      ctx,
      input.threadId,
      input.throughOrder,
      input.throughStepOrder,
      input.selectionLimit,
    );
    if (
      rows.length !== input.messageCount ||
      rows.at(-1)?._id !== input.throughMessageId ||
      (await digest(rows.map(semanticMessage))) !== input.messageDigest
    )
      return null;
    return {
      modelHandle: generation.modelHandle,
      modelRevision: generation.modelRevision,
      modelConfig: generation.modelConfig,
      idempotencyKey: run.idempotencyKey,
      messages: rows.map(semanticMessage),
    };
  },
});

export const markInputChanged = internalMutation({
  args: { generationId: v.id("generations"), fence: v.number() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const generation = await ctx.db.get("generations", args.generationId);
    if (generation?.status !== "dispatching" || generation.fence !== args.fence)
      return false;
    await ctx.db.patch("generations", generation._id, {
      status: "input_changed",
      error: "Stored input no longer matches the Generation checkpoint",
      leaseExpiresAt: undefined,
    });
    await ctx.db.patch("runs", generation.runId, {
      status: "failed",
      error: "Generation input changed",
    });
    return true;
  },
});
export const markOutcomeUnknown = internalMutation({
  args: { generationId: v.id("generations"), fence: v.number() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const generation = await ctx.db.get("generations", args.generationId);
    if (generation?.status !== "dispatching" || generation.fence !== args.fence)
      return false;
    await ctx.db.patch("generations", generation._id, {
      status: "outcome_unknown",
      leaseExpiresAt: undefined,
    });
    return true;
  },
});
export const stageOutput = internalMutation({
  args: {
    generationId: v.id("generations"),
    fence: v.number(),
    output: vMessageWithMetadataInternal,
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    assert(
      args.output.message.role === "assistant",
      "Model output must be assistant-only",
    );
    const generation = await ctx.db.get("generations", args.generationId);
    if (!generation || generation.fence !== args.fence) return false;
    const outputDigest = await digest(args.output);
    if (
      generation.status === "output_ready" ||
      generation.status === "completed"
    )
      return generation.outputDigest === outputDigest;
    if (generation.status !== "outcome_unknown") return false;
    await ctx.db.patch("generations", generation._id, {
      status: "output_ready",
      output: args.output,
      outputDigest,
    });
    await ctx.scheduler.runAfter(0, internal.runs.recover, {
      runId: generation.runId,
    });
    return true;
  },
});
export const finalizeOutput = internalMutation({
  args: { generationId: v.id("generations"), fence: v.number() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const generation = await ctx.db.get("generations", args.generationId);
    if (!generation || generation.fence !== args.fence) return false;
    if (generation.status === "completed") return true;
    if (generation.status !== "output_ready" || !generation.output)
      return false;
    const run = await ctx.db.get("runs", generation.runId);
    assert(run, "Generation Run missing");
    if (run.cancelRequested) return false;
    const output =
      generation.output as typeof vMessageWithMetadataInternal.type;
    assert(
      output.message.role === "assistant",
      "Stored model output is not assistant-only",
    );
    const saved = await addMessagesHandler(ctx, {
      threadId: run.threadId,
      promptMessageId: run.promptMessageId,
      agentName: run.agentName,
      messages: [output],
      embeddings: undefined,
      failPendingSteps: false,
    });
    const finalMessageId = saved.messages[0]._id as Id<"messages">;
    await ctx.db.patch("generations", generation._id, {
      status: "completed",
      output: undefined,
    });
    await ctx.db.patch("runs", run._id, {
      status: "completed",
      finalMessageId,
    });
    return true;
  },
});
export const failKnown = internalMutation({
  args: {
    generationId: v.id("generations"),
    fence: v.number(),
    code: v.string(),
    message: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const generation = await ctx.db.get("generations", args.generationId);
    if (
      generation?.status !== "outcome_unknown" ||
      generation.fence !== args.fence
    )
      return false;
    await ctx.db.patch("generations", generation._id, {
      status: "failed",
      error: `${args.code}: ${args.message}`,
    });
    await ctx.db.patch("runs", generation.runId, {
      status: "failed",
      error: args.message,
    });
    return true;
  },
});
export const recordUnknown = internalMutation({
  args: {
    generationId: v.id("generations"),
    fence: v.number(),
    error: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const generation = await ctx.db.get("generations", args.generationId);
    if (
      generation?.status !== "outcome_unknown" ||
      generation.fence !== args.fence
    )
      return false;
    await ctx.db.patch("generations", generation._id, { error: args.error });
    return true;
  },
});

type DriverArgs = {
  runId: string;
  input: { messages: (typeof modelInputMessage.type)[] };
  config: { revision: string; value: Value };
  idempotencyKey: string;
};
type DriverResult =
  | { kind: "success"; output: typeof vMessageWithMetadataInternal.type }
  | {
      kind: "known_failure";
      failure: { code: string; message: string; retry: "never" };
    }
  | { kind: "outcome_unknown"; message: string };
async function execute(ctx: ActionCtx, runId: Id<"runs">) {
  const claim = await ctx.runMutation(internal.runs.claim, { runId });
  if (claim.kind === "not-runnable") return;
  if (claim.kind === "output-ready") {
    await ctx.runMutation(internal.runs.finalizeOutput, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    return;
  }
  const input = await ctx.runMutation(internal.runs.prepare, {
    generationId: claim.generationId,
    fence: claim.fence,
  });
  if (!input) {
    await ctx.runMutation(internal.runs.markInputChanged, {
      generationId: claim.generationId,
      fence: claim.fence,
    });
    return;
  }
  if (
    !(await ctx.runMutation(internal.runs.markOutcomeUnknown, {
      generationId: claim.generationId,
      fence: claim.fence,
    }))
  )
    return;
  try {
    const handle = input.modelHandle as FunctionHandle<
      "action",
      DriverArgs,
      DriverResult
    >;
    const result = await ctx.runAction(handle, {
      runId,
      input: { messages: input.messages },
      config: {
        revision: input.modelRevision,
        value: input.modelConfig,
      },
      idempotencyKey: input.idempotencyKey,
    });
    if (result.kind === "success") {
      if (
        await ctx.runMutation(internal.runs.stageOutput, {
          generationId: claim.generationId,
          fence: claim.fence,
          output: result.output,
        })
      )
        await ctx.runMutation(internal.runs.finalizeOutput, {
          generationId: claim.generationId,
          fence: claim.fence,
        });
    } else if (result.kind === "known_failure") {
      await ctx.runMutation(internal.runs.failKnown, {
        generationId: claim.generationId,
        fence: claim.fence,
        code: result.failure.code,
        message: result.failure.message,
      });
    } else {
      await ctx.runMutation(internal.runs.recordUnknown, {
        generationId: claim.generationId,
        fence: claim.fence,
        error: result.message,
      });
    }
  } catch (error) {
    await ctx.runMutation(internal.runs.recordUnknown, {
      generationId: claim.generationId,
      fence: claim.fence,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
export const drive = internalAction({
  args: { runId: v.id("runs") },
  returns: v.null(),
  handler: async (ctx, args) => {
    await execute(ctx, args.runId);
    return null;
  },
});
export const recover = internalMutation({
  args: { runId: v.id("runs") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const run = await ctx.db.get("runs", args.runId);
    if (
      !run?.activeGenerationId ||
      run.cancelRequested ||
      run.status === "completed" ||
      run.status === "failed" ||
      run.status === "canceled"
    )
      return null;
    const generation = await ctx.db.get("generations", run.activeGenerationId);
    if (!generation || generation.status === "outcome_unknown") return null;
    const now = Date.now();
    if (
      generation.status === "queued" ||
      generation.status === "output_ready" ||
      (generation.status === "dispatching" &&
        (generation.leaseExpiresAt ?? Infinity) <= now)
    ) {
      await ctx.scheduler.runAfter(0, internal.runs.drive, { runId: run._id });
      await ctx.scheduler.runAfter(LEASE_MS, internal.runs.recover, {
        runId: run._id,
      });
    } else if (
      generation.status === "dispatching" &&
      generation.leaseExpiresAt
    ) {
      await ctx.scheduler.runAfter(
        Math.max(0, generation.leaseExpiresAt - now),
        internal.runs.recover,
        { runId: run._id },
      );
    }
    return null;
  },
});
