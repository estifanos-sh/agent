import { assert, omit, pick } from "convex-helpers";
import { paginator } from "convex-helpers/server/pagination";
import { partial } from "convex-helpers/validators";
import { paginationOptsValidator } from "convex/server";
import type { ObjectType } from "convex/values";
import {
  type ThreadDoc,
  vPaginationResult,
  vThreadDoc,
} from "../validators.js";
import { api, internal } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import {
  action,
  internalMutation,
  mutation,
  type MutationCtx,
  query,
} from "./_generated/server.js";
import { deleteMessage } from "./messages.js";
import { schema, v } from "./schema.js";
import { deleteStreamsPageForThreadId } from "./streams.js";
import { deleteRunsPageForThreadId } from "./runs.js";
import {
  activeThread,
  deleteThreadIfEmpty,
  markThreadDeleting,
} from "./threadLifecycle.js";

function publicThreadOrNull(thread: Doc<"threads"> | null): ThreadDoc | null {
  if (thread === null) {
    return null;
  }
  return publicThread(thread);
}

function publicThread(thread: Doc<"threads">): ThreadDoc {
  return omit(thread, [
    "defaultSystemPrompt",
    "parentThreadIds",
    "order",
    "deleting",
  ]);
}

export const getThread = query({
  args: { threadId: v.id("threads") },
  handler: async (ctx, args) => {
    return publicThreadOrNull(await ctx.db.get("threads", args.threadId));
  },
  returns: v.union(vThreadDoc, v.null()),
});

export const listThreadsByUserId = query({
  args: {
    userId: v.optional(v.string()),
    order: v.optional(v.union(v.literal("asc"), v.literal("desc"))),
    paginationOpts: v.optional(paginationOptsValidator),
  },
  handler: async (ctx, args) => {
    const threads = await paginator(ctx.db, schema)
      .query("threads")
      .withIndex("userId", (q) => q.eq("userId", args.userId))
      .order(args.order ?? "desc")
      .paginate(args.paginationOpts ?? { cursor: null, numItems: 100 });
    return {
      ...threads,
      page: threads.page.map(publicThread),
    };
  },
  returns: vPaginationResult(vThreadDoc),
});

const vThread = schema.tables.threads.validator;

export const createThread = mutation({
  args: omit(vThread.fields, ["order", "status", "deleting"]),
  handler: async (ctx, args) => {
    const threadId = await ctx.db.insert("threads", {
      ...args,
      status: "active",
    });
    return publicThread((await ctx.db.get("threads", threadId))!);
  },
  returns: vThreadDoc,
});

export const threadFieldsSupportingPatch = [
  "title" as const,
  "summary" as const,
  "status" as const,
  "userId" as const,
];

export const updateThread = mutation({
  args: {
    threadId: v.id("threads"),
    patch: v.object(partial(pick(vThread.fields, threadFieldsSupportingPatch))),
  },
  handler: async (ctx, args) => {
    const thread = await activeThread(ctx, args.threadId);
    assert(thread, `Thread ${args.threadId} not found or is being deleted`);
    await ctx.db.patch("threads", args.threadId, args.patch);
    return publicThread((await ctx.db.get("threads", args.threadId))!);
  },
  returns: vThreadDoc,
});

/**
 * A deletion tombstone is private state: callers still see the normal thread
 * shape, while producers can atomically refuse to attach new durable work.
 */
export const _markDeleting = internalMutation({
  args: { threadId: v.id("threads") },
  returns: v.boolean(),
  handler: async (ctx, args) => markThreadDeleting(ctx, args.threadId),
});

export const searchThreadTitles = query({
  args: {
    query: v.string(),
    userId: v.optional(v.union(v.string(), v.null())),
    limit: v.number(),
  },
  handler: async (ctx, args) => {
    const threads = await ctx.db
      .query("threads")
      .withSearchIndex("title", (q) =>
        args.userId
          ? q.search("title", args.query).eq("userId", args.userId ?? undefined)
          : q.search("title", args.query),
      )
      .take(args.limit);
    return threads.map(publicThread);
  },
  returns: v.array(vThreadDoc),
});

// When we expose this, we need to also hide all the messages and steps
// export const archiveThread = mutation({
//   args: { threadId: v.id("threads") },
//   handler: async (ctx, args) => {
//     const thread = await ctx.db.get(args.threadId);
//     assert(thread, `Thread ${args.threadId} not found`);
//     await ctx.db.patch(args.threadId, { status: "archived" });
//     return publicThread((await ctx.db.get(args.threadId))!);
//   },
//   returns: vThreadDoc,
// });

// TODO: delete thread

/**
 * Use this to delete a thread and everything it contains.
 * It will try to delete all pages synchronously.
 * If it times out or fails, you'll have to run it again.
 */
export const deleteAllForThreadIdSync = action({
  args: { threadId: v.id("threads"), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    // Do not treat a missing Thread as an already-complete deletion. A prior
    // attempt may have removed the parent before it reached Run, Message, or
    // Stream cleanup; this retry must still sweep those dependents.
    await ctx.runMutation(internal.threads._markDeleting, args);
    while (true) {
      let runId: Doc<"runs">["_id"] | undefined;
      while (true) {
        const result: DeleteRunsReturns = await ctx.runMutation(
          internal.threads._deleteRunsPageForThreadId,
          { threadId: args.threadId, runId },
        );
        if (result.isDone) break;
        runId = result.runId;
      }
      let cursor: string | undefined = undefined;
      while (true) {
        const result: DeleteThreadReturns = await ctx.runMutation(
          internal.threads._deletePageForThreadId,
          { threadId: args.threadId, cursor, limit: args.limit },
        );
        if (result.isDone) break;
        cursor = result.cursor;
      }
      await ctx.runAction(api.streams.deleteAllStreamsForThreadIdSync, {
        threadId: args.threadId,
      });
      if (
        await ctx.runMutation(internal.threads._deleteIfEmptyForThreadId, {
          threadId: args.threadId,
        })
      )
        return null;
      // The tombstone prevents normal producers, but an interrupted legacy
      // deletion can leave old children behind. Re-sweep instead of removing
      // the parent and making those rows unreachable.
    }
  },
  returns: v.null(),
});

const publicDeleteThreadArgs = {
  threadId: v.id("threads"),
  // These were public continuation arguments before deletion became a
  // private state machine. Keep accepting them during the upgrade, but do
  // not trust them: every caller-initiated deletion restarts the full sweep.
  cursor: v.optional(v.string()),
  messagesDone: v.optional(v.boolean()),
  streamsDone: v.optional(v.boolean()),
  streamOrder: v.optional(v.number()),
  deltaCursor: v.optional(v.string()),
  limit: v.optional(v.number()),
};

/**
 * The resumable deletion cursor is deliberately internal. A public caller may
 * start deletion, but must not be able to skip a phase or resume a cursor that
 * belongs to a different deletion attempt.
 */
const deleteThreadContinuationArgs = {
  threadId: v.id("threads"),
  cursor: v.optional(v.string()),
  messagesDone: v.optional(v.boolean()),
  runsDone: v.optional(v.boolean()),
  runsRunId: v.optional(v.id("runs")),
  streamsDone: v.optional(v.boolean()),
  streamOrder: v.optional(v.number()),
  deltaCursor: v.optional(v.string()),
  limit: v.optional(v.number()),
  deleteThread: v.optional(v.boolean()),
};
type DeleteThreadContinuationArgs = ObjectType<
  typeof deleteThreadContinuationArgs
>;
const deleteThreadReturns = {
  cursor: v.string(),
  isDone: v.boolean(),
};
type DeleteThreadReturns = ObjectType<typeof deleteThreadReturns>;
const deleteRunsReturns = {
  isDone: v.boolean(),
  runId: v.optional(v.id("runs")),
};
type DeleteRunsReturns = ObjectType<typeof deleteRunsReturns>;

export const _deletePageForThreadId = internalMutation({
  args: deleteThreadContinuationArgs,
  handler: deletePageForThreadIdHandler,
  returns: deleteThreadReturns,
});
export const _deleteRunsPageForThreadId = internalMutation({
  args: {
    threadId: v.id("threads"),
    runId: v.optional(v.id("runs")),
  },
  handler: deleteRunsPageForThreadId,
  returns: deleteRunsReturns,
});

/**
 * The parent is deleted only after the aggregate sweep observes no direct
 * children. This final read also makes an old or concurrent cleanup retry
 * rather than orphaning a late legacy row.
 */
export const _deleteIfEmptyForThreadId = internalMutation({
  args: { threadId: v.id("threads") },
  returns: v.boolean(),
  handler: (ctx, args) => deleteThreadIfEmpty(ctx, args.threadId),
});

const deleteAllForThreadIdAsyncReturns = v.object({ isDone: v.boolean() });

async function continueDeleteAllForThreadIdAsync(
  ctx: MutationCtx,
  args: DeleteThreadContinuationArgs,
): Promise<{ isDone: boolean }> {
  // A missing parent is not proof that its dependents are gone: an older
  // continuation, or a previous sync attempt, may already have removed it.
  // Continue sweeping all dependent tables so retries remain idempotent.
  await markThreadDeleting(ctx, args.threadId);

  let runsResult = {
    isDone: args.runsDone ?? false,
    runId: args.runsRunId,
  };
  if (!args.runsDone) {
    runsResult = await deleteRunsPageForThreadId(ctx, {
      threadId: args.threadId,
      runId: args.runsRunId,
    });
  }
  if (!runsResult.isDone) {
    await ctx.scheduler.runAfter(
      0,
      internal.threads._continueDeleteAllForThreadIdAsync,
      {
        ...args,
        runsDone: false,
        runsRunId: runsResult.runId,
      },
    );
    return { isDone: false };
  }

  let messagesResult = {
    isDone: args.messagesDone ?? false,
    cursor: args.cursor,
  };
  if (!args.messagesDone) {
    messagesResult = await deletePageForThreadIdHandler(ctx, {
      ...args,
      deleteThread: false,
    });
  }
  let streamResult = {
    isDone: args.streamsDone ?? false,
    streamOrder: args.streamOrder,
    deltaCursor: args.deltaCursor,
  };
  if (!args.streamsDone) {
    streamResult = await deleteStreamsPageForThreadId(ctx, {
      threadId: args.threadId,
      streamOrder: args.streamOrder,
      deltaCursor: args.deltaCursor,
    });
  }
  const swept = messagesResult.isDone && streamResult.isDone;
  const isDone =
    swept &&
    (await deleteThreadIfEmpty(ctx, args.threadId));
  if (!isDone) {
    await ctx.scheduler.runAfter(
      0,
      internal.threads._continueDeleteAllForThreadIdAsync,
      {
        threadId: args.threadId,
        // If the final emptiness check found a child, restart every phase. This
        // is cheap for an empty aggregate and keeps an old writer from becoming
        // an orphan after a partial pre-tombstone deletion.
        runsDone: swept ? false : runsResult.isDone,
        runsRunId: swept ? undefined : runsResult.runId,
        cursor: swept ? undefined : messagesResult.cursor,
        messagesDone: swept ? false : messagesResult.isDone,
        streamsDone: swept ? false : streamResult.isDone,
        streamOrder: swept ? undefined : streamResult.streamOrder,
        deltaCursor: swept ? undefined : streamResult.deltaCursor,
        limit: args.limit,
      },
    );
  }
  return { isDone };
}

export const _continueDeleteAllForThreadIdAsync = internalMutation({
  args: deleteThreadContinuationArgs,
  handler: continueDeleteAllForThreadIdAsync,
  returns: deleteAllForThreadIdAsyncReturns,
});

/**
 * Use this to delete a thread and everything it contains.
 * It will continue deleting pages asynchronously.
 */
export const deleteAllForThreadIdAsync = mutation({
  args: publicDeleteThreadArgs,
  handler: async (ctx, args) => {
    await markThreadDeleting(ctx, args.threadId);
    // Legacy continuation fields are accepted only for wire compatibility.
    // The aggregate owns its cursor; a public retry cannot skip Run or
    // staged-output cleanup by presenting an old continuation.
    return continueDeleteAllForThreadIdAsync(ctx, {
      threadId: args.threadId,
      limit: args.limit,
    });
  },
  returns: deleteAllForThreadIdAsyncReturns,
});

async function deletePageForThreadIdHandler(
  ctx: MutationCtx,
  args: DeleteThreadContinuationArgs,
): Promise<DeleteThreadReturns> {
  const messages = await paginator(ctx.db, schema)
    .query("messages")
    .withIndex("threadId_status_tool_order_stepOrder", (q) =>
      q.eq("threadId", args.threadId),
    )
    .paginate({
      numItems: args.limit ?? 100,
      cursor: args.cursor ?? null,
    });
  // Refcount changes share file records, so deletion is deliberately ordered.
  for (const message of messages.page) await deleteMessage(ctx, message);
  return {
    cursor: messages.continueCursor,
    isDone: messages.isDone,
  };
}
