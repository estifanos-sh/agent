# Developing guide

> **Agent 2.0 alpha:** default checks cover all retained `src/` code, including
> the temporary V1 component stream compatibility surface. The existing V1
> example remains frozen while later slices migrate its UI and integrations.

## Install

```sh
pnpm install
```

## Verify

```sh
vp run typecheck # all retained src/ code; frozen example is excluded
vp run test      # Run runtime plus component/stream compatibility regressions
vp run lint
vp run build
```

Run `pnpm run build:codegen` after changing component APIs. Routine validation
does not start a development server.

### Building a one-off package

```sh
pnpm run build:clean
npm pack
```

### Deploying a new version

```sh
pnpm run release
```

or for alpha release:

```sh
pnpm run alpha
```
