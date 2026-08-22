import {
  createStreamBuffer,
  encodeStreamReadCursor,
  type StreamReadResult,
} from "@convex-dev/stream";
import type { GenericId } from "convex/values";
import { describe, expect, test } from "vitest";
import {
  isRunLiveOutputSettled,
  selectRunLiveOutputText,
  shouldReadRunLiveOutput,
  shouldResetRunLiveOutputBuffer,
} from "./useRunLiveOutput.js";

const streamId = "stream-a" as GenericId<"generationText">;
const nextStreamId = "stream-b" as GenericId<"generationText">;

function cursor(id: GenericId<"generationText">, position: number | null) {
  return encodeStreamReadCursor({
    streamId: id,
    attempt: 0,
    after:
      position === null
        ? null
        : { commitTs: BigInt(position), creationTime: position },
  });
}

function read(
  id: GenericId<"generationText">,
  position: number,
  text: string,
  status: "streaming" | "done" = "streaming",
): StreamReadResult<"generationText", string> {
  return {
    streamId: id,
    attempt: 0,
    page: [
      {
        key: { commitTs: BigInt(position), creationTime: position },
        event: text,
      },
    ],
    continueCursor: cursor(id, position),
    caughtUp: status === "done",
    status,
  };
}

describe("Run live output state", () => {
  test("reconnects with the V6 cursor and ignores a duplicate Strict Mode merge", () => {
    const buffer = createStreamBuffer<"generationText", string>({
      numItems: 1,
    });
    const first = read(streamId, 1, "hello ");
    buffer.merge({ sourceRevision: 0, result: first, requestCursor: null });
    buffer.merge({ sourceRevision: 0, result: first, requestCursor: null });

    const second = read(streamId, 2, "world", "done");
    buffer.merge({
      sourceRevision: 0,
      result: second,
      requestCursor: first.continueCursor,
    });

    expect(buffer.snapshot.events.map(({ event }) => event).join("")).toBe(
      "hello world",
    );
    expect(buffer.snapshot.cursor).toBe(second.continueCursor);
    expect(buffer.snapshot.isDone).toBe(true);
  });

  test("revision-fences a later Generation projection", () => {
    const buffer = createStreamBuffer<"generationText", string>();
    buffer.merge({
      sourceRevision: 0,
      result: read(streamId, 1, "old"),
      requestCursor: null,
    });
    expect(
      shouldResetRunLiveOutputBuffer(buffer.snapshot.streamId, nextStreamId),
    ).toBe(true);

    buffer.reset();
    buffer.merge({
      sourceRevision: buffer.sourceRevision,
      result: read(nextStreamId, 1, "new"),
      requestCursor: null,
    });
    expect(buffer.snapshot.events.map(({ event }) => event)).toEqual(["new"]);
    expect(buffer.snapshot.streamId).toBe(nextStreamId);
  });

  test.each(["completed", "failed", "canceled", "requires_attention"] as const)(
    "settles %s without leaving typing state active",
    (status) => {
      expect(isRunLiveOutputSettled(status)).toBe(true);
    },
  );

  test("reactive settled, skipped, and drained views stop querying", () => {
    expect(shouldReadRunLiveOutput(false, false, false)).toBe(true);
    expect(shouldReadRunLiveOutput(true, false, false)).toBe(false);
    expect(shouldReadRunLiveOutput(false, true, false)).toBe(false);
    expect(shouldReadRunLiveOutput(false, false, true)).toBe(false);
  });

  test("prefers canonical terminal text after projection deletion or late success", () => {
    expect(selectRunLiveOutputText("partial", true, "canonical")).toBe(
      "canonical",
    );
    expect(selectRunLiveOutputText("late partial", false, "canonical")).toBe(
      "late partial",
    );
  });
});
