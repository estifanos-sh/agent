# Convex Agent 2.0 alpha

Agent is a Convex-owned runtime for durable, thread-bound model calls. The 2.0
alpha exposes `threads`, `messages`, and `runs` through one `Agent` class.

`runs.start` atomically saves a user message, snapshots the selected model
configuration, and creates a durable Run. The component schedules its Generation
through a registered Convex action.

Before dispatch, a recovered Generation verifies the bounded input checkpoint
against stored messages. If it changed, the Run fails with `input_changed`.
After dispatch begins, a provider call may have happened; a recovery records
`outcome_unknown` and never repeats that call automatically.

## Install

```sh
pnpm add @convex-dev/agent@2.0.0-alpha.0 ai @ai-sdk/openai
```

Install the component in your application:

```ts
// convex/convex.config.ts
import { defineApp } from "convex/server";
import agent from "@convex-dev/agent/convex.config";

const app = defineApp();
app.use(agent);

export default app;
```

Run `pnpm exec convex dev --once` to deploy the component and regenerate your
application's Convex bindings.

### Component test helper

`@convex-dev/agent/test` remains available for component integration tests. If
you import it, install its optional peer dependency in the consuming project:

```sh
pnpm add -D convex-test
```

## Define a durable Run

The registered action is the provider boundary. It returns `known_failure` only
for errors proven to occur before a provider call. Any error after attempting a
provider call is `outcome_unknown`.

```ts
// convex/modelConfig.ts
import { v } from "convex/values";

export const vModelConfig = v.object({ model: v.string() });
```

```ts
// convex/model.ts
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
      const result = streamText({
        model,
        messages,
      });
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
```

```ts
// convex/agent.ts
import { Agent } from "@convex-dev/agent";
import { v } from "convex/values";
import { components, internal } from "./_generated/api.js";
import { mutation } from "./_generated/server.js";
import { vModelConfig } from "./modelConfig.js";

const supportAgent: Agent<typeof vModelConfig> = new Agent(components.agent, {
  name: "support",
  model: internal.model.generate,
  modelConfig: {
    revision: "support/v1",
    validator: vModelConfig,
    value: { model: "gpt-5-mini" },
  },
});

export const send = mutation({
  args: { threadId: v.string(), text: v.string(), requestId: v.string() },
  handler: (ctx, args) =>
    supportAgent.runs.start(ctx, {
      threadId: args.threadId,
      idempotencyKey: args.requestId,
      message: { role: "user", content: args.text },
    }),
});
```

See [the migration guide](./MIGRATION.md) for the API break and
[`example/v2`](./example/v2) for a minimal Run and React example. The existing
[`example/`](./example) application is retained as a frozen V1 artifact while
its UI and integration surface are migrated in later slices.

V2 live text uses `@convex-dev/stream` as a disposable Generation projection;
the canonical assistant Message remains the durable result. The component still
ships and tests its V1 stream endpoints for compatibility with persisted data,
but they are not root Agent APIs and are not used by the V2 Run runtime.
Applications expose an authorized Run-keyed query using
`streamQueryArgsValidator` and `liveOutputReadResultValidator`, then consume it
with `useRunLiveOutput` from `@convex-dev/agent/react`. See
[`docs/v2-live-output.md`](./docs/v2-live-output.md) for the complete pattern.
