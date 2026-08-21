import { paginator } from "convex-helpers/server/pagination";
import { stream } from "convex-helpers/server/stream";
import { nullable } from "convex-helpers/validators";
import { paginationOptsValidator } from "convex/server";
import type { ObjectType } from "convex/values";
import { vPaginationResult } from "../validators.js";
import { internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import {
  action,
  internalMutation,
  internalQuery,
  mutation,
  type MutationCtx,
  query,
} from "./_generated/server.js";
import { deleteMessage } from "./messages.js";
import { deleteStreamsPageForThreadId } from "./streams.js";
import { deleteRunsPageForThreadId } from "./runs.js";
import { deleteThreadIfEmpty, markThreadDeleting } from "./threadLifecycle.js";
import { schema, v } from "./schema.js";

// Note: it only searches for users with threads
export const listUsersWithThreads = query({
  args: {
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    const results = await stream(ctx.db, schema)
      .query("threads")
      .withIndex("userId", (q) => q.gt("userId", ""))
      .distinct(["userId"])
      .paginate(args.paginationOpts);
    return {
      ...results,
      page: results.page.map((t) => t.userId).filter((t): t is string => !!t),
    };
  },
  returns: vPaginationResult(v.string()),
});

export const deleteAllForUserId = action({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    let threadsCursor = null;
    let threadInProgress = null;
    let messagesCursor = null;
    let streamsInProgress = false;
    let runsInProgress = false;
    let runsRunId: Id<"runs"> | undefined = undefined;
    let streamOrder = undefined;
    let deltaCursor = undefined;
    let isDone = false;
    while (!isDone) {
      const result: DeleteAllReturns = await ctx.runMutation(
        internal.users._deletePageForUserId,
        {
          userId: args.userId,
          messagesCursor,
          threadInProgress,
          threadsCursor,
          streamsInProgress,
          runsInProgress,
          runsRunId,
          streamOrder,
          deltaCursor,
        },
      );
      messagesCursor = result.messagesCursor;
      threadInProgress = result.threadInProgress;
      threadsCursor = result.threadsCursor;
      streamsInProgress = result.streamsInProgress ?? false;
      runsInProgress = result.runsInProgress ?? false;
      runsRunId = result.runsRunId;
      streamOrder = result.streamOrder;
      deltaCursor = result.deltaCursor;
      isDone = result.isDone;
    }
  },
  returns: v.null(),
});

export const deleteAllForUserIdAsync = mutation({
  args: {
    userId: v.string(),
  },
  handler: async (ctx, args) => {
    const isDone = await deleteAllForUserIdAsyncHandler(ctx, {
      userId: args.userId,
      messagesCursor: null,
      threadsCursor: null,
      threadInProgress: null,
      streamsInProgress: false,
      runsInProgress: false,
      runsRunId: undefined,
      streamOrder: undefined,
      deltaCursor: undefined,
    });
    return isDone;
  },
  returns: v.boolean(),
});

const deleteAllArgs = {
  userId: v.string(),
  messagesCursor: nullable(v.string()),
  threadsCursor: nullable(v.string()),
  threadInProgress: nullable(v.id("threads")),
  streamsInProgress: v.optional(v.boolean()),
  runsInProgress: v.optional(v.boolean()),
  runsRunId: v.optional(v.id("runs")),
  streamOrder: v.optional(v.number()),
  deltaCursor: v.optional(v.string()),
};
type DeleteAllArgs = ObjectType<typeof deleteAllArgs>;
const deleteAllReturns = {
  threadsCursor: v.string(),
  threadInProgress: nullable(v.id("threads")),
  messagesCursor: nullable(v.string()),
  streamsInProgress: v.optional(v.boolean()),
  runsInProgress: v.optional(v.boolean()),
  runsRunId: v.optional(v.id("runs")),
  streamOrder: v.optional(v.number()),
  deltaCursor: v.optional(v.string()),
  isDone: v.boolean(),
};
type DeleteAllReturns = ObjectType<typeof deleteAllReturns>;

export const _deleteAllForUserIdAsync = internalMutation({
  args: deleteAllArgs,
  handler: deleteAllForUserIdAsyncHandler,
  returns: v.boolean(),
});

async function deleteAllForUserIdAsyncHandler(
  ctx: MutationCtx,
  args: DeleteAllArgs,
): Promise<boolean> {
  const result = await deletePageForUserId(ctx, args);
  if (!result.isDone) {
    await ctx.scheduler.runAfter(0, internal.users._deleteAllForUserIdAsync, {
      userId: args.userId,
      messagesCursor: result.messagesCursor,
      threadsCursor: result.threadsCursor,
      threadInProgress: result.threadInProgress,
      streamsInProgress: result.streamsInProgress ?? false,
      runsInProgress: result.runsInProgress ?? false,
      runsRunId: result.runsRunId,
      streamOrder: result.streamOrder,
      deltaCursor: result.deltaCursor,
    });
  }
  return result.isDone;
}

export const _deletePageForUserId = internalMutation({
  args: deleteAllArgs,
  handler: deletePageForUserId,
  returns: deleteAllReturns,
});
async function deletePageForUserId(
  ctx: MutationCtx,
  args: DeleteAllArgs,
): Promise<DeleteAllReturns> {
  let threadInProgress: Id<"threads"> | null = args.threadInProgress;
  let threadsCursor: string | null = args.threadsCursor;
  let messagesCursor: string | null = args.messagesCursor;
  let streamsInProgress: boolean = args.streamsInProgress ?? false;
  // A continuation produced before Run cleanup existed has a current thread
  // but no `runsInProgress` marker. Treat that shape as entering the Run
  // phase, rather than letting it delete Messages and the parent around a
  // still-live Generation.
  let runsInProgress: boolean =
    args.runsInProgress ?? threadInProgress !== null;
  let runsRunId: Id<"runs"> | undefined = args.runsRunId;
  let streamOrder: number | undefined = args.streamOrder;
  let deltaCursor: string | undefined = args.deltaCursor;

  // Continuations may be retried with a saved thread id; keep the tombstone
  // invariant even when this mutation did not select the thread itself.
  if (threadInProgress) await markThreadDeleting(ctx, threadInProgress);

  // Phase 1: Get a thread to work on if we don't have one
  if (!threadsCursor || !threadInProgress) {
    const threads = await paginator(ctx.db, schema)
      .query("threads")
      .withIndex("userId", (q) => q.eq("userId", args.userId))
      .order("desc")
      .paginate({
        numItems: 1,
        cursor: args.threadsCursor ?? null,
      });
    threadsCursor = threads.continueCursor;
    if (threads.page.length > 0) {
      threadInProgress = threads.page[0]._id;
      // This selection and tombstone must be one mutation. Otherwise a Run
      // can be created in the gap before the next deletion continuation.
      await markThreadDeleting(ctx, threadInProgress);
      messagesCursor = null;
      streamsInProgress = false;
      runsInProgress = true;
      runsRunId = undefined;
      streamOrder = undefined;
      deltaCursor = undefined;
    } else {
      return {
        isDone: true,
        threadsCursor,
        threadInProgress,
        messagesCursor,
        streamsInProgress,
        runsInProgress,
        runsRunId,
        streamOrder,
        deltaCursor,
      };
    }
  }

  // Runs are deleted ahead of Messages. Their staged outputs are file owners;
  // dropping messages first would let a late provider result recreate state in
  // a thread that is being torn down.
  if (runsInProgress) {
    const runs = await deleteRunsPageForThreadId(ctx, {
      threadId: threadInProgress!,
      runId: runsRunId,
    });
    runsInProgress = !runs.isDone;
    runsRunId = runs.isDone ? undefined : runs.runId;
    if (runsInProgress) {
      return {
        messagesCursor,
        threadsCursor,
        threadInProgress,
        streamsInProgress,
        runsInProgress,
        runsRunId,
        streamOrder,
        deltaCursor,
        isDone: false,
      };
    }
  }

  // Phase 2: Delete messages for the current thread
  if (!streamsInProgress) {
    const messages = await paginator(ctx.db, schema)
      .query("messages")
      .withIndex("threadId_status_tool_order_stepOrder", (q) =>
        q.eq("threadId", threadInProgress!),
      )
      .order("desc")
      .paginate({
        numItems: 100,
        cursor: args.messagesCursor,
      });
    await Promise.all(messages.page.map((m) => deleteMessage(ctx, m)));

    if (messages.isDone) {
      // Messages are done, move to streams deletion phase
      streamsInProgress = true;
      messagesCursor = null;
      streamOrder = undefined;
      deltaCursor = undefined;
    } else {
      messagesCursor = messages.continueCursor;
    }

    return {
      messagesCursor,
      threadsCursor,
      threadInProgress,
      streamsInProgress,
      runsInProgress,
      runsRunId,
      streamOrder,
      deltaCursor,
      isDone: false,
    };
  }

  // Phase 3: Delete streams for the current thread
  const streamResult = await deleteStreamsPageForThreadId(ctx, {
    threadId: threadInProgress!,
    streamOrder,
    deltaCursor,
  });

  if (streamResult.isDone) {
    // Do not remove the parent until a final aggregate read finds no legacy
    // children. If it finds one, restart every phase under the tombstone.
    if (!(await deleteThreadIfEmpty(ctx, threadInProgress!))) {
      return {
        messagesCursor: null,
        threadsCursor,
        threadInProgress,
        streamsInProgress: false,
        runsInProgress: true,
        runsRunId: undefined,
        streamOrder: undefined,
        deltaCursor: undefined,
        isDone: false,
      };
    }
    threadInProgress = null;
    messagesCursor = null;
    streamsInProgress = false;
    runsInProgress = false;
    runsRunId = undefined;
    streamOrder = undefined;
    deltaCursor = undefined;
  } else {
    // Continue with streams deletion
    streamOrder = streamResult.streamOrder;
    deltaCursor = streamResult.deltaCursor;
  }

  return {
    messagesCursor,
    threadsCursor,
    threadInProgress,
    streamsInProgress,
    runsInProgress,
    runsRunId,
    streamOrder,
    deltaCursor,
    isDone: false,
  };
}

export const getThreadUserId = internalQuery({
  args: {
    threadId: v.id("threads"),
  },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, args) => {
    const thread = await ctx.db.get("threads", args.threadId);
    return thread?.userId ?? null;
  },
});
