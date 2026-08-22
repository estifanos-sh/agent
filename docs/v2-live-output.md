# V2 live output

V2 exposes disposable Generation text through one authorized, Run-oriented
application query and `useRunLiveOutput`. Canonical Run and Message state remain
the durable source of truth.

## What is implemented

- `generationText` is a V6 `defineStream` owned by the Agent component.
- A Generation creates and privately stores its stream id and package attempt in
  the same transaction; public Generation reads omit both fields. The new fields
  are optional solely so pre-slice Generation records remain readable.
- The model action receives only its current Generation fence, never a stream id
  or Stream attempt. It uses `runs.appendLiveOutput` with its Generation id,
  fence, and text.
- The append wrapper validates the active Run, Generation fence, and stored
  package attempt before delegating to Stream V6.
- The component read accepts its private active Generation association. The
  public `agent.runs.readLiveOutput` helper accepts only a Run id and V6's
  standard `streamArgs`, resolves that association internally, and returns
  V6's canonical read envelope.
- Completion, known failure, cancellation, initial input failure, and thread
  aggregate deletion settle the transient projection. Terminal projections
  retain a five-minute reconnect grace before Stream V6 starts its bounded
  drain; thread aggregate deletion starts deletion immediately. Canonical
  Message and Run state remain the durable truth.

## Deliberate boundaries

- Generation `attempt` counts lease claims. Stream `attempt` is a distinct,
  immutable package attempt (zero for this one-stream-per-Generation slice). A
  reclaimed pre-provider claim increases the Generation fence only; it does not
  restart or remap the Stream attempt.
- This does not change V1 `streams.ts`, add React/SSE, tools, structured output,
  context, or workflows.
- The component's `maintainLiveOutput` mutation is the callback required by
  Stream V6's own bounded deletion drain. The runtime adds no custom cursor,
  chunk table, or scheduling protocol.
- Stream settlement is scheduled after the durable Run/Message mutation commits,
  so a package failure cannot roll back canonical completion. A
  `requires_attention` Generation remains streaming for a late same-fence
  result, while a newly created projection has a 31-minute orphan expiry.
- Stream V6's canonical envelope and opaque cursor include transport identity.
  No Agent input accepts that identity, and it is not an authorization
  capability: the consuming app authorizes Run/Thread access before calling the
  server-only Agent helper.

## Authorized application query

Export a query from the application, not the component. It accepts public Run
identity and the standard V6 `streamArgs`, authorizes the Run's Thread, and only
then delegates to Agent:

```ts
import {
  liveOutputReadResultValidator,
  streamQueryArgsValidator,
} from "@convex-dev/agent";
import { ConvexError, v } from "convex/values";
import { query } from "./_generated/server.js";

export const getRunLiveOutput = query({
  args: { runId: v.string(), streamArgs: streamQueryArgsValidator },
  returns: liveOutputReadResultValidator,
  handler: async (ctx, args) => {
    const run = await agent.runs.get(ctx, { runId: args.runId });
    if (!run) throw new ConvexError("Run not found");
    await requireThreadAccess(ctx, run.threadId);
    return agent.runs.readLiveOutput(ctx, args);
  },
});
```

The browser receives neither the component's Generation id nor its append fence.
If a later Generation becomes active, the server starts the new projection from
its beginning and the hook revision-fences the V6 buffer.

## React integration and durable fallback

Pass reactive Run status and canonical assistant text into the hook. Settled Run
states stop the live subscription, force typing false, and prefer the canonical
Message. This makes expiry or deletion of all stream rows harmless.

```tsx
const run = useQuery(api.agent.getRun, { runId });
const output = useRunLiveOutput(
  api.agent.getRunLiveOutput,
  run ? { runId } : "skip",
  { runStatus: run?.status, fallbackText: finalMessage?.text },
);

return <p aria-live="polite">{output.text}</p>;
```

`useRunLiveOutput` composes with Stream V6's buffer, opaque continuation cursor,
reconciliation, retention limits, and Convex subscription. It adds no polling
loop or effect-owned network lifecycle. `requires_attention` is settled for live
presentation, but a later canonical Run/Message update still renders through the
reactive fallback.

## Dependency baseline

The package is pinned to the explicitly approved Stream V6 preview at `d04795d`,
and Agent's Convex/convex-test floors are now `^1.43.0` and `^0.0.55`. The
package lock was regenerated coherently, including the previously missing
LangChain transitive dependencies. This slice typechecks and its focused
durable-Run tests pass against that preview.

The preview pin is for local integration only. Before cutting `2.0.0-alpha.1`,
replace it with the published V6 range and rerun the package and minimum-peer
gates.

## Component boundary

The model action lives in the consuming app and calls the component-public
`runs.appendLiveOutput` mutation through the stateless `appendLiveOutput`
helper. Installed component functions are server-to-server references; they do
not become browser-callable unless the app deliberately exports a wrapper. The
app's exported query/action owns tenant authorization, while the component also
fences every append by active Generation and Run state.

Before release, validate on a real Convex 1.43 component deployment;
`convex-test` component-boundary coverage is useful but is not deployment proof.
