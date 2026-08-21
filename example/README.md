# Agent Example

> **Frozen V1 example.** This application remains checked in for existing
> demonstrations, but its adapter, React, and integration APIs are not V2
> root/package entrypoints. The component's temporary V1 stream compatibility
> remains separately shipped and tested until the Stream slice replaces it.
> See [`v2/`](./v2) for the minimal Agent 2.0 backend sample.

This is an example app that uses the `@convex-dev/agent` package.

See the [Agent docs](https://docs.convex.dev/agents) for documentation.

The backend usage is in `convex/`, with folders to organize usecases. The
frontend usage is in `ui/`.

The example exercises many usecases, with the underlying code organized into
folders by category.

The main difference from your app will be:

- What models you use (currently uses `modelsForDemo.ts`)
- Usage handling - currently configures agents to use `usageHandler.ts`
- How you handle auth - currently has an example `authorizeThreadAccess`
  function.

## Running the example

The legacy `npm run setup` and `npm run dev` commands are intentionally absent
from the Agent 2.0 alpha. This frozen V1 application is retained as migration
context, not a runnable V2 example. Use [`v2/`](./v2) for the supported
backend-only sample.
