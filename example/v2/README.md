# Agent v2 backend example

This minimal backend sample demonstrates the first Agent 2.0 alpha slice:

- create an authenticated thread;
- atomically save a user message and start a durable Run;
- query the Run and canonical Messages; and
- invoke an AI SDK 7 model through a registered Convex action.

Copy `convex/` into a Convex project, register the component in the copied
`convex.config.ts`, and run `pnpm exec convex dev --once` to generate the
standard Convex bindings. Set `OPENAI_API_KEY` before invoking the model.

The sample is documentation, not part of the package build or test gate. The
root [`README`](../../README.md) and [`MIGRATION.md`](../../MIGRATION.md) are
the supported API reference for this alpha.
