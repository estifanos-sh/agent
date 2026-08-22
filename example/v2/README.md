# Agent v2 backend example

This minimal backend sample demonstrates the first Agent 2.0 alpha slice:

- create an authenticated thread;
- atomically save a user message and start a durable Run;
- query the Run and canonical Messages;
- authorize and render disposable live output by Run identity; and
- invoke an AI SDK 7 model through a registered Convex action.

Copy `convex/` into a Convex project, register the component in the copied
`convex.config.ts`, and run `pnpm exec convex dev --once` to generate the
standard Convex bindings. Set `OPENAI_API_KEY` before invoking the model.

The sample is documentation, not part of the package build or test gate. The
root [`README`](../../README.md) and [`MIGRATION.md`](../../MIGRATION.md) are
the supported API reference for this alpha.

`convex/agent.ts` contains the authorized Stream V6 query wrapper.
`ui/RunLiveOutput.tsx` combines it with reactive Run state and canonical
Messages so terminal output remains visible after stream rows expire.
