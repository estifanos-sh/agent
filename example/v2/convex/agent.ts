import {
  Agent,
  liveOutputReadResultValidator,
  streamQueryArgsValidator,
} from "@convex-dev/agent";
import { vMessageDoc, vPaginationResult } from "@convex-dev/agent/validators";
import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import { components, internal } from "./_generated/api.js";
import {
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server.js";
import { vModelConfig } from "./modelConfig.js";

const supportAgent: Agent<typeof vModelConfig> = new Agent(components.agent, {
  name: "support",
  model: internal.model.generate,
  modelConfig: {
    revision: "support/v1",
    validator: vModelConfig,
    value: { model: "gpt-5-mini" },
  },
  recentMessages: 100,
});

async function requireUserId(ctx: Pick<QueryCtx | MutationCtx, "auth">) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new ConvexError("Unauthenticated");
  return identity.subject;
}

async function requireThreadAccess(
  ctx: QueryCtx | MutationCtx,
  threadId: string,
) {
  const userId = await requireUserId(ctx);
  const thread = await supportAgent.threads.get(ctx, { threadId });
  if (!thread || thread.userId !== userId)
    throw new ConvexError("Thread not found");
  return userId;
}

export const createThread = mutation({
  args: { title: v.optional(v.string()) },
  returns: v.string(),
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    return supportAgent.threads.create(ctx, {
      userId,
      title: args.title,
    });
  },
});

export const sendMessage = mutation({
  args: {
    threadId: v.string(),
    idempotencyKey: v.string(),
    text: v.string(),
  },
  returns: v.string(),
  handler: async (ctx, args) => {
    await requireThreadAccess(ctx, args.threadId);
    const run = await supportAgent.runs.start(ctx, {
      threadId: args.threadId,
      idempotencyKey: args.idempotencyKey,
      message: { role: "user", content: args.text },
    });
    return run._id;
  },
});

const vRunStatus = v.union(
  v.literal("queued"),
  v.literal("running"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("canceled"),
  v.literal("requires_attention"),
);

export const getRun = query({
  args: { runId: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      runId: v.string(),
      status: vRunStatus,
      finalMessageId: v.optional(v.string()),
      error: v.optional(v.string()),
    }),
  ),
  handler: async (ctx, args) => {
    const run = await supportAgent.runs.get(ctx, args);
    if (!run) return null;
    await requireThreadAccess(ctx, run.threadId);
    return {
      runId: run._id,
      status: run.status,
      finalMessageId: run.finalMessageId,
      error: run.error,
    };
  },
});

/** Browser-facing live output: authorize the Run, then delegate the V6 read. */
export const getRunLiveOutput = query({
  args: {
    runId: v.string(),
    streamArgs: streamQueryArgsValidator,
  },
  returns: liveOutputReadResultValidator,
  handler: async (ctx, args) => {
    const run = await supportAgent.runs.get(ctx, { runId: args.runId });
    if (!run) throw new ConvexError("Run not found");
    await requireThreadAccess(ctx, run.threadId);
    return supportAgent.runs.readLiveOutput(ctx, args);
  },
});

export const listMessages = query({
  args: {
    threadId: v.string(),
    paginationOpts: paginationOptsValidator,
  },
  returns: vPaginationResult(vMessageDoc),
  handler: async (ctx, args) => {
    await requireThreadAccess(ctx, args.threadId);
    return supportAgent.messages.list(ctx, args);
  },
});
