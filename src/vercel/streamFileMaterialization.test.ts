import { convertUint8ArrayToBase64 } from "@ai-sdk/provider-utils";
import type { UIMessageChunk } from "ai";
import { describe, expect, it, vi } from "vitest";
import type { ActionCtx, AgentComponent } from "./client/types.js";
import type { Id } from "../component/_generated/dataModel.js";
import { projectPersistedUIMessageChunks } from "../streaming/materializePersistedUIMessageChunks.js";
import { materializeUIMessageChunkFiles } from "./streamFileMaterialization.js";

describe("materializeUIMessageChunkFiles", () => {
  it("stores only oversized top-level file data URLs and returns unique aliases", async () => {
    const largeUrl = `data:application/octet-stream;base64,${convertUint8ArrayToBase64(new Uint8Array(65 * 1024))}`;
    const store = vi.fn(async () => "storage-1");
    const ctx = {
      runAction: async () => undefined,
      runMutation: async (_fn: unknown, args: Record<string, unknown>) =>
        "storageId" in args
          ? { fileId: "file-1", storageId: "storage-1" }
          : null,
      storage: {
        store,
        getUrl: async () => "https://example.com/stored",
        delete: async () => undefined,
      },
    } as unknown as ActionCtx;
    const component = {
      files: { useExistingFile: {}, addFile: {} },
    } as unknown as AgentComponent;
    const parts: UIMessageChunk[] = [
      { type: "file", url: largeUrl, mediaType: "application/octet-stream" },
      {
        type: "reasoning-file",
        url: largeUrl,
        mediaType: "application/octet-stream",
      },
      {
        type: "file",
        url: "data:text/plain;base64,SGk=",
        mediaType: "text/plain",
      },
      {
        type: "file",
        url: "https://example.com/remote",
        mediaType: "image/png",
      },
      { type: "text-delta", id: "text", delta: largeUrl },
    ];

    const result = await materializeUIMessageChunkFiles(ctx, component, parts);

    expect(result.parts).toEqual([
      {
        type: "file",
        url: "https://example.com/stored",
        mediaType: "application/octet-stream",
      },
      {
        type: "reasoning-file",
        url: "https://example.com/stored",
        mediaType: "application/octet-stream",
      },
      ...parts.slice(2),
    ]);
    expect(result.fileRefs).toEqual([
      { url: "https://example.com/stored", fileId: "file-1" },
    ]);
    expect(store).toHaveBeenCalledTimes(1);
  });

  it("materializes canonical tool output files and projects their ownership", async () => {
    const largeData = convertUint8ArrayToBase64(new Uint8Array(65 * 1024));
    const largeDataUrl = `data:application/octet-stream;base64,${largeData}`;
    const backing = new Uint8Array([0, 1, 2, 3]);
    let storageCount = 0;
    const ctx = {
      runAction: async () => undefined,
      runMutation: async (_fn: unknown, args: Record<string, unknown>) =>
        "storageId" in args
          ? {
              fileId: `file-${String(args.storageId)}`,
              storageId: args.storageId,
            }
          : null,
      storage: {
        store: async () => `storage-${++storageCount}`,
        getUrl: async (storageId: string) =>
          `https://example.com/${storageId}`,
        delete: async () => undefined,
      },
    } as unknown as ActionCtx;
    const parts = [
      {
        type: "tool-input-available",
        toolCallId: "call-1",
        toolName: "download",
        input: {},
      },
      {
        type: "tool-output-available",
        toolCallId: "call-1",
        output: {
          type: "content",
          value: [
            {
              type: "file",
              data: { type: "data", data: largeData },
              filename: "data.bin",
              mediaType: "application/octet-stream",
            },
            {
              type: "file",
              data: { type: "data", data: largeData },
              filename: "data.bin",
              mediaType: "application/octet-stream",
            },
            {
              type: "file",
              data: { type: "text", text: "x".repeat(65 * 1024) },
              filename: "text.txt",
              mediaType: "text/plain",
            },
            {
              type: "file",
              data: { type: "data", data: backing.subarray(1, 3) },
              mediaType: "application/octet-stream",
            },
            {
              type: "file",
              data: { type: "url", url: new URL("https://example.com/file") },
              mediaType: "application/pdf",
            },
            {
              type: "file",
              data: { type: "url", url: largeDataUrl },
              filename: "data.bin",
              mediaType: "application/octet-stream",
            },
            {
              type: "file-data",
              data: largeData,
              mediaType: "application/octet-stream",
            },
          ],
        },
      },
    ] as unknown as UIMessageChunk[];

    const materialized = await materializeUIMessageChunkFiles(
      ctx,
      { files: { useExistingFile: {}, addFile: {} } } as AgentComponent,
      parts,
    );
    expect(storageCount).toBe(2);
    expect(materialized.fileRefs).toHaveLength(2);
    expect(materialized.parts).not.toBe(parts);
    expect(
      (
        parts[1] as unknown as {
          output: { value: Array<{ data: unknown }> };
        }
      ).output.value[0],
    ).toMatchObject({ data: { type: "data" } });
    expect(materialized.parts[1]).toMatchObject({
      output: {
        value: [
          { data: { type: "url", url: "https://example.com/storage-1" } },
          { data: { type: "url", url: "https://example.com/storage-1" } },
          { data: { type: "url", url: "https://example.com/storage-2" } },
          { data: { type: "data", data: expect.any(ArrayBuffer) } },
          { data: { type: "url", url: "https://example.com/file" } },
          { data: { type: "url", url: "https://example.com/storage-1" } },
          { type: "file-data", data: largeData },
        ],
      },
    });
    const normalizedValue = (
      materialized.parts[1] as unknown as {
        output: { value: Array<{ data?: { data?: ArrayBuffer } }> };
      }
    ).output.value;
    expect([...new Uint8Array(normalizedValue[3].data!.data!)]).toEqual([1, 2]);

    const projected = projectPersistedUIMessageChunks(
      {
        streamId: "stream-1",
        status: "streaming",
        format: "UIMessageChunk",
        order: 0,
        stepOrder: 0,
      },
      materialized.parts,
      { status: "success" },
      materialized.fileRefs.map(({ url, fileId }) => ({
        url,
        fileId: fileId as Id<"files">,
      })),
    );
    expect(projected.find(({ message }) => message.role === "tool")?.fileIds)
      .toEqual(["file-storage-1", "file-storage-2"]);
  });
});
