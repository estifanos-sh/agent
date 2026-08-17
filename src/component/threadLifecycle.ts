import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx, QueryCtx } from "./_generated/server.js";

/**
 * Thread deletion is the aggregate boundary for everything written beneath a
 * thread. Every producer reads this record in the mutation that writes its
 * child state; marking it deleting therefore conflicts with an in-flight
 * producer and fences all later ones.
 */
export async function activeThread(
  ctx: QueryCtx | MutationCtx,
  threadId: Id<"threads">,
): Promise<Doc<"threads"> | null> {
  const thread = await ctx.db.get("threads", threadId);
  return thread && !thread.deleting ? thread : null;
}

/** Mark the aggregate before its dependent rows are swept. */
export async function markThreadDeleting(
  ctx: MutationCtx,
  threadId: Id<"threads">,
) {
  const thread = await ctx.db.get("threads", threadId);
  if (!thread) return false;
  if (!thread.deleting)
    await ctx.db.patch("threads", threadId, { deleting: true });
  return true;
}

/**
 * Remove the aggregate root only after this mutation sees every direct child
 * collection empty. A caller that gets false must resweep its tombstoned
 * aggregate, preventing old writers from becoming unreachable orphans.
 */
export async function deleteThreadIfEmpty(
  ctx: MutationCtx,
  threadId: Id<"threads">,
) {
  const thread = await ctx.db.get("threads", threadId);
  if (!thread) return true;
  const [message, run, stream] = await Promise.all([
    ctx.db
      .query("messages")
      .withIndex("threadId_status_tool_order_stepOrder", (q) =>
        q.eq("threadId", threadId),
      )
      .take(1),
    ctx.db
      .query("runs")
      .withIndex("threadId", (q) => q.eq("threadId", threadId))
      .take(1),
    ctx.db
      .query("streamingMessages")
      .withIndex("threadId_state_order_stepOrder", (q) =>
        q.eq("threadId", threadId),
      )
      .take(1),
  ]);
  if (message.length || run.length || stream.length) return false;
  await ctx.db.delete("threads", thread._id);
  return true;
}
