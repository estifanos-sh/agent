import { useRunLiveOutput } from "@convex-dev/agent/react";
import { usePaginatedQuery, useQuery } from "convex/react";
import { api } from "../convex/_generated/api.js";

export function RunLiveOutput(props: { runId: string; threadId: string }) {
  const run = useQuery(api.agent.getRun, { runId: props.runId });
  const messages = usePaginatedQuery(
    api.agent.listMessages,
    { threadId: props.threadId },
    { initialNumItems: 20 },
  );
  const finalText = messages.results.find(
    (message) => message._id === run?.finalMessageId,
  )?.text;
  const output = useRunLiveOutput(
    api.agent.getRunLiveOutput,
    run ? { runId: props.runId } : "skip",
    { runStatus: run?.status, fallbackText: finalText },
  );

  return (
    <p aria-busy={output.isTyping} aria-live="polite">
      {output.text}
    </p>
  );
}
