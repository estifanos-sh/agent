import type { GenericId, Infer } from "convex/values";
import { describe, expect, expectTypeOf, test } from "vitest";
import { vMessageDoc } from "./validators.js";
import type { Doc } from "./component/_generated/dataModel.js";
import * as publicValidators from "./validators/v2.js";

type MessageBasedOnSchema = IdsToStrings<
  Omit<Doc<"messages">, "files" | "stepId" | "parentMessageId">
>;
expectTypeOf<Infer<typeof vMessageDoc>>().toEqualTypeOf<MessageBasedOnSchema>();
expectTypeOf<MessageBasedOnSchema>().toEqualTypeOf<Infer<typeof vMessageDoc>>();

test("noop", () => {});

describe("public v2 validators", () => {
  test("exports durable message compatibility without V1 stream transport", () => {
    expect(publicValidators.vMessage).toBeDefined();
    expect(publicValidators.vMessageStatus).toBeDefined();
    expect(publicValidators.vThreadStatus).toBeDefined();
    expect(publicValidators.vRole).toBeDefined();
    expect(publicValidators.vSource).toBeDefined();
    expect(publicValidators.vUsage).toBeDefined();
    expect(publicValidators.vFinishReason).toBeDefined();
    expect(publicValidators.vLanguageModelCallWarning).toBeDefined();
    expect(publicValidators.vReasoningDetails).toBeDefined();
    expect(publicValidators.vMessageWithMetadata).toBeDefined();
    expect(publicValidators.vMessageEmbeddings).toBeDefined();
    expect(publicValidators.vMessageEmbeddingsWithDimension).toBeDefined();
    expect(publicValidators.vEmbeddingsWithMetadata).toBeDefined();
    expect(publicValidators.vModelCallSuccess).toBeDefined();
    expect(publicValidators.vPaginationResult).toBeDefined();
    expect(publicValidators.vToolResultPart).toBeDefined();
    expect(publicValidators.vContent).toBeDefined();
    expect(publicValidators).not.toHaveProperty("vStreamArgs");
    expect(publicValidators).not.toHaveProperty("vStreamMessage");
    expect(publicValidators).not.toHaveProperty("vStreamDelta");
    expect(publicValidators).not.toHaveProperty("vTextArgs");
    expect(publicValidators).not.toHaveProperty("vSafeObjectArgs");
    expect(publicValidators).not.toHaveProperty("vContextOptions");
    expect(publicValidators).not.toHaveProperty("vCallSettings");
  });
});

type IdsToStrings<T> =
  T extends GenericId<string>
    ? string
    : T extends (infer U)[]
      ? IdsToStrings<U>[]
      : T extends ArrayBuffer
        ? ArrayBuffer
        : T extends object
          ? { [K in keyof T]: IdsToStrings<T[K]> }
          : T;
