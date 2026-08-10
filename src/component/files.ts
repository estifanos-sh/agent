import { paginator } from "convex-helpers/server/pagination";
import type { Doc, Id } from "./_generated/dataModel.js";
import { mutation, type MutationCtx, query } from "./_generated/server.js";
import { schema, v } from "./schema.js";
import { paginationOptsValidator } from "convex/server";
import type { Infer } from "convex/values";

const addFileArgs = v.object({
  storageId: v.string(),
  hash: v.string(),
  filename: v.optional(v.string()),
  mediaType: v.optional(v.string()),
  /** @deprecated Use `mediaType` instead. */
  mimeType: v.optional(v.string()),
});

export const addFile = mutation({
  args: addFileArgs,
  handler: addFileHandler,
  returns: {
    fileId: v.id("files"),
    storageId: v.string(),
  },
});

export async function addFileHandler(
  ctx: MutationCtx,
  args: Infer<typeof addFileArgs>,
) {
  // Support both mediaType (preferred) and mimeType (deprecated)
  const mediaType = normalizeMediaType(args.mediaType ?? args.mimeType);

  const existingFiles = await ctx.db
    .query("files")
    .withIndex("hash", (q) => q.eq("hash", args.hash))
    // eslint-disable-next-line @convex-dev/no-filter-in-query -- We do not expect many files with the same hash and different filenames
    .filter((q) => q.eq(q.field("filename"), args.filename))
    .collect();
  const existingFile = existingFiles.find((file) =>
    sameMediaType(file, mediaType),
  );
  if (existingFile) {
    // Registration is not ownership. Messages and in-flight streams acquire
    // ownership explicitly when they persist a reference to this file.
    await ctx.db.patch("files", existingFile._id, {
      lastTouchedAt: Date.now(),
    });
    return {
      fileId: existingFile._id,
      storageId: existingFile.storageId,
    };
  }
  const fileId = await ctx.db.insert("files", {
    storageId: args.storageId,
    hash: args.hash,
    filename: args.filename,
    mediaType,
    mimeType: args.mimeType, // Keep for backwards compatibility
    // We start out with it unused - when it's saved in a message we increment.
    refcount: 0,
    lastTouchedAt: Date.now(),
  });
  return {
    fileId,
    storageId: args.storageId,
  };
}

export const get = query({
  args: {
    fileId: v.id("files"),
  },
  returns: v.union(v.null(), v.doc("files")),
  handler: async (ctx, args) => {
    return ctx.db.get("files", args.fileId);
  },
});

/**
 * If you plan to have the same file added over and over without a reference to
 * the fileId, you can use this query to get the fileId of the existing file.
 * Note: this will not increment the refcount. only saving messages does that.
 * It will only match if the filename is the same (or both are undefined).
 */
export const useExistingFile = mutation({
  args: {
    hash: v.string(),
    filename: v.optional(v.string()),
    mediaType: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const files = await ctx.db
      .query("files")
      .withIndex("hash", (q) => q.eq("hash", args.hash))
      // eslint-disable-next-line @convex-dev/no-filter-in-query -- We do not expect many files with the same hash and different filenames
      .filter((q) => q.eq(q.field("filename"), args.filename))
      .collect();
    const file = files.find((candidate) =>
      sameMediaType(candidate, normalizeMediaType(args.mediaType)),
    );
    if (!file) {
      return null;
    }
    await ctx.db.patch("files", file._id, {
      lastTouchedAt: Date.now(),
    });
    return { fileId: file._id, storageId: file.storageId };
  },
  returns: v.union(
    v.null(),
    v.object({
      fileId: v.id("files"),
      storageId: v.string(),
    }),
  ),
});

function normalizeMediaType(value: string | undefined) {
  const normalized = value?.trim().toLowerCase();
  return normalized || undefined;
}

function sameMediaType(
  file: Pick<Doc<"files">, "mediaType" | "mimeType">,
  expected: string | undefined,
) {
  return (
    expected === undefined ||
    normalizeMediaType(file.mediaType ?? file.mimeType) === expected
  );
}

/** Transfer ownership between two durable records. */
export async function changeRefcount(
  ctx: MutationCtx,
  previous: Id<"files">[],
  next: Id<"files">[],
) {
  const previousSet = new Set(previous);
  const nextSet = new Set(next);
  for (const fileId of new Set([...previousSet, ...nextSet])) {
    const increment = Number(!previousSet.has(fileId) && nextSet.has(fileId));
    const decrement = Number(previousSet.has(fileId) && !nextSet.has(fileId));
    if (increment === 0 && decrement === 0) continue;
    const file = await ctx.db.get("files", fileId);
    if (!file) {
      if (increment === 0) {
        console.error(`File ${fileId} not found when decrementing refcount`);
        continue;
      }
      throw new Error(`File ${fileId} not found when incrementing refcount`);
    }
    if (file.refcount < decrement) {
      // Cleanup must stay live even if a legacy or partially-recovered record
      // has already released this ownership. Do not let a negative count make
      // its message/stream undeletable; retain a diagnostic and clamp at zero.
      console.error(
        `File ${fileId} refcount underflow: ${file.refcount} - ${decrement}`,
      );
    }
    const delta = increment - decrement;
    await ctx.db.patch("files", fileId, {
      refcount: Math.max(0, file.refcount + delta),
      ...(delta > 0 ? { lastTouchedAt: Date.now() } : {}),
    });
  }
}

export const copyFile = mutation({
  args: {
    fileId: v.id("files"),
  },
  handler: copyFileHandler,
  returns: v.null(),
});

export async function copyFileHandler(
  ctx: MutationCtx,
  args: { fileId: Id<"files"> },
) {
  await changeRefcount(ctx, [], [args.fileId]);
}

/**
 * Get files that are unused and can be deleted.
 * This is useful for cleaning up files that are no longer needed.
 * Note: recently added files that have not been saved yet will show up here.
 * You can inspect the `lastTouchedAt` field to see how recently it was used.
 * I'd recommend not deleting anything touched in the last 24 hours.
 */
export const getFilesToDelete = query({
  args: {
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    const files = await paginator(ctx.db, schema)
      .query("files")
      .withIndex("refcount", (q) => q.eq("refcount", 0))
      .paginate(args.paginationOpts);
    return files;
  },
  returns: v.object({
    page: v.array(v.doc("files")),
    continueCursor: v.string(),
    isDone: v.boolean(),
  }),
});

export const deleteFiles = mutation({
  args: {
    fileIds: v.array(v.id("files")),
    force: v.optional(v.boolean()),
  },
  returns: v.array(v.id("files")),
  handler: async (ctx, args) => {
    const deletedFileIds = await Promise.all(
      args.fileIds.map(async (fileId) => {
        const file = await ctx.db.get("files", fileId);
        if (!file) {
          console.error(`File ${fileId} not found when deleting, skipping...`);
          return null;
        }
        if (file.refcount && file.refcount > 0) {
          if (!args.force) {
            console.error(
              `File ${fileId} has refcount ${file.refcount} > 0, skipping...`,
            );
            return null;
          }
        }
        await ctx.db.delete("files", fileId);
        return fileId;
      }),
    );
    return deletedFileIds.filter((fileId) => fileId !== null);
  },
});
