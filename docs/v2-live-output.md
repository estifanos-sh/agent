# V2 live-output backend

This worktree prototypes the backend-only text projection for a durable V2
Generation.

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
- `runs.readLiveOutput` accepts a Run id, its active Generation id, and V6's
  standard `streamArgs`. It resolves the private association internally and
  returns V6's canonical read envelope for future `useStream` composition.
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
