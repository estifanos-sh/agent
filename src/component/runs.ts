import {
  streamQueryArgsValidator,
  tryDecodeStreamReadCursor,
} from "@convex-dev/stream";
import { assert } from "convex-helpers";
import { paginator } from "convex-helpers/server/pagination";
import {
  makeFunctionReference,
  paginationOptsValidator,
  type FunctionHandle,
} from "convex/server";
import {
  convexToJson,
  getConvexSize,
  getDocumentSize,
  type Value,
} from "convex/values";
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
import {
  addMessagesHandler,
  getMaxMessage,
  materializeSuccessfulAssistantMessage,
  MessageDocumentTooLargeError,
  MAX_CONVEX_DOCUMENT_BYTES,
  isConvexDocumentTooLarge,
} from "./messages.js";
import { schema, v } from "./schema.js";
import {
  vMessage,
  vUserMessage,
  vSuccessfulAssistantMessageWithMetadataInternal,
} from "../validators.js";
import { changeRefcount } from "./files.js";
import { activeThread } from "./threadLifecycle.js";
import { generationText } from "./liveOutput.js";

const LEASE_MS = 30_000;
// It outlives a maximum provider action, but terminal streams are shortened
// promptly to the reconnect window below.
const INITIAL_LIVE_OUTPUT_EXPIRY_MS = 31 * 60 * 1_000;
const LIVE_OUTPUT_RECONNECT_GRACE_MS = 5 * 60 * 1_000;
// The default Convex runtime permits actions to run for up to 30 minutes.
// Once the provider boundary has been crossed, we deliberately never
// re-dispatch it: if the action dies before recording an outcome, a human (or
// a future explicit reconciliation API) must decide whether the provider side
// effect happened. Node actions have a shorter ceiling, so this is deliberately
// a conservative ambiguity deadline rather than a retry timer.
const DEFAULT_RUNTIME_PROVIDER_OUTCOME_WINDOW_MS = 30 * 60 * 1_000;
// Keep preparation comfortably below Convex's transaction and return limits.
// This is deliberately a serialized-byte budget, rather than a token budget:
// provider adapters are free to impose a stricter model-specific budget.
const MAX_SELECTION_ROWS = 256;
const MAX_SELECTION_BYTES = 512 * 1024;
const MAX_SELECTION_SHARD_BYTES = MAX_SELECTION_BYTES / 4;
// Each staged file is read and written while ownership is acquired or
// released. Keep a generous safety margin below Convex transaction limits.
const MAX_OUTPUT_FILE_IDS = 128;
const SELECTION_VERSION = "thread-through/v2";
// `defineStream.run` needs a direct maintenance reference. Keep it outside the
// function export so generated API typing does not form a self-reference.
const liveOutputMaintenance = makeFunctionReference<"mutation">(
  "runs:maintainLiveOutput",
);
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
  v.literal("requires_attention"),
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
    liveOutputStreamId: _los,
    liveOutputAttempt: _loa,
    leaseExpiresAt: _l,
    invocationKey: _ik,
    watchdogEpoch: _we,
    watchdogDeadline: _wd,
    ...value
  } = generation;
  return value;
}
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value)
    // This digest is durable state, so sorting must not depend on the host
    // locale. JavaScript string comparison is deterministic code-unit order.
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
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
function semanticBytes(value: Value) {
  return getConvexSize(value);
}

class GenerationOutputDocumentTooLargeError extends Error {
  constructor(readonly bytes: number) {
    super(
      `Generation output exceeds Convex's ${MAX_CONVEX_DOCUMENT_BYTES} byte document limit (${bytes} bytes)`,
    );
  }
}

class GenerationOutputFileLimitError extends Error {
  constructor(readonly count: number) {
    super(
      `Generation output references ${count} distinct files; the limit is ${MAX_OUTPUT_FILE_IDS}`,
    );
  }
}

function normalizeProviderOutput(
  output: typeof vSuccessfulAssistantMessageWithMetadataInternal.type,
) {
  // Canonical Message text is derived from assistant content; keeping an
  // arbitrary provider copy can make escrow fail for no semantic reason.
  const { text: _text, fileIds, ...rest } = output;
  const uniqueFileIds = fileIds ? [...new Set(fileIds)] : undefined;
  if ((uniqueFileIds?.length ?? 0) > MAX_OUTPUT_FILE_IDS)
    throw new GenerationOutputFileLimitError(uniqueFileIds!.length);
  return uniqueFileIds?.length ? { ...rest, fileIds: uniqueFileIds } : rest;
}

function ensureGenerationOutputFits(
  generationId: Id<"generations">,
  output: typeof vSuccessfulAssistantMessageWithMetadataInternal.type,
  outputDigest: string,
) {
  const bytes = getDocumentSize({ generationId, output, outputDigest });
  if (isConvexDocumentTooLarge(bytes))
    throw new GenerationOutputDocumentTooLargeError(bytes);
}
type Selection =
  | { kind: "selected"; rows: Doc<"messages">[]; bytes: number }
  | { kind: "limit"; message: string };

/**
 * Select complete `order` groups ending at the exact checkpoint. An order is
 * the durable turn boundary: it keeps every tool call/result and final answer
 * together. We query the pre-existing status/tool index twice and merge it,
 * avoiding a deployment-wide backfill index solely for Run preparation.
 */
async function selectedMessages(
  ctx: QueryCtx | MutationCtx,
  threadId: Id<"threads">,
  throughMessageId: Id<"messages">,
  order: number,
  stepOrder: number,
  limit: number,
): Promise<Selection> {
  // The four independent index scans each receive a quarter of the durable
  // input budget. `maximumBytesRead` bounds database bytes before we inspect
  // document contents, preventing the selector itself from overflowing the
  // transaction read budget on large legacy messages.
  const fetch = Math.min(limit, MAX_SELECTION_ROWS) + 1;
  const [sameFalse, priorFalse, sameTrue, priorTrue] = await Promise.all(
    [false, true].flatMap((tool) => [
      paginator(ctx.db, schema)
        .query("messages")
        .withIndex("threadId_status_tool_order_stepOrder", (q) =>
          q
            .eq("threadId", threadId)
            .eq("status", "success")
            .eq("tool", tool)
            .eq("order", order),
        )
        .order("asc")
        .paginate({
          cursor: null,
          numItems: fetch,
          maximumRowsRead: fetch,
          maximumBytesRead: MAX_SELECTION_SHARD_BYTES,
        }),
      paginator(ctx.db, schema)
        .query("messages")
        .withIndex("threadId_status_tool_order_stepOrder", (q) =>
          q
            .eq("threadId", threadId)
            .eq("status", "success")
            .eq("tool", tool)
            .lt("order", order),
        )
        .order("desc")
        .paginate({
          cursor: null,
          numItems: fetch,
          maximumRowsRead: fetch,
          maximumBytesRead: MAX_SELECTION_SHARD_BYTES,
        }),
    ]),
  );
  const sameOrder = [...sameFalse.page, ...sameTrue.page]
    .filter((row) => row.stepOrder <= stepOrder)
    .sort((a, b) => a.order - b.order || a.stepOrder - b.stepOrder);
  if (!sameOrder.some((row) => row._id === throughMessageId)) {
    return { kind: "limit", message: "Checkpoint prompt is unavailable" };
  }
  const selected: Doc<"messages">[] = [];
  let bytes = 0;
  const addGroup = (group: Doc<"messages">[]) => {
    const groupBytes = semanticBytes(group.map(semanticMessage) as Value);
    if (selected.length + group.length > limit) return false;
    if (bytes + groupBytes > MAX_SELECTION_BYTES) return false;
    selected.unshift(...group);
    bytes += groupBytes;
    return true;
  };
  // The checkpoint turn is mandatory; any limit failure is permanent for this
  // invocation and must never become a provider retry loop.
  if (!addGroup(sameOrder)) {
    return {
      kind: "limit",
      message: `Checkpoint turn exceeds ${limit} rows or ${MAX_SELECTION_BYTES} bytes`,
    };
  }
  const prior = [...priorFalse.page, ...priorTrue.page].sort(
    (a, b) => b.order - a.order || b.stepOrder - a.stepOrder,
  );
  const groups = new Map<number, Doc<"messages">[]>();
  for (const row of prior)
    groups.set(row.order, [...(groups.get(row.order) ?? []), row]);
  // A truncated shard has an unknown suffix of *older* orders. The other
  // shard may have returned those older rows in full, but they are not safe to
  // use on their own: an order is a cross-shard turn boundary. Use the newest
  // truncated boundary as one common cutoff, rather than only skipping each
  // individual boundary row.
  let newestUnsafeOrder: number | undefined;
  const priorFalseBoundary = priorFalse.page.at(-1);
  const priorTrueBoundary = priorTrue.page.at(-1);
  if (!priorFalse.isDone && priorFalseBoundary)
    newestUnsafeOrder = priorFalseBoundary.order;
  if (!priorTrue.isDone && priorTrueBoundary)
    newestUnsafeOrder =
      newestUnsafeOrder === undefined
        ? priorTrueBoundary.order
        : Math.max(newestUnsafeOrder, priorTrueBoundary.order);
  for (const [groupOrder, group] of groups) {
    if (newestUnsafeOrder !== undefined && groupOrder <= newestUnsafeOrder)
      continue;
    group.sort((a, b) => a.stepOrder - b.stepOrder);
    // A context window is a suffix of complete turns. Once one complete turn
    // no longer fits, no older turn may be added.
    if (!addGroup(group)) break;
  }
  return { kind: "selected", rows: selected, bytes };
}

async function armWatchdog(
  ctx: MutationCtx,
  generationId: Id<"generations">,
  runId: Id<"runs">,
  previousEpoch: number,
  delayMs: number,
) {
  const watchdogEpoch = previousEpoch + 1;
  const watchdogDeadline = Date.now() + delayMs;
  await ctx.db.patch("generations", generationId, {
    watchdogEpoch,
    watchdogDeadline,
  });
  await ctx.scheduler.runAfter(delayMs, internal.runs.recover, {
    runId,
    generationId,
    watchdogEpoch,
  });
}

type Checkpoint =
  | { kind: "valid"; rows: Doc<"messages">[] }
  | { kind: "missing-prompt" }
  | { kind: "unavailable"; error: string }
  | { kind: "changed" };

/**
 * The Generation input is a compact semantic checkpoint, not a copied prompt.
 * Re-read it in every transition that can cross an external side-effect
 * boundary. Mutations make that validation and any subsequent write atomic.
 */
async function checkpointForGeneration(
  ctx: QueryCtx | MutationCtx,
  run: Doc<"runs">,
  input: Doc<"generationInputs"> | null,
): Promise<Checkpoint> {
  if (!input)
    return { kind: "unavailable", error: "Generation input record missing" };
  if (
    input.threadId !== run.threadId ||
    input.throughMessageId !== run.promptMessageId
  )
    return { kind: "changed" };
  const prompt = await ctx.db.get("messages", input.throughMessageId);
  if (!prompt) return { kind: "missing-prompt" };
  if (prompt.status !== "success") return { kind: "changed" };
  const rows = await selectedMessages(
    ctx,
    input.threadId,
    input.throughMessageId,
    input.throughOrder,
    input.throughStepOrder,
    input.selectionLimit,
  );
  if (rows.kind === "limit") {
    return { kind: "unavailable", error: rows.message };
  }
  if (
    rows.rows.length !== input.messageCount ||
    rows.bytes !== input.messageBytes ||
    rows.rows.at(-1)?._id !== input.throughMessageId ||
    (await digest(rows.rows.map(semanticMessage))) !== input.messageDigest
  )
    return { kind: "changed" };
  return { kind: "valid", rows: rows.rows };
}

export const start = mutation({
  args: {
    threadId: v.id("threads"),
    idempotencyKey: v.string(),
    agentName: v.string(),
    // A Run always owns the new user turn that establishes its checkpoint.
    // Keep that fact in the public wire validator rather than relying only on
    // a runtime assertion so generated clients cannot start a Run from an
    // assistant or tool message.
    message: vUserMessage,
    modelHandle: v.string(),
    modelRevision: v.string(),
    modelConfig: v.any(),
    selectionLimit: v.number(),
  },
  returns: publicRun,
  handler: async (ctx, args) => {
    // Check the aggregate before idempotency lookup too: a retry must not
    // observe a stale Run as a successful start after deletion has begun.
    assert(
      await activeThread(ctx, args.threadId),
      "Thread not found or is being deleted",
    );
    const existing = await ctx.db
      .query("runs")
      .withIndex("threadId_idempotencyKey", (q) =>
        q
          .eq("threadId", args.threadId)
          .eq("idempotencyKey", args.idempotencyKey),
      )
      .unique();
    if (existing) return exposeRun(existing);
    const active = (
      await Promise.all(
        (["queued", "running", "requires_attention"] as const).map(
          async (status) =>
            await ctx.db
              .query("runs")
              .withIndex("threadId_status", (q) =>
                q.eq("threadId", args.threadId).eq("status", status),
              )
              .first(),
        ),
      )
    ).find((run) => run !== null);
    assert(!active, "Thread already has an active Run");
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
        args.selectionLimit <= MAX_SELECTION_ROWS,
      `selectionLimit must be an integer from 1 through ${MAX_SELECTION_ROWS}`,
    );
    const rows = await selectedMessages(
      ctx,
      args.threadId,
      promptMessageId,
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
      messageCount: rows.kind === "selected" ? rows.rows.length : 0,
      messageBytes: rows.kind === "selected" ? rows.bytes : 0,
      messageDigest:
        rows.kind === "selected"
          ? await digest(rows.rows.map(semanticMessage))
          : await digest([]),
      selectionVersion: SELECTION_VERSION,
      selectionLimit: args.selectionLimit,
    });
    // The projection is allocated in the same transaction as its Generation,
    // so a reader can never bind a Run to an unrelated stream.
    const liveOutput = await generationText.create(ctx, {
      expiresAt: Date.now() + INITIAL_LIVE_OUTPUT_EXPIRY_MS,
    });
    const generationId = await ctx.db.insert("generations", {
      runId,
      inputId,
      sequence: 0,
      status: rows.kind === "selected" ? "queued" : "failed",
      modelHandle: args.modelHandle,
      modelRevision: args.modelRevision,
      modelConfig: args.modelConfig,
      fence: 0,
      attempt: 0,
      liveOutputStreamId: liveOutput.streamId,
      liveOutputAttempt: liveOutput.attempt,
      invocationKey: `${runId}:0:pending`,
      watchdogEpoch: 0,
      error: rows.kind === "limit" ? rows.message : undefined,
    });
    await ctx.db.patch("generations", generationId, {
      invocationKey: `${generationId}:0`,
    });
    await ctx.db.patch("runs", runId, {
      activeGenerationId: generationId,
      ...(rows.kind === "limit"
        ? { status: "failed", error: rows.message }
        : {}),
    });
    // Stream V6 only reclaims expiry when asked; this makes an abandoned
    // active projection self-cleaning while a later terminal grace callback
    // can safely supersede it.
    await ctx.scheduler.runAfter(
      INITIAL_LIVE_OUTPUT_EXPIRY_MS,
      internal.runs.expireLiveOutput,
      { streamId: liveOutput.streamId },
    );
    if (rows.kind === "selected") {
      await ctx.scheduler.runAfter(0, internal.runs.drive, { runId });
      await armWatchdog(ctx, generationId, runId, 0, LEASE_MS);
    } else {
      await generationText.fail(ctx, {
        streamId: liveOutput.streamId,
        attempt: liveOutput.attempt,
        error: { code: "input_unavailable", message: rows.message },
      });
      await generationText.touch(ctx, {
        streamId: liveOutput.streamId,
        expiresAt: Date.now() + LIVE_OUTPUT_RECONNECT_GRACE_MS,
      });
      await ctx.scheduler.runAfter(
        LIVE_OUTPUT_RECONNECT_GRACE_MS,
        internal.runs.expireLiveOutput,
        { streamId: liveOutput.streamId },
      );
    }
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

/**
 * Read the active Generation's live text without accepting a caller-selected
 * stream id. The Stream package owns the cursor format and validates that a
 * resumed cursor remains bound to this projection and attempt.
 */
export const readLiveOutput = query({
  args: {
    runId: v.id("runs"),
    generationId: v.id("generations"),
    streamArgs: streamQueryArgsValidator,
  },
  returns: generationText.returns.read,
  handler: async (ctx, args) => {
    const run = await ctx.db.get("runs", args.runId);
    assert(run, "Run not found");
    assert(
      run.activeGenerationId === args.generationId,
      "Generation is not active for this Run",
    );
    const generation = await ctx.db.get("generations", args.generationId);
    const streamId = generation?.liveOutputStreamId;
    assert(
      generation?.runId === run._id,
      "Generation does not belong to this Run",
    );
    assert(
      streamId !== undefined,
      "Live output is unavailable for this Generation",
    );
    const stream = await generationText.get(ctx, {
      streamId,
    });
    assert(
      stream && stream.status !== "deleting",
      "Live output is no longer available",
    );
    const decodedCursor = tryDecodeStreamReadCursor(args.streamArgs.cursor);
    const read = await generationText.read(ctx, {
      streamId,
      ...args.streamArgs,
      // A Run can move to another Generation while a browser still holds the
      // previous projection's V6 cursor. Start the newly active projection at
      // its beginning; the client reconciler will observe the new stream id
      // and revision-fence its local buffer. Cursors remain package-owned.
      cursor:
        decodedCursor && decodedCursor.streamId !== streamId
          ? null
          : args.streamArgs.cursor,
    });
    const { error: _streamError, ...base } = read;
    if (generation.status === "completed")
      return { ...base, status: "done" as const };
    if (generation.status === "canceled")
      return { ...base, status: "canceled" as const };
    if (
      generation.status === "failed" ||
      generation.status === "input_changed"
    ) {
      return {
        ...base,
        status: "failed" as const,
        error: {
          code: "generation_failed",
          message: generation.error ?? "Generation failed",
        },
      };
    }
    return read;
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
    const page = await paginator(ctx.db, schema)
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
    if (!(await activeThread(ctx, run.threadId))) return exposeRun(run);
    if (
      run.status === "completed" ||
      run.status === "failed" ||
      run.status === "canceled"
    )
      return exposeRun(run);
    const generation = run.activeGenerationId
      ? await ctx.db.get("generations", run.activeGenerationId)
      : null;
    if (generation) await terminalizeGeneration(ctx, generation, "canceled");
    await ctx.db.patch("runs", run._id, {
      status: "canceled",
      cancelRequested: true,
    });
    return exposeRun((await ctx.db.get("runs", run._id))!);
  },
});

/** Append provider text only while the current fenced invocation owns it. */
export const appendLiveOutput = mutation({
  args: {
    generationId: v.id("generations"),
    fence: v.number(),
    text: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const generation = await ctx.db.get("generations", args.generationId);
    const streamId = generation?.liveOutputStreamId;
    const streamAttempt = generation?.liveOutputAttempt;
    if (
      !generation ||
      generation.fence !== args.fence ||
      streamId === undefined ||
      streamAttempt === undefined ||
      generation.status !== "outcome_unknown"
    )
      return false;
    const run = await ctx.db.get("runs", generation.runId);
    if (
      !run ||
      run.activeGenerationId !== generation._id ||
      run.cancelRequested ||
      !(await activeThread(ctx, run.threadId))
    )
      return false;
    const stream = await generationText.get(ctx, {
      streamId,
    });
    if (
      !stream ||
      stream.attempt !== streamAttempt ||
      stream.status === "done" ||
      stream.status === "failed" ||
      stream.status === "canceled" ||
      stream.status === "deleting"
    )
      return false;
    await generationText.append(ctx, {
      streamId,
      attempt: streamAttempt,
      event: args.text,
    });
    return true;
  },
});

/** Package-managed bounded drain for a projection that is already deleting. */
export const maintainLiveOutput = internalMutation({
  args: generationText.args.run,
  returns: generationText.returns.run,
  handler: async (ctx, args) =>
    await generationText.run(ctx, args, {
      run: liveOutputMaintenance as never,
    }),
});

/** Start Stream V6's bounded deletion only after the reconnect grace period. */
export const expireLiveOutput = internalMutation({
  args: { streamId: v.id("generationText") },
  returns: v.null(),
  handler: async (ctx, args) => {
    await generationText.deleteIfExpired(
      ctx,
      { streamId: args.streamId, cutoff: Date.now() },
      { run: liveOutputMaintenance as never },
    );
    return null;
  },
});

/** Release temporary output-file ownership before a Generation becomes terminal. */
async function releaseStagedOutput(
  ctx: MutationCtx,
  generationId: Id<"generations">,
) {
  const staged = await ctx.db
    .query("generationOutputs")
    .withIndex("generationId", (q) => q.eq("generationId", generationId))
    .unique();
  if (!staged) return;
  await changeRefcount(ctx, staged.output.fileIds ?? [], []);
  await ctx.db.delete("generationOutputs", staged._id);
}

async function deleteLiveOutput(
  ctx: MutationCtx,
  generation: Doc<"generations">,
) {
  const streamId = generation.liveOutputStreamId;
  if (streamId === undefined) return;
  const stream = await generationText.get(ctx, {
    streamId,
  });
  if (!stream || stream.status === "deleting") return;
  await generationText.delete(
    ctx,
    { streamId },
    { run: liveOutputMaintenance as never },
  );
}

async function retainTerminalLiveOutput(
  ctx: MutationCtx,
  generation: Doc<"generations">,
) {
  const streamId = generation.liveOutputStreamId;
  if (streamId === undefined) return;
  const stream = await generationText.get(ctx, { streamId });
  if (!stream || stream.status === "deleting") return;
  await generationText.touch(ctx, {
    streamId,
    expiresAt: Date.now() + LIVE_OUTPUT_RECONNECT_GRACE_MS,
  });
  await ctx.scheduler.runAfter(
    LIVE_OUTPUT_RECONNECT_GRACE_MS,
    internal.runs.expireLiveOutput,
    { streamId },
  );
}

async function terminalizeLiveOutput(
  ctx: MutationCtx,
  generation: Doc<"generations">,
  status: "done" | "failed" | "canceled",
  error?: string,
) {
  const streamId = generation.liveOutputStreamId;
  const streamAttempt = generation.liveOutputAttempt;
  if (streamId === undefined || streamAttempt === undefined) return;
  const stream = await generationText.get(ctx, {
    streamId,
  });
  if (!stream || stream.attempt !== streamAttempt) return;
  if (stream.status === "pending" || stream.status === "streaming") {
    if (status === "done") {
      await generationText.complete(ctx, {
        streamId,
        attempt: streamAttempt,
      });
    } else if (status === "canceled") {
      await generationText.cancel(ctx, {
        streamId,
        attempt: streamAttempt,
      });
    } else {
      await generationText.fail(ctx, {
        streamId,
        attempt: streamAttempt,
        error: {
          code: "generation_failed",
          message: error ?? "Generation failed",
        },
      });
    }
  }
  await retainTerminalLiveOutput(ctx, generation);
}

const liveOutputTerminalStatus = v.union(
  v.literal("done"),
  v.literal("failed"),
  v.literal("canceled"),
);

/**
 * Settlement runs after durable Run/Message state commits, so a transient
 * Stream package failure can never roll back the canonical outcome.
 */
export const settleLiveOutput = internalMutation({
  args: {
    generationId: v.id("generations"),
    status: liveOutputTerminalStatus,
    error: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const generation = await ctx.db.get("generations", args.generationId);
    if (!generation) return null;
    const currentTerminal =
      generation.status === "completed"
        ? "done"
        : generation.status === "canceled"
          ? "canceled"
          : generation.status === "failed" ||
              generation.status === "input_changed"
            ? "failed"
            : null;
    if (currentTerminal !== args.status) return null;
    await terminalizeLiveOutput(ctx, generation, args.status, args.error);
    return null;
  },
});

async function scheduleLiveOutputSettlement(
  ctx: MutationCtx,
  generationId: Id<"generations">,
  status: typeof liveOutputTerminalStatus.type,
  error?: string,
) {
  await ctx.scheduler.runAfter(0, internal.runs.settleLiveOutput, {
    generationId,
    status,
    error,
  });
}

async function terminalizeGeneration(
  ctx: MutationCtx,
  generation: Doc<"generations">,
  status: "failed" | "canceled" | "input_changed",
  error?: string,
) {
  await releaseStagedOutput(ctx, generation._id);
  await ctx.db.patch("generations", generation._id, {
    status,
    error,
    leaseExpiresAt: undefined,
    watchdogEpoch: generation.watchdogEpoch + 1,
    watchdogDeadline: undefined,
  });
  await scheduleLiveOutputSettlement(
    ctx,
    generation._id,
    status === "canceled" ? "canceled" : "failed",
    error,
  );
}

/**
 * Delete one Generation at a time, retaining a run id across calls. This does
 * not assume the first public slice's one-Generation model during cleanup.
 */
export async function deleteRunsPageForThreadId(
  ctx: MutationCtx,
  args: { threadId: Id<"threads">; runId?: Id<"runs"> },
) {
  const specified = args.runId ? await ctx.db.get("runs", args.runId) : null;
  const run =
    specified?.threadId === args.threadId
      ? specified
      : (
          await ctx.db
            .query("runs")
            .withIndex("threadId", (q) => q.eq("threadId", args.threadId))
            .take(1)
        )[0];
  if (!run) return { isDone: true, runId: undefined };
  const generation = (
    await ctx.db
      .query("generations")
      .withIndex("runId_sequence", (q) => q.eq("runId", run._id))
      .take(1)
  )[0];
  if (generation) {
    await releaseStagedOutput(ctx, generation._id);
    // Aggregate deletion does not retain the reconnect grace: no surviving
    // Run may keep a presentation projection after its Thread is gone.
    await deleteLiveOutput(ctx, generation);
    await ctx.db.delete("generationInputs", generation.inputId);
    await ctx.db.delete("generations", generation._id);
    return { isDone: false, runId: run._id };
  }
  await ctx.db.delete("runs", run._id);
  return { isDone: false, runId: undefined };
}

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
    if (!(await activeThread(ctx, run.threadId)))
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
    await armWatchdog(
      ctx,
      generation._id,
      run._id,
      generation.watchdogEpoch,
      LEASE_MS,
    );
    return { kind: "claimed" as const, generationId: generation._id, fence };
  },
});

const prepared = v.object({
  kind: v.literal("prepared"),
  generationId: v.id("generations"),
  sequence: v.number(),
  invocationKey: v.string(),
  runIdempotencyKey: v.string(),
  modelHandle: v.string(),
  modelRevision: v.string(),
  modelConfig: v.any(),
  messages: v.array(modelInputMessage),
  liveOutput: v.object({
    fence: v.number(),
  }),
});
const dispatchResult = v.union(
  prepared,
  v.object({ kind: v.literal("input-changed") }),
  v.object({ kind: v.literal("unavailable"), error: v.string() }),
  v.object({ kind: v.literal("not-runnable") }),
);
/**
 * Cross the provider boundary exactly once.
 *
 * This mutation revalidates the frozen input and transitions the Generation
 * into its ambiguous state in the same transaction that returns model input.
 * An action must invoke the provider only after receiving `prepared`; a crash
 * after that point is therefore durable evidence of an outcome we must not
 * replay.
 */
export const dispatch = internalMutation({
  args: { generationId: v.id("generations"), fence: v.number() },
  returns: dispatchResult,
  handler: async (ctx, args) => {
    const generation = await ctx.db.get("generations", args.generationId);
    if (generation?.status !== "dispatching" || generation.fence !== args.fence)
      return { kind: "not-runnable" as const };
    const run = await ctx.db.get("runs", generation.runId);
    if (!run || run.cancelRequested) return { kind: "not-runnable" as const };
    const failUnavailable = async (error: string) => {
      await terminalizeGeneration(ctx, generation, "failed", error);
      await ctx.db.patch("runs", run._id, { status: "failed", error });
      return { kind: "unavailable" as const, error };
    };
    if (!(await activeThread(ctx, run.threadId)))
      return { kind: "not-runnable" as const };
    const input = await ctx.db.get("generationInputs", generation.inputId);
    const checkpoint = await checkpointForGeneration(ctx, run, input);
    if (checkpoint.kind === "missing-prompt")
      return await failUnavailable("Run prompt message no longer exists");
    if (checkpoint.kind === "unavailable")
      return await failUnavailable(checkpoint.error);
    if (checkpoint.kind === "changed") {
      await terminalizeGeneration(
        ctx,
        generation,
        "input_changed",
        "Stored input no longer matches the Generation checkpoint",
      );
      await ctx.db.patch("runs", run._id, {
        status: "failed",
        error: "Generation input changed",
      });
      return { kind: "input-changed" as const };
    }
    const liveOutputStreamId = generation.liveOutputStreamId;
    if (liveOutputStreamId !== undefined) {
      const liveOutputStream = await generationText.get(ctx, {
        streamId: liveOutputStreamId,
      });
      if (liveOutputStream && liveOutputStream.status !== "deleting") {
        await generationText.touch(ctx, {
          streamId: liveOutputStreamId,
          expiresAt: Date.now() + INITIAL_LIVE_OUTPUT_EXPIRY_MS,
        });
        await ctx.scheduler.runAfter(
          INITIAL_LIVE_OUTPUT_EXPIRY_MS,
          internal.runs.expireLiveOutput,
          { streamId: liveOutputStreamId },
        );
      }
    }
    await ctx.db.patch("generations", generation._id, {
      status: "outcome_unknown",
      leaseExpiresAt: undefined,
    });
    // From this commit onward the provider may have seen the request. The
    // watchdog transitions that ambiguity to visible attention, never retry.
    await armWatchdog(
      ctx,
      generation._id,
      generation.runId,
      generation.watchdogEpoch,
      DEFAULT_RUNTIME_PROVIDER_OUTCOME_WINDOW_MS,
    );
    return {
      kind: "prepared" as const,
      generationId: generation._id,
      sequence: generation.sequence,
      invocationKey: generation.invocationKey,
      runIdempotencyKey: run.idempotencyKey,
      modelHandle: generation.modelHandle,
      modelRevision: generation.modelRevision,
      modelConfig: generation.modelConfig,
      messages: checkpoint.rows.map(semanticMessage),
      liveOutput: {
        fence: generation.fence,
      },
    };
  },
});
export const stageOutput = internalMutation({
  args: {
    generationId: v.id("generations"),
    fence: v.number(),
    output: vSuccessfulAssistantMessageWithMetadataInternal,
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const generation = await ctx.db.get("generations", args.generationId);
    if (!generation || generation.fence !== args.fence) return false;
    const run = await ctx.db.get("runs", generation.runId);
    if (!run || run.cancelRequested) {
      await terminalizeGeneration(ctx, generation, "canceled");
      return false;
    }
    const thread = await activeThread(ctx, run.threadId);
    if (!thread) return false;
    let output: typeof vSuccessfulAssistantMessageWithMetadataInternal.type;
    let outputDigest: string;
    try {
      output = normalizeProviderOutput(args.output);
      outputDigest = await digest(output);
    } catch (error) {
      if (!(error instanceof GenerationOutputFileLimitError)) throw error;
      return await rejectStagedOutput(
        ctx,
        generation,
        run,
        "failed",
        error.message,
      );
    }
    const existing = await ctx.db
      .query("generationOutputs")
      .withIndex("generationId", (q) => q.eq("generationId", generation._id))
      .unique();
    if (existing) return existing.outputDigest === outputDigest;
    if (generation.status !== "outcome_unknown") return false;
    const prompt = await ctx.db.get("messages", run.promptMessageId);
    if (!prompt) {
      const error = "Run prompt message no longer exists";
      await terminalizeGeneration(ctx, generation, "failed", error);
      await ctx.db.patch("runs", run._id, { status: "failed", error });
      return false;
    }
    // Store only output that can become the canonical Message. This invokes
    // the same materializer as `addMessagesHandler`; finalization repeats it
    // against the then-current step order as the authoritative check.
    const maxMessage = await getMaxMessage(ctx, run.threadId, prompt.order);
    try {
      materializeSuccessfulAssistantMessage(output, {
        threadId: run.threadId,
        parentMessageId: run.promptMessageId,
        userId: thread.userId,
        agentName: run.agentName,
        order: prompt.order,
        stepOrder: (maxMessage?.stepOrder ?? prompt.stepOrder) + 1,
      });
      ensureGenerationOutputFits(generation._id, output, outputDigest);
    } catch (error) {
      if (
        !(error instanceof MessageDocumentTooLargeError) &&
        !(error instanceof GenerationOutputDocumentTooLargeError)
      )
        throw error;
      await terminalizeGeneration(ctx, generation, "failed", error.message);
      await ctx.db.patch("runs", run._id, {
        status: "failed",
        error: error.message,
      });
      return false;
    }
    for (const fileId of output.fileIds ?? []) {
      if (!(await ctx.db.get("files", fileId))) {
        const error = `Output file ${fileId} no longer exists`;
        await terminalizeGeneration(ctx, generation, "failed", error);
        await ctx.db.patch("runs", run._id, { status: "failed", error });
        return false;
      }
    }
    await changeRefcount(ctx, [], output.fileIds ?? []);
    await ctx.db.insert("generationOutputs", {
      generationId: generation._id,
      output,
      outputDigest,
    });
    await ctx.db.patch("generations", generation._id, {
      status: "output_ready",
      // A definitive output supersedes the prior ambiguous-outcome diagnostic.
      error: undefined,
    });
    if (!run.cancelRequested) {
      await armWatchdog(
        ctx,
        generation._id,
        generation.runId,
        generation.watchdogEpoch,
        LEASE_MS,
      );
    }
    return true;
  },
});

async function rejectStagedOutput(
  ctx: MutationCtx,
  generation: Doc<"generations">,
  run: Doc<"runs">,
  status: "failed" | "input_changed",
  error: string,
) {
  await terminalizeGeneration(ctx, generation, status, error);
  if (!run.cancelRequested) {
    await ctx.db.patch("runs", run._id, { status: "failed", error });
  }
  return false;
}

export const finalizeOutput = internalMutation({
  args: { generationId: v.id("generations"), fence: v.number() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const generation = await ctx.db.get("generations", args.generationId);
    if (!generation || generation.fence !== args.fence) return false;
    if (generation.status === "completed") return true;
    if (generation.status !== "output_ready") return false;
    const run = await ctx.db.get("runs", generation.runId);
    if (!run) {
      await terminalizeGeneration(
        ctx,
        generation,
        "failed",
        "Generation Run missing",
      );
      return false;
    }
    if (run.cancelRequested) {
      await terminalizeGeneration(ctx, generation, "canceled");
      return false;
    }
    const staged = await ctx.db
      .query("generationOutputs")
      .withIndex("generationId", (q) => q.eq("generationId", generation._id))
      .unique();
    if (!staged) {
      await terminalizeGeneration(
        ctx,
        generation,
        "failed",
        "Generation output record missing",
      );
      await ctx.db.patch("runs", run._id, {
        status: "failed",
        error: "Generation output record missing",
      });
      return false;
    }
    if (!(await activeThread(ctx, run.threadId))) return false;
    const input = await ctx.db.get("generationInputs", generation.inputId);
    const checkpoint = await checkpointForGeneration(ctx, run, input);
    if (checkpoint.kind === "missing-prompt")
      return await rejectStagedOutput(
        ctx,
        generation,
        run,
        "failed",
        "Run prompt message no longer exists",
      );
    if (checkpoint.kind === "changed")
      return await rejectStagedOutput(
        ctx,
        generation,
        run,
        "input_changed",
        "Stored input no longer matches the Generation checkpoint",
      );
    if (checkpoint.kind === "unavailable")
      return await rejectStagedOutput(
        ctx,
        generation,
        run,
        "failed",
        checkpoint.error,
      );
    const output = staged.output;
    let saved;
    try {
      saved = await addMessagesHandler(ctx, {
        threadId: run.threadId,
        promptMessageId: run.promptMessageId,
        agentName: run.agentName,
        messages: [output],
        embeddings: undefined,
        failPendingSteps: false,
      });
    } catch (error) {
      if (!(error instanceof MessageDocumentTooLargeError)) throw error;
      return await rejectStagedOutput(
        ctx,
        generation,
        run,
        "failed",
        error.message,
      );
    }
    const finalMessageId = saved.messages[0]._id as Id<"messages">;
    await changeRefcount(ctx, output.fileIds ?? [], []);
    await ctx.db.delete("generationOutputs", staged._id);
    await ctx.db.patch("generations", generation._id, {
      status: "completed",
      watchdogEpoch: generation.watchdogEpoch + 1,
      watchdogDeadline: undefined,
    });
    await ctx.db.patch("runs", run._id, {
      status: "completed",
      finalMessageId,
      // A late success resolves an earlier requires_attention diagnostic.
      error: undefined,
    });
    await scheduleLiveOutputSettlement(ctx, generation._id, "done");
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
    const run = await ctx.db.get("runs", generation.runId);
    if (!run || !(await activeThread(ctx, run.threadId))) return false;
    await ctx.db.patch("generations", generation._id, {
      status: "failed",
      error: `${args.code}: ${args.message}`,
      watchdogEpoch: generation.watchdogEpoch + 1,
      watchdogDeadline: undefined,
    });
    if (!run.cancelRequested)
      await ctx.db.patch("runs", generation.runId, {
        status: "failed",
        error: args.message,
      });
    await scheduleLiveOutputSettlement(
      ctx,
      generation._id,
      "failed",
      `${args.code}: ${args.message}`,
    );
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
    const run = await ctx.db.get("runs", generation.runId);
    if (!run || !(await activeThread(ctx, run.threadId))) return false;
    await ctx.db.patch("generations", generation._id, {
      error: args.error,
      watchdogEpoch: generation.watchdogEpoch + 1,
      watchdogDeadline: undefined,
    });
    if (!run.cancelRequested)
      await ctx.db.patch("runs", run._id, {
        status: "requires_attention",
        error: args.error,
      });
    return true;
  },
});

type DriverArgs = {
  runId: string;
  generationId: string;
  sequence: number;
  invocationKey: string;
  input: { messages: (typeof modelInputMessage.type)[] };
  config: { revision: string; value: Value };
  runIdempotencyKey: string;
  liveOutput: { fence: number };
};
type DriverResult =
  | {
      kind: "success";
      output: typeof vSuccessfulAssistantMessageWithMetadataInternal.type;
    }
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
  const input = await ctx.runMutation(internal.runs.dispatch, {
    generationId: claim.generationId,
    fence: claim.fence,
  });
  if (input.kind !== "prepared") return;
  try {
    const handle = input.modelHandle as FunctionHandle<
      "action",
      DriverArgs,
      DriverResult
    >;
    const result = await ctx.runAction(handle, {
      runId,
      generationId: input.generationId,
      sequence: input.sequence,
      invocationKey: input.invocationKey,
      input: { messages: input.messages },
      config: {
        revision: input.modelRevision,
        value: input.modelConfig,
      },
      runIdempotencyKey: input.runIdempotencyKey,
      liveOutput: input.liveOutput,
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
  args: {
    runId: v.id("runs"),
    generationId: v.id("generations"),
    watchdogEpoch: v.number(),
  },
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
    if (!(await activeThread(ctx, run.threadId))) return null;
    const generation = await ctx.db.get("generations", run.activeGenerationId);
    if (
      !generation ||
      generation._id !== args.generationId ||
      generation.watchdogEpoch !== args.watchdogEpoch
    )
      return null;
    const now = Date.now();
    if (generation.status === "outcome_unknown") {
      const deadline = generation.watchdogDeadline;
      if (deadline === undefined) return null;
      if (deadline > now) {
        await armWatchdog(
          ctx,
          generation._id,
          run._id,
          generation.watchdogEpoch,
          deadline - now,
        );
        return null;
      }
      // We cannot safely tell whether the provider received the invocation.
      // Do not retry it; record a visible terminal Run state instead. A late,
      // fenced success can still be staged and atomically complete the Run.
      const error =
        "Provider outcome was not recorded before its action deadline";
      await ctx.db.patch("generations", generation._id, {
        error,
        watchdogEpoch: generation.watchdogEpoch + 1,
        watchdogDeadline: undefined,
      });
      await ctx.db.patch("runs", run._id, {
        status: "requires_attention",
        error,
      });
      return null;
    }
    if (
      generation.status === "queued" ||
      generation.status === "output_ready" ||
      (generation.status === "dispatching" &&
        (generation.leaseExpiresAt ?? Infinity) <= now)
    ) {
      await ctx.scheduler.runAfter(0, internal.runs.drive, { runId: run._id });
      await armWatchdog(
        ctx,
        generation._id,
        run._id,
        generation.watchdogEpoch,
        LEASE_MS,
      );
    } else if (
      generation.status === "dispatching" &&
      generation.leaseExpiresAt
    ) {
      await armWatchdog(
        ctx,
        generation._id,
        run._id,
        generation.watchdogEpoch,
        Math.max(0, generation.leaseExpiresAt - now),
      );
    }
    return null;
  },
});
