import { beforeEach, describe, expect, test, vi } from "vitest";
import { createThread } from "../../client/threads.js";
import type { MutationCtx } from "../../client/types.js";
import type { GenericSchema, SchemaDefinition } from "convex/server";
import { streamText } from "ai";
import { components, initConvexTest } from "./setup.test.js";
import { mockModel } from "./mockModel.js";
import {
  compressUIMessageChunks,
  DeltaStreamer,
} from "./streaming.js";
import { getParts } from "../deltas.js";
import type { TestConvex } from "convex-test";

const defaultTestOptions = {
  throttleMs: 0,
  abortSignal: undefined,
  compress: null,
  onAsyncAbort: async () => {
    throw new Error("unexpected");
  },
};

const testMetadata = {
  order: 0,
  stepOrder: 0,
  agentName: "test agent",
  model: "test model",
  provider: "test provider",
  providerOptions: {},
  format: "UIMessageChunk" as const,
};

describe("DeltaStreamer", () => {
  let t: TestConvex<SchemaDefinition<GenericSchema, boolean>>;
  let threadId: string;
  beforeEach(async () => {
    t = initConvexTest();
    await t.run(async (ctx) => {
      threadId = await createThread(ctx, components.agent, {});
    });
  });
  test("should save chunks via DeltaStreamer", async () => {
    await t.run(async (ctx) => {
      const streamer = new DeltaStreamer(
        components.agent,
        ctx,
        { ...defaultTestOptions },
        { ...testMetadata, threadId },
      );
      const result = streamText({
        model: mockModel(),
        prompt: "Test prompt",
      });
      await streamer.consumeStream(result.toUIMessageStream());
      const streamId = streamer.streamId!;
      expect(streamId).toBeDefined();
      const deltas = await ctx.runQuery(components.agent.streams.listDeltas, {
        threadId,
        cursors: [{ cursor: 0, streamId }],
      });
      const { parts } = getParts(deltas);
      const stream = result.toUIMessageStream();
      for await (const part of stream) {
        const expected = parts.shift();
        expect(part).toEqual(expected);
      }
    });
  });
  test("should save all parts when throttleMs is 0", async () => {
    await t.run(async (ctx) => {
      const streamer = new DeltaStreamer(
        components.agent,
        ctx,
        { ...defaultTestOptions, throttleMs: 0 },
        { ...testMetadata, threadId },
      );
      const result = streamText({
        model: mockModel({
          content: [
            // The mockModel splits these into deltas based on spaces
            { type: "text", text: "A B C" },
            { type: "reasoning", text: "D E F" },
          ],
        }),
        prompt: "Test prompt",
      });
      await streamer.consumeStream(result.toUIMessageStream());
      const streamId = streamer.streamId!;
      expect(streamId).toBeDefined();
      const deltas = await ctx.runQuery(components.agent.streams.listDeltas, {
        threadId,
        cursors: [{ cursor: 0, streamId }],
      });
      const { parts } = getParts(deltas);
      const expected = [
        { type: "start" },
        { type: "start-step" },
        { type: "text-start" },
        { type: "text-delta", delta: "A" },
        { type: "text-delta", delta: " B" },
        { type: "text-delta", delta: " C" },
        { type: "text-end" },
        { type: "reasoning-start" },
        { type: "reasoning-delta", delta: "D" },
        { type: "reasoning-delta", delta: " E" },
        { type: "reasoning-delta", delta: " F" },
        { type: "reasoning-end" },
        { type: "finish-step" },
        { type: "finish" },
      ];
      for (const expectedPart of expected) {
        const part = parts.shift();
        expect(part).toBeDefined();
        expect(part).toMatchObject(expectedPart);
      }
    });
  });

  test("should save compressed parts via DeltaStreamer", async () => {
    await t.run(async (ctx) => {
      const streamer = new DeltaStreamer(
        components.agent,
        ctx,
        {
          throttleMs: 1000,
          abortSignal: undefined,
          compress: compressUIMessageChunks,
          onAsyncAbort: async () => {
            throw new Error("async abort");
          },
        },
        {
          ...testMetadata,
          threadId,
        },
      );
      const result = streamText({
        model: mockModel({
          content: [
            // The mockModel splits these into deltas based on spaces
            { type: "text", text: "A B C" },
            { type: "text", text: "D E F" },
            { type: "reasoning", text: "J K L" },
            { type: "text", text: "M N O" },
          ],
        }),
        prompt: "Test prompt",
        // experimental_transform: smoothStream({ chunking: "line" }),
        onError: (error) => {
          console.error(error);
        },
      });
      await streamer.consumeStream(result.toUIMessageStream());
      const streamId = streamer.streamId!;
      expect(streamId).toBeDefined();
      const deltas = await ctx.runQuery(components.agent.streams.listDeltas, {
        threadId,
        cursors: [{ cursor: 0, streamId }],
      });
      const { parts } = getParts(deltas);
      const expected = [
        { type: "start" },
        { type: "start-step" },
        { type: "text-start" },
        // These are collapsed into a single delta
        { type: "text-delta", delta: "A B C" },
        { type: "text-end" },
        { type: "text-start" },
        { type: "text-delta", delta: "D E F" },
        { type: "text-end" },
        { type: "reasoning-start" },
        { type: "reasoning-delta", delta: "J K L" },
        { type: "reasoning-end" },
        { type: "text-start" },
        { type: "text-delta", delta: "M N O" },
        { type: "text-end" },
        { type: "finish-step" },
        { type: "finish" },
      ];
      for (const expectedPart of expected) {
        const part = parts.shift();
        expect(part).toBeDefined();
        expect(part).toMatchObject(expectedPart);
      }
    });
  });
  test("orders chunks that arrive during async materialization", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    await t.run(async (ctx) => {
      const batches: string[][] = [];
      const streamer = new DeltaStreamer<string>(
        components.agent,
        ctx,
        {
          ...defaultTestOptions,
          materialize: async (parts) => {
            batches.push([...parts]);
            if (batches.length === 1) await firstGate;
            return { parts, fileRefs: [] };
          },
        },
        { ...testMetadata, threadId },
      );

      await streamer.addParts(["A"]);
      await streamer.addParts(["B"]);
      const finishing = streamer.finish();
      releaseFirst();
      await finishing;

      const deltas = await ctx.runQuery(components.agent.streams.listDeltas, {
        threadId,
        cursors: [{ streamId: streamer.streamId!, cursor: 0 }],
      });
      expect(batches).toEqual([["A"], ["B"]]);
      expect(deltas).toMatchObject([
        { start: 0, end: 1, parts: ["A"] },
        { start: 1, end: 2, parts: ["B"] },
      ]);
    });
  });
  test("aborts the component stream when materialization fails", async () => {
    await t.run(async (ctx) => {
      let abortReason: string | undefined;
      const streamer = new DeltaStreamer<string>(
        components.agent,
        ctx,
        {
          ...defaultTestOptions,
          onAsyncAbort: async (reason) => {
            abortReason = reason;
          },
          materialize: async () => {
            throw new Error("materialization failed");
          },
        },
        { ...testMetadata, threadId },
      );

      await streamer.addParts(["A"]);
      await streamer.finish();

      expect(abortReason).toBe("materialization failed");
      expect(
        await ctx.runQuery(components.agent.streams.list, {
          threadId,
          statuses: ["aborted"],
        }),
      ).toMatchObject([{ status: "aborted" }]);
    });
  });
  test("honors a signal that was aborted before construction", async () => {
    const abortController = new AbortController();
    abortController.abort();

    await t.run(async (ctx) => {
      const streamer = new DeltaStreamer<string>(
        components.agent,
        ctx,
        { ...defaultTestOptions, abortSignal: abortController.signal },
        { ...testMetadata, threadId },
      );

      expect(streamer.abortController.signal.aborted).toBe(true);
      await streamer.addParts(["ignored"]);
      expect(streamer.streamId).toBeUndefined();
    });
  });
  test("shares signal and fail cleanup while stream creation is in flight", async () => {
    let resolveCreate!: (streamId: string) => void;
    const creatingStream = new Promise<string>((resolve) => {
      resolveCreate = resolve;
    });
    let resolveAbort!: () => void;
    const abortingStream = new Promise<void>((resolve) => {
      resolveAbort = resolve;
    });
    const runMutation = vi
      .fn()
      .mockImplementationOnce(() => creatingStream)
      .mockImplementationOnce(() => abortingStream);
    const abortController = new AbortController();
    const streamer = new DeltaStreamer<string>(
      components.agent,
      { runMutation } as unknown as MutationCtx,
      { ...defaultTestOptions, abortSignal: abortController.signal },
      { ...testMetadata, threadId },
    );

    const streamId = streamer.getStreamId();
    abortController.abort();
    const failing = streamer.fail("creation failed");
    let failSettled = false;
    void failing.then(() => {
      failSettled = true;
    });
    resolveCreate("stream-1");
    await expect(streamId).resolves.toBe("stream-1");
    await vi.waitFor(() => expect(runMutation).toHaveBeenCalledTimes(2));

    expect(failSettled).toBe(false);
    resolveAbort();
    await failing;

    expect(runMutation).toHaveBeenNthCalledWith(
      2,
      components.agent.streams.abort,
      { streamId: "stream-1", reason: "abortSignal" },
    );
  });
  // TODO: test fetching partial stream data - syncStreams w/ cursors
});
