import type { ComponentApi } from "./component/_generated/component.js";
import {
  queryGeneric,
  type FunctionReference,
  type RegisteredAction,
  type RegisteredQuery,
} from "convex/server";
import { v } from "convex/values";
import { expectTypeOf, test } from "vitest";
import type { testModel } from "./component/runs.test.js";
import {
  Agent,
  liveOutputReadResultValidator,
  streamQueryArgsValidator,
} from "./index.js";
import { useRunLiveOutput } from "./react/useRunLiveOutput.js";

// This is inferred from an independently defined Convex action whose result is
// the narrower successful-outcome variant. It must remain assignable to the
// Agent's full model-result contract.
type ActionReference<Export> =
  Export extends RegisteredAction<infer Visibility, infer Args, infer Result>
    ? FunctionReference<"action", Visibility, Args, Awaited<Result>>
    : never;

type InferredModel = ActionReference<typeof testModel>;

type QueryReference<Export> =
  Export extends RegisteredQuery<infer Visibility, infer Args, infer Result>
    ? FunctionReference<"query", Visibility, Args, Awaited<Result>>
    : never;

export function typecheckDocumentedAgent(
  component: ComponentApi,
  model: InferredModel,
) {
  return new Agent(component, {
    name: "support",
    model,
    modelConfig: {
      revision: "support/v1",
      validator: v.object({ model: v.string() }),
      value: { model: "gpt-5" },
    },
    recentMessages: 100,
  });
}

test("documented Agent accepts an independently inferred model action", () => {
  expectTypeOf(typecheckDocumentedAgent).toBeFunction();
});

export function typecheckLiveOutputQuery(
  component: ComponentApi,
  model: InferredModel,
) {
  const agent = typecheckDocumentedAgent(component, model);
  return queryGeneric({
    args: {
      runId: v.string(),
      streamArgs: streamQueryArgsValidator,
    },
    returns: liveOutputReadResultValidator,
    handler: async (ctx, args) => {
      const identity = await ctx.auth.getUserIdentity();
      if (!identity) throw new Error("Unauthenticated");
      const run = await agent.runs.get(ctx, { runId: args.runId });
      if (!run) throw new Error("Run not found");
      const thread = await agent.threads.get(ctx, { threadId: run.threadId });
      if (thread?.userId !== identity.subject) throw new Error("Run not found");
      return agent.runs.readLiveOutput(ctx, args);
    },
  });
}

type LiveOutputQuery = QueryReference<
  ReturnType<typeof typecheckLiveOutputQuery>
>;

function useTypecheckLiveOutput(query: LiveOutputQuery) {
  return useRunLiveOutput(query, { runId: "run" }, { runStatus: "running" });
}

test("an authorized app query composes with the Run live-output hook", () => {
  expectTypeOf(useTypecheckLiveOutput)
    .returns
    .toHaveProperty("text")
    .toEqualTypeOf<string>();
});
