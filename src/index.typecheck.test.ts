import type { ComponentApi } from "./component/_generated/component.js";
import type { FunctionReference, RegisteredAction } from "convex/server";
import { v } from "convex/values";
import { expectTypeOf, test } from "vitest";
import type { testModel } from "./component/runs.test.js";
import { Agent } from "./index.js";

// This is inferred from an independently defined Convex action whose result is
// the narrower successful-outcome variant. It must remain assignable to the
// Agent's full model-result contract.
type ActionReference<Export> = Export extends RegisteredAction<
  infer Visibility,
  infer Args,
  infer Result
>
  ? FunctionReference<"action", Visibility, Args, Awaited<Result>>
  : never;

type InferredModel = ActionReference<typeof testModel>;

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
