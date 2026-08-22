import { defineStream } from "@convex-dev/stream/server";
import { v } from "convex/values";

/**
 * Ephemeral text projection for one Generation attempt.
 *
 * The Run runtime owns the durable outcome. This stream only makes text
 * available while a provider invocation is active, then the package drains it
 * in bounded batches after the canonical Message or terminal Run state exists.
 */
export const generationText = defineStream("generationText", {
  event: v.string(),
  // Avoid widening the no-extra-fields case to `Record<string, never>` in
  // TypeScript's component schema inference.
  eventFields: {},
});
