"use client";

import {
  useStreamBuffer,
  type UseStreamOptions,
  type UseStreamResult,
} from "@convex-dev/stream/react";
import { useQuery } from "convex/react";
import { getFunctionName, type FunctionReference } from "convex/server";
import { useLayoutEffect } from "react";
import type { LiveOutputReadResult, StreamQueryArgs } from "../index.js";

export type RunLiveOutputStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "canceled"
  | "requires_attention";

export type RunLiveOutputQuery = FunctionReference<
  "query",
  "public",
  { runId: string; streamArgs: StreamQueryArgs },
  LiveOutputReadResult
>;

export type RunLiveOutputArgs = { runId: string };

export type RunLiveOutputOptions = UseStreamOptions & {
  /** The reactive durable Run status. Settled Runs stop reading the projection. */
  runStatus?: RunLiveOutputStatus;
  /** Canonical assistant text, when available, overrides disposable text. */
  fallbackText?: string;
};

export type RunLiveOutputResult = UseStreamResult<string> & {
  text: string;
  isLoading: boolean;
  isSettled: boolean;
};

export function isRunLiveOutputSettled(status?: RunLiveOutputStatus) {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "canceled" ||
    status === "requires_attention"
  );
}

export function shouldResetRunLiveOutputBuffer(
  currentStreamId: string | null,
  nextStreamId: string,
) {
  return currentStreamId !== null && currentStreamId !== nextStreamId;
}

export function shouldReadRunLiveOutput(
  skipped: boolean,
  isSettled: boolean,
  streamIsDone: boolean,
) {
  return !skipped && !isSettled && !streamIsDone;
}

export function selectRunLiveOutputText(
  streamedText: string,
  isSettled: boolean,
  fallbackText?: string,
) {
  return isSettled && fallbackText !== undefined ? fallbackText : streamedText;
}

/**
 * Subscribe to one authorized, Run-oriented live-text query.
 *
 * The query must authorize the Run's Thread before calling
 * `agent.runs.readLiveOutput`. Stream V6 owns pagination, cursor validation,
 * reconciliation, retention, and retry behavior; this hook only binds that
 * buffer to durable Run state and concatenates text events.
 */
export function useRunLiveOutput(
  query: RunLiveOutputQuery,
  args: RunLiveOutputArgs | "skip",
  options: RunLiveOutputOptions = {},
): RunLiveOutputResult {
  const isSettled = isRunLiveOutputSettled(options.runStatus);
  const key =
    args === "skip" ? null : `${getFunctionName(query)}:${args.runId}`;
  const stream = useStreamBuffer<string>(key, options);
  const shouldRead = shouldReadRunLiveOutput(
    args === "skip",
    isSettled,
    stream.isDone,
  );
  const requestedCursor = stream.streamArgs.cursor;
  const queryArgs =
    args === "skip" || !shouldRead
      ? "skip"
      : { ...args, streamArgs: stream.streamArgs };
  const result = useQuery(query, queryArgs);

  useLayoutEffect(() => {
    if (!result) return;
    if (shouldResetRunLiveOutputBuffer(stream.streamId, result.streamId)) {
      // The Run advanced to a later Generation. The server rebases the stale
      // V6 cursor to the new projection; revision-fence this local buffer before
      // accepting it so Strict Mode or a delayed old query cannot duplicate it.
      stream.reset();
      return;
    }
    stream.mergeRead({
      sourceRevision: stream.sourceRevision,
      result,
      requestCursor: requestedCursor,
    });
  }, [
    requestedCursor,
    result,
    stream.mergeRead,
    stream.reset,
    stream.sourceRevision,
    stream.streamId,
  ]);

  const streamedText = stream.events.map(({ event }) => event).join("");
  const text = selectRunLiveOutputText(
    streamedText,
    isSettled,
    options.fallbackText,
  );
  const { mergeRead: _mergeRead, streamArgs: _streamArgs, ...snapshot } = stream;

  return {
    ...snapshot,
    text,
    isLoading: shouldRead && result === undefined,
    isSettled,
    isStreaming: isSettled ? false : stream.isStreaming,
    isTyping: isSettled ? false : stream.isTyping,
    isDone: isSettled || stream.isDone,
  };
}
