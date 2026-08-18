import { openai } from "@ai-sdk/openai";
import { appendLiveOutput } from "@convex-dev/agent";
import { toModelMessages } from "@convex-dev/agent/vercel";
import { vMessage, vModelCallSuccess } from "@convex-dev/agent/validators";
import { streamText } from "ai";
import { v } from "convex/values";
import { internalAction } from "./_generated/server.js";
import { components } from "./_generated/api.js";
import { vModelConfig } from "./modelConfig.js";

const vModelInputMessage = v.object({
  id: v.string(),
  order: v.number(),
  stepOrder: v.number(),
  message: v.union(vMessage, v.null()),
  fileIds: v.array(v.string()),
});

export const generate = internalAction({
  args: {
    runId: v.string(),
    generationId: v.string(),
    sequence: v.number(),
    invocationKey: v.string(),
    input: v.object({ messages: v.array(vModelInputMessage) }),
    config: v.object({ revision: v.string(), value: vModelConfig }),
    runIdempotencyKey: v.string(),
    liveOutput: v.object({ fence: v.number() }),
  },
  returns: v.union(
    v.object({
      kind: v.literal("success"),
      output: vModelCallSuccess,
    }),
    v.object({
      kind: v.literal("outcome_unknown"),
      message: v.string(),
    }),
    v.object({
      kind: v.literal("known_failure"),
      failure: v.object({
        code: v.string(),
        message: v.string(),
        retry: v.literal("never"),
      }),
    }),
  ),
  handler: async (ctx, args) => {
    let model: ReturnType<typeof openai>;
    let messages: ReturnType<typeof toModelMessages>;
    try {
      if (!args.config.value.model.trim()) {
        throw new Error("model must not be empty");
      }
      if (!process.env.OPENAI_API_KEY) {
        throw new Error("OPENAI_API_KEY is not configured");
      }
      model = openai(args.config.value.model);
      messages = toModelMessages(args.input.messages);
    } catch (error) {
      return {
        kind: "known_failure" as const,
        failure: {
          code: "invalid_model_input",
          message: error instanceof Error ? error.message : String(error),
          retry: "never" as const,
        },
      };
    }

    try {
      const result = streamText({ model, messages });
      let text = "";
      for await (const delta of result.textStream) {
        text += delta;
        await appendLiveOutput(ctx, components.agent, {
          generationId: args.generationId,
          fence: args.liveOutput.fence,
          text: delta,
        });
      }
      return {
        kind: "success" as const,
        output: {
          message: { role: "assistant" as const, content: text },
          text,
        },
      };
    } catch (error) {
      return {
        kind: "outcome_unknown" as const,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  },
});
