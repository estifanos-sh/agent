import { parse } from "convex-helpers/validators";
import {
  streamReadResultValidator,
  type StreamQueryArgs,
  type StreamReadResult,
} from "@convex-dev/stream";
import {
  createFunctionHandle,
  type FunctionReference,
  type PaginationOptions,
} from "convex/server";
import { v, type Infer, type Validator, type Value } from "convex/values";
import type {
  ActionCtx,
  AgentComponent,
  MutationCtx,
  QueryCtx,
} from "./client/types.js";
import {
  createThread,
  getThreadMetadata,
  updateThreadMetadata,
} from "./client/threads.js";
import { listMessages, saveMessages } from "./client/messages.js";
import type { Message } from "./validators.js";
import type { ModelCallSuccess } from "./validators/v2.js";

type RequiredValueValidator = Validator<Value, "required", string>;

/**
 * The complete argument passed to an Agent model action for one Generation.
 * `invocationKey` identifies this provider call; `runIdempotencyKey` identifies
 * the user's durable Run request. They intentionally are not interchangeable.
 */
export type ModelCallArgs<Config extends Value = Value> = {
  runId: string;
  generationId: string;
  sequence: number;
  invocationKey: string;
  input: { messages: ModelInputMessage[] };
  config: { revision: string; value: Config };
  runIdempotencyKey: string;
  /**
   * A transient, fenced projection for provider text deltas. Pass this fence
   * to `appendLiveOutput`; the canonical assistant Message still comes from
   * this action's result.
   */
  liveOutput: { fence: number };
};

/** A canonical stored message selected for a Generation's model input. */
export type ModelInputMessage = {
  id: string;
  order: number;
  stepOrder: number;
  message: Message | null;
  fileIds: string[];
};

/** The only durable outcomes a model action may report to the runtime. */
export type ModelCallResult =
  | {
      kind: "success";
      output: ModelCallSuccess;
    }
  | {
      kind: "known_failure";
      failure: { code: string; message: string; retry: "never" };
    }
  | { kind: "outcome_unknown"; message: string };

/** The canonical Stream V6 envelope returned by a live-output app query. */
export type LiveOutputReadResult = StreamReadResult<"generationText", string>;

/** Return validator for an app-owned query consumed by Stream V6 clients. */
export const liveOutputReadResultValidator = streamReadResultValidator(
  v.string(),
);

/** Append best-effort provider text from an app-owned model action. */
export async function appendLiveOutput(
  ctx: MutationCtx | ActionCtx,
  component: AgentComponent,
  args: { generationId: string; fence: number; text: string },
) {
  try {
    return await ctx.runMutation(component.runs.appendLiveOutput, args);
  } catch {
    // Live output is a disposable UI projection. Losing it must never turn a
    // definitive provider result into an indeterminate durable Run.
    return false;
  }
}

export class Agent<ConfigValidator extends RequiredValueValidator> {
  readonly threads;
  readonly messages;
  readonly runs;

  constructor(
    componentApi: AgentComponent,
    private readonly options: {
      name: string;
      model: FunctionReference<
        "action",
        "public" | "internal",
        ModelCallArgs<Infer<ConfigValidator>>,
        ModelCallResult
      >;
      modelConfig: {
        revision: string;
        validator: ConfigValidator;
        value: Infer<ConfigValidator>;
      };
      /** Successful messages through the new prompt to freeze as model input. */
      recentMessages?: number;
    },
  ) {
    const recentMessages = options.recentMessages ?? 100;
    if (
      !Number.isSafeInteger(recentMessages) ||
      recentMessages < 1 ||
      recentMessages > 256
    ) {
      throw new Error("recentMessages must be an integer from 1 through 256");
    }

    const component = componentApi;
    const runs = component.runs;
    this.threads = {
      create: (
        ctx: MutationCtx | ActionCtx,
        args?: { userId?: string | null; title?: string; summary?: string },
      ) => createThread(ctx, component, args),
      get: (
        ctx: QueryCtx | MutationCtx | ActionCtx,
        args: { threadId: string },
      ) => getThreadMetadata(ctx, component, args),
      list: (
        ctx: QueryCtx | MutationCtx | ActionCtx,
        args: { userId?: string; paginationOpts?: PaginationOptions },
      ) => ctx.runQuery(component.threads.listThreadsByUserId, args),
      update: (
        ctx: MutationCtx | ActionCtx,
        args: Parameters<typeof updateThreadMetadata>[2],
      ) => updateThreadMetadata(ctx, component, args),
    };
    this.messages = {
      add: async (
        ctx: MutationCtx | ActionCtx,
        args: { threadId: string; message: Message },
      ) =>
        (
          await saveMessages(ctx, component, {
            ...args,
            messages: [args.message],
          })
        ).messages[0],
      list: (
        ctx: QueryCtx | MutationCtx | ActionCtx,
        args: { threadId: string; paginationOpts: PaginationOptions },
      ) => listMessages(ctx, component, args),
    };
    this.runs = {
      start: async (
        ctx: MutationCtx | ActionCtx,
        args: {
          threadId: string;
          idempotencyKey: string;
          message: Extract<Message, { role: "user" }>;
        },
      ) => {
        const config = parse(
          options.modelConfig.validator,
          options.modelConfig.value,
        );
        const modelHandle = await createFunctionHandle(options.model);
        return ctx.runMutation(runs.start, {
          ...args,
          agentName: options.name,
          modelHandle,
          modelRevision: options.modelConfig.revision,
          modelConfig: config,
          selectionLimit: recentMessages,
        });
      },
      get: (ctx: QueryCtx | MutationCtx | ActionCtx, args: { runId: string }) =>
        ctx.runQuery(runs.get, args),
      getGeneration: (
        ctx: QueryCtx | MutationCtx | ActionCtx,
        args: { generationId: string },
      ) => ctx.runQuery(runs.getGeneration, args),
      readLiveOutput: async (
        ctx: QueryCtx | MutationCtx | ActionCtx,
        args: {
          runId: string;
          streamArgs: StreamQueryArgs;
        },
      ): Promise<LiveOutputReadResult> => {
        const run = await ctx.runQuery(runs.get, { runId: args.runId });
        if (!run) throw new Error("Run not found");
        if (!run.activeGenerationId)
          throw new Error("Run has no active Generation");
        // Component IDs cross the installation boundary as strings. The
        // component's V6 validator has already established this stream ID's
        // table identity, so restore that type for useStream compatibility.
        return ctx.runQuery(runs.readLiveOutput, {
          ...args,
          generationId: run.activeGenerationId,
        }) as Promise<LiveOutputReadResult>;
      },
      list: (
        ctx: QueryCtx | MutationCtx | ActionCtx,
        args: { threadId: string; paginationOpts: PaginationOptions },
      ) => ctx.runQuery(runs.list, args),
      cancel: (ctx: MutationCtx | ActionCtx, args: { runId: string }) =>
        ctx.runMutation(runs.cancel, args),
    };
  }
}

export type { Message, MessageDoc, ThreadDoc } from "./validators.js";
export type { ModelCallSuccess } from "./validators/v2.js";
export { streamQueryArgsValidator } from "@convex-dev/stream";
export type { StreamQueryArgs } from "@convex-dev/stream";
