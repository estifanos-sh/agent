import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  vThreadStatus,
  vMessage,
  vMessageStatus,
  vUsage,
  vSource,
  vLanguageModelCallWarning,
  vFinishReason,
  vProviderOptions,
  vProviderMetadata,
  vReasoningDetails,
  vSuccessfulAssistantMessageWithMetadataInternal,
} from "../validators.js";
import { typedV } from "convex-helpers/validators";
import vectorTables, { vVectorId } from "./vector/tables.js";
import { generationText } from "./liveOutput.js";

export const schema = defineSchema({
  threads: defineTable({
    userId: v.optional(v.string()), // Unset for anonymous
    title: v.optional(v.string()),
    summary: v.optional(v.string()),
    status: vThreadStatus,
    // Private deletion tombstone. A deletion marks this before it begins
    // paginating dependent tables so a new Run cannot outlive its thread.
    // It is deliberately optional: all deployed pre-v2 threads remain valid.
    deleting: v.optional(v.boolean()),
    // DEPRECATED
    defaultSystemPrompt: v.optional(v.string()),
    parentThreadIds: v.optional(v.array(v.id("threads"))),
    order: /*DEPRECATED*/ v.optional(v.number()),
  })
    .index("userId", ["userId"])
    .searchIndex("title", { searchField: "title", filterFields: ["userId"] }),
  messages: defineTable({
    userId: v.optional(v.string()), // useful for searching across threads
    threadId: v.id("threads"),
    order: v.number(),
    stepOrder: v.number(),
    embeddingId: v.optional(vVectorId),
    fileIds: v.optional(v.array(v.id("files"))),
    error: v.optional(v.string()),
    status: vMessageStatus,

    // Context on how it was generated
    agentName: v.optional(v.string()),
    model: v.optional(v.string()),
    provider: v.optional(v.string()),
    providerOptions: v.optional(vProviderOptions), // Sent to model

    // The result
    message: v.optional(vMessage),
    // Convenience fields extracted from the message
    tool: v.boolean(), // either tool call (assistant) or tool result (tool)
    text: v.optional(v.string()),

    // Result metadata
    usage: v.optional(vUsage),
    providerMetadata: v.optional(vProviderMetadata), // Received from model
    sources: v.optional(v.array(vSource)),
    warnings: v.optional(v.array(vLanguageModelCallWarning)),
    finishReason: v.optional(vFinishReason),
    // Likely deprecated soon
    reasoning: v.optional(v.string()),
    reasoningDetails: v.optional(vReasoningDetails),
    // DEPRECATED
    id: v.optional(v.string()), // external id, e.g. from Vercel AI SDK
    parentMessageId: v.optional(v.id("messages")),
    stepId: v.optional(v.string()),
    files: v.optional(v.array(v.any())),
  })
    // Allows finding successful visible messages in order
    // Also surface pending messages separately to e.g. stream
    .index("threadId_status_tool_order_stepOrder", [
      "threadId",
      "status",
      // TODO: we might not need this to be in the index..
      "tool",
      "order",
      "stepOrder",
    ])
    // Allows text search on message content
    .searchIndex("text_search", {
      searchField: "text",
      filterFields: ["userId", "threadId"],
    })
    // Allows finding messages by vector embedding id
    .index("embeddingId_threadId", ["embeddingId", "threadId"]),

  runs: defineTable({
    threadId: v.id("threads"),
    idempotencyKey: v.string(),
    status: v.union(
      v.literal("queued"),
      v.literal("running"),
      v.literal("completed"),
      v.literal("failed"),
      v.literal("canceled"),
      v.literal("requires_attention"),
    ),
    promptMessageId: v.id("messages"),
    activeGenerationId: v.optional(v.id("generations")),
    finalMessageId: v.optional(v.id("messages")),
    cancelRequested: v.boolean(),
    agentName: v.string(),
    error: v.optional(v.string()),
  })
    .index("threadId_idempotencyKey", ["threadId", "idempotencyKey"])
    .index("threadId_status", ["threadId", "status"])
    .index("threadId", ["threadId"]),

  generations: defineTable({
    runId: v.id("runs"),
    inputId: v.id("generationInputs"),
    sequence: v.number(),
    status: v.union(
      v.literal("queued"),
      v.literal("dispatching"),
      v.literal("outcome_unknown"),
      v.literal("output_ready"),
      v.literal("completed"),
      v.literal("failed"),
      v.literal("input_changed"),
      v.literal("canceled"),
    ),
    modelHandle: v.string(),
    modelRevision: v.string(),
    modelConfig: v.any(),
    fence: v.number(),
    attempt: v.number(),
    // Private projection identity. Clients reach it only through the
    // Run-scoped read wrapper, never by an arbitrary stream id.
    // Optional during rollout so first-slice records remain readable. New
    // Generations always set both atomically.
    liveOutputStreamId: v.optional(v.id("generationText")),
    liveOutputAttempt: v.optional(v.number()),
    // A Generation is the provider invocation identity. The Run key identifies
    // user intent; this key identifies one provider call within that intent.
    invocationKey: v.string(),
    leaseExpiresAt: v.optional(v.number()),
    // Scheduled watchdogs cannot be reliably deduplicated after a crash. An
    // epoch makes all older callbacks harmless while retaining one current
    // logical deadline.
    watchdogEpoch: v.number(),
    watchdogDeadline: v.optional(v.number()),
    error: v.optional(v.string()),
  }).index("runId_sequence", ["runId", "sequence"]),

  // Output is deliberately separate from modelConfig. It owns its referenced
  // files until canonical Message insertion transfers that ownership.
  generationOutputs: defineTable({
    generationId: v.id("generations"),
    output: vSuccessfulAssistantMessageWithMetadataInternal,
    outputDigest: v.string(),
  }).index("generationId", ["generationId"]),

  generationInputs: defineTable({
    threadId: v.id("threads"),
    throughMessageId: v.id("messages"),
    throughOrder: v.number(),
    throughStepOrder: v.number(),
    messageCount: v.number(),
    messageBytes: v.number(),
    messageDigest: v.string(),
    selectionVersion: v.literal("thread-through/v2"),
    selectionLimit: v.number(),
  }),

  // V2 live text is an app-owned `@convex-dev/stream` v6 projection. Keep the
  // old tables below untouched for V1 streaming compatibility.
  ...generationText.tables(),

  // Status: if it's done, it's deleted, then deltas are vacuumed
  streamingMessages: defineTable({
    // extra metadata?
    userId: v.optional(v.string()),
    agentName: v.optional(v.string()),
    model: v.optional(v.string()),
    provider: v.optional(v.string()),
    providerOptions: v.optional(vProviderOptions), // Sent to model
    // The data format for the deltas. By default, we use UIMessageChunks.
    // This format dictates how the messages are materialized for capturing
    // partial messages during failure, as well as on the client side.
    format: v.optional(
      v.union(v.literal("UIMessageChunk"), v.literal("TextStreamPart")),
    ),

    threadId: v.id("threads"),
    order: v.number(),
    /** Internal ownership sidecar for files materialized in stream deltas. */
    fileRefs: v.optional(
      v.array(
        v.object({
          url: v.string(),
          fileId: v.id("files"),
        }),
      ),
    ),
    /**
     * The step order of the first message in the stream.
     * If the stream ends up with both a tool call and a tool result,
     * the stepOrder of the result will be +1 of the tool call.
     */
    stepOrder: v.number(),
    state: v.union(
      v.object({
        kind: v.literal("streaming"),
        lastHeartbeat: v.number(),
        timeoutFnId: v.optional(v.id("_scheduled_functions")),
      }),
      v.object({
        kind: v.literal("finished"),
        endedAt: v.number(),
        cleanupFnId: v.optional(v.id("_scheduled_functions")),
      }),
      v.object({
        kind: v.literal("aborted"),
        reason: v.string(),
        cleanupFnId: v.optional(v.id("_scheduled_functions")),
      }),
    ),
  })
    // There should only be one per "order" index
    // If another exists, it's deleted and replaced
    .index("threadId_state_order_stepOrder", [
      "threadId",
      "state.kind",
      "order",
      "stepOrder",
    ]),

  streamDeltas: defineTable({
    streamId: v.id("streamingMessages"),
    // the indexes work like: 0 <first> 1 <second> 2 <third> 3 ...
    start: v.number(), // inclusive
    end: v.number(), // exclusive
    parts: v.array(v.any()),
  }).index("streamId_start_end", ["streamId", "start", "end"]),

  memories: defineTable({
    threadId: v.optional(v.id("threads")),
    userId: v.optional(v.string()),
    memory: v.string(),
    embeddingId: v.optional(vVectorId),
  })
    .index("threadId", ["threadId"])
    .index("userId", ["userId"])
    .index("embeddingId", ["embeddingId"]),

  files: defineTable({
    storageId: v.string(),
    mediaType: v.optional(v.string()),
    /** @deprecated Use `mediaType` instead. */
    mimeType: v.optional(v.string()),
    filename: v.optional(v.string()),
    hash: v.string(),
    refcount: v.number(),
    lastTouchedAt: v.number(),
  })
    .index("hash", ["hash"])
    .index("refcount", ["refcount"])
    .index("refcount_lastTouchedAt", ["refcount", "lastTouchedAt"]),
  ...vectorTables,
  // To authenticate playground usage
  // Delete a key to invalidate it
  // Provide a name to easily identify it / invalidate by name
  apiKeys: defineTable({ name: v.optional(v.string()) }).index("name", [
    "name",
  ]),
});

export const vv = typedV(schema);
export { vv as v };

export default schema;
