import { describe, test, expect, vi } from "vitest";
import {
  guessMimeType,
  serializeDataOrUrl,
  toModelMessageDataOrUrl,
  serializeMessage,
  serializeMessages,
  serializeOrThrow,
  serializeResponseMessages,
  toModelMessage,
  serializeContent,
  toModelMessageContent,
  toUIFilePart,
  autoDenyUnresolvedApprovals,
  serializeWarnings,
} from "./mapping.js";
import { api } from "../component/_generated/api.js";
import type { AgentComponent, ActionCtx } from "./client/types.js";
import {
  vMessage,
  vToolResultPart,
  type Message,
} from "../validators.js";
import fs from "fs";
import path from "path";
import type { SerializedContent } from "./mapping.js";
import { validate } from "convex-helpers/validators";
import { convertUint8ArrayToBase64 } from "@ai-sdk/provider-utils";
import type {
  FilePart,
  ModelMessage,
  StepResult,
  ToolResultPart,
  ToolSet,
  CallWarning,
} from "ai";
import type { Infer } from "convex/values";
import { mockModel } from "./client/mockModel.js";

const testAssetsDir = path.join(__dirname, "../../test-assets");
const testFiles = [
  "book.svg",
  "bump.jpeg",
  "stack.png",
  "favicon.ico",
  "convex-logo.svg",
  "stack-light@3x.webp",
];

function fileToArrayBuffer(filePath: string): ArrayBuffer {
  const buf = fs.readFileSync(filePath);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

describe("mapping", () => {
  test("serializes every AI SDK 7 warning discriminant", () => {
    const warnings: CallWarning[] = [
      { type: "unsupported", feature: "feature", details: "details" },
      { type: "compatibility", feature: "feature", details: "details" },
      {
        type: "deprecated",
        setting: "setting",
        message: "message",
      },
      { type: "other", message: "message" },
    ];

    expect(serializeWarnings(warnings)).toEqual(warnings);
  });

  test("infers correct mimeType for all test-assets", () => {
    const expected: { [key: string]: string } = {
      "book.svg": "image/svg+xml", // <svg
      "bump.jpeg": "image/jpeg",
      "stack.png": "image/png",
      "favicon.ico": "application/octet-stream", // fallback for ico
      "convex-logo.svg": "image/svg+xml", // <?xm
      "stack-light@3x.webp": "image/webp",
      "cat.gif": "image/gif",
    };
    for (const file of testFiles) {
      const ab = fileToArrayBuffer(path.join(testAssetsDir, file));
      const mime = guessMimeType(ab);
      expect(mime).toBe(expected[file]);
    }
  });

  test("turns Uint8Array into ArrayBuffer and round-trips", () => {
    const arr = new Uint8Array([1, 2, 3, 4, 5]);
    // serializeDataOrUrl should return the same ArrayBuffer
    const ser = serializeDataOrUrl(arr);
    expect(ser).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(ser as ArrayBuffer)).toEqual(arr);
    // toModelMessageDataOrUrl should return the same ArrayBuffer
    const deser = toModelMessageDataOrUrl(ser);
    expect(deser).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(deser as ArrayBuffer)).toEqual(arr);
  });

  test("round-trip serialize/deserialize message", async () => {
    const message = {
      role: "user" as const,
      content: "hello world",
      providerOptions: {},
    };
    // Fake ctx and component
    const ctx = {
      runAction: async () => undefined,
      runMutation: async () => undefined,
      storage: {
        store: async () => "storageId",
        getUrl: async () => "https://example.com/file",
        delete: async () => undefined,
      },
    } as unknown as ActionCtx;
    const component = api as unknown as AgentComponent;
    const { message: ser } = await serializeMessage(ctx, component, message);
    // Use is for type validation
    expect(validate(vMessage, ser)).toBeTruthy();
    const round = toModelMessage(ser);
    expect(round).toEqual(message);
  });

  test("tool output round-trips", async () => {
    const toolResult = {
      type: "tool-result" as const,
      toolCallId: "tool-call-id",
      toolName: "tool-name",
      output: {
        type: "text",
        value: "hello world",
      },
    } satisfies ToolResultPart;
    const [result] = toModelMessageContent([toolResult]);
    expect(result).toMatchObject(toolResult);
    const {
      content: [roundtrip],
    } = await serializeContent({} as ActionCtx, {} as AgentComponent, [
      result as ToolResultPart,
    ]);
    expect(roundtrip).toMatchObject(toolResult);
  });

  test("tool results get normalized to output", async () => {
    const toolResult = {
      type: "tool-result" as const,
      toolCallId: "tool-call-id",
      toolName: "tool-name",
      result: "hello world",
    } satisfies Infer<typeof vToolResultPart>;
    const expected = {
      type: "tool-result",
      toolCallId: "tool-call-id",
      toolName: "tool-name",
      output: {
        type: "text",
        value: "hello world",
      },
    };
    const [deserialized] = toModelMessageContent([toolResult]);
    expect(deserialized).toMatchObject(expected);
    const {
      content: [serialized],
    } = await serializeContent({} as ActionCtx, {} as AgentComponent, [
      toolResult,
    ]);
    expect(serialized).toMatchObject(expected);
  });

  test("legacy result JSON with a type field is not treated as SDK output", async () => {
    const weather = { type: "weather", temperature: 72 };
    const toolResult = {
      type: "tool-result" as const,
      toolCallId: "tool-call-id",
      toolName: "weather",
      result: weather,
    } satisfies Infer<typeof vToolResultPart>;
    const expected = { type: "json", value: weather };

    const [deserialized] = toModelMessageContent([
      toolResult,
    ]) as ToolResultPart[];
    expect(deserialized.output).toEqual(expected);
    const { content } = await serializeContent(
      {} as ActionCtx,
      {} as AgentComponent,
      [toolResult],
    );
    expect((content[0] as Infer<typeof vToolResultPart>).output).toEqual(
      expected,
    );
  });

  test.each([
    [
      "tagged data",
      {
        type: "file",
        data: { type: "data", data: new Uint8Array([1, 2]) },
        mediaType: "application/octet-stream",
      },
      { type: "data" },
    ],
    [
      "tagged URL",
      {
        type: "file",
        data: { type: "url", url: new URL("https://example.com/file") },
        mediaType: "application/pdf",
      },
      { type: "url", url: new URL("https://example.com/file") },
    ],
    [
      "tagged text",
      {
        type: "file",
        data: { type: "text", text: "hello" },
        mediaType: "text/plain",
      },
      { type: "text", text: "hello" },
    ],
    [
      "tagged reference",
      {
        type: "file",
        data: { type: "reference", reference: { openai: "file-1" } },
        mediaType: "application/pdf",
      },
      { type: "reference", reference: { openai: "file-1" } },
    ],
    [
      "legacy file-data",
      {
        type: "file-data",
        data: "AQI=",
        mediaType: "application/octet-stream",
      },
      { type: "data", data: "AQI=" },
    ],
    [
      "legacy file-url",
      {
        type: "file-url",
        url: "https://example.com/file",
        mediaType: "application/pdf",
      },
      { type: "url", url: new URL("https://example.com/file") },
    ],
    [
      "legacy file ID",
      { type: "file-id", fileId: "file-1" },
      { type: "file-id", fileId: "file-1" },
    ],
    [
      "provider-keyed legacy file ID",
      { type: "file-id", fileId: { openai: "file-1" } },
      { type: "reference", reference: { openai: "file-1" } },
    ],
    [
      "legacy file reference",
      { type: "file-reference", providerReference: { openai: "file-1" } },
      { type: "reference", reference: { openai: "file-1" } },
    ],
    [
      "legacy image data",
      { type: "image-data", data: "AQI=", mediaType: "image/png" },
      { type: "data", data: "AQI=" },
    ],
    [
      "legacy image URL",
      { type: "image-url", url: "https://example.com/image" },
      { type: "url", url: new URL("https://example.com/image") },
    ],
    [
      "legacy image ID",
      { type: "image-file-id", fileId: "image-1" },
      { type: "image-file-id", fileId: "image-1" },
    ],
    [
      "provider-keyed legacy image ID",
      { type: "image-file-id", fileId: { openai: "image-1" } },
      { type: "reference", reference: { openai: "image-1" } },
    ],
    [
      "legacy image reference",
      {
        type: "image-file-reference",
        providerReference: { openai: "image-1" },
      },
      { type: "reference", reference: { openai: "image-1" } },
    ],
  ])("round-trips AI SDK 7 tool-result %s", async (_name, value, expected) => {
    const result = {
      type: "tool-result",
      toolCallId: "call-1",
      toolName: "lookup",
      output: { type: "content", value: [value] },
    } as ToolResultPart;
    const { content } = await serializeContent(
      {} as ActionCtx,
      {} as AgentComponent,
      [result],
    );
    const [restored] = toModelMessageContent(content) as ToolResultPart[];
    const restoredPart = (restored.output as { value: unknown[] }).value[0]!;
    if ("fileId" in expected) {
      expect(restoredPart).toMatchObject(expected);
    } else {
      expect((restoredPart as { data: unknown }).data).toMatchObject(expected);
    }
  });

  test("deserializes persisted legacy media tool output to a canonical file", () => {
    const [restored] = toModelMessageContent([
      {
        type: "tool-result",
        toolCallId: "call-1",
        toolName: "render",
        output: {
          type: "content",
          value: [{ type: "media", data: "AQI=", mediaType: "image/png" }],
        },
      },
    ]) as ToolResultPart[];
    expect(restored.output).toEqual({
      type: "content",
      value: [
        {
          type: "file",
          data: { type: "data", data: "AQI=" },
          mediaType: "image/png",
        },
      ],
    });
  });

  test("reasoning files persist tagged data and URLs, and reject missing data", async () => {
    const { content } = await serializeContent(
      {} as ActionCtx,
      {} as AgentComponent,
      [
        {
          type: "reasoning-file",
          data: { type: "url", url: new URL("https://example.com/reasoning") },
          mediaType: "text/plain",
        },
        {
          type: "reasoning-file",
          data: { type: "data", data: new Uint8Array([1, 2]) },
          mediaType: "application/octet-stream",
        },
        { type: "custom", kind: "provider.annotation" },
      ] as ModelMessage["content"],
    );
    expect(content).toMatchObject([
      { type: "reasoning-file", url: "https://example.com/reasoning" },
      { type: "reasoning-file", data: expect.any(ArrayBuffer) },
      { type: "custom", kind: "provider.annotation" },
    ]);
    expect(toModelMessageContent(content)).toMatchObject([
      {
        type: "reasoning-file",
        data: { type: "url", url: new URL("https://example.com/reasoning") },
      },
      {
        type: "reasoning-file",
        data: { type: "data", data: expect.any(ArrayBuffer) },
      },
      { type: "custom", kind: "provider.annotation" },
    ]);
    const modelMessage = toModelMessage({
      role: "assistant",
      content,
    } as Extract<Message, { role: "assistant" }>);
    expect(modelMessage.content).toContainEqual({
      type: "reasoning-file",
      data: {
        type: "url",
        url: new URL("https://example.com/reasoning"),
      },
      mediaType: "text/plain",
    });
    expect(
      (await serializeContent({} as ActionCtx, {} as AgentComponent, content))
        .content,
    ).toEqual(content);
    expect(() =>
      toModelMessageContent([
        { type: "reasoning-file", mediaType: "text/plain" },
      ] as SerializedContent),
    ).toThrow("reasoning-file requires data or url");
  });

  test("reserializing persisted provider fields preserves them", async () => {
    const content: SerializedContent = [
      { type: "reasoning", text: "private", signature: "signed" },
      {
        type: "tool-result",
        toolCallId: "provider-call",
        toolName: "search",
        providerExecuted: true,
        output: { type: "text", value: "found" },
      },
    ];
    await expect(
      serializeContent({} as ActionCtx, {} as AgentComponent, content),
    ).resolves.toEqual({ content, fileIds: undefined });
  });

  test.each([
    [
      "ArrayBuffer",
      {
        type: "file",
        data: new Uint8Array([1, 2]).buffer,
        mediaType: "application/octet-stream",
      },
      { url: "data:application/octet-stream;base64,AQI=" },
    ],
    [
      "tagged data",
      {
        type: "file",
        data: { type: "data", data: new Uint8Array([1, 2]) },
        mediaType: "application/octet-stream",
      },
      { url: "data:application/octet-stream;base64,AQI=" },
    ],
    [
      "provider reference",
      {
        type: "file",
        data: { type: "reference", reference: { openai: "file-1" } },
        mediaType: "application/pdf",
      },
      { url: "", providerReference: { openai: "file-1" } },
    ],
  ])("renders file UI part for %s", (_name, part, expected) => {
    expect(toUIFilePart(part as FilePart)).toMatchObject(expected);
  });

  test("saving files returns fileIds when too big", async () => {
    // Make a big file
    const bigArr = new Uint8Array(1024 * 65).fill(1);
    const ab = bigArr.buffer.slice(
      bigArr.byteOffset,
      bigArr.byteOffset + bigArr.byteLength,
    );
    let called = false;
    const ctx = {
      runAction: async () => undefined,
      runMutation: async (_fn: unknown, _args: unknown) => {
        called = true;
        return { fileId: "file-123", storageId: "storage-123" };
      },
      storage: {
        store: async () => "storageId",
        getUrl: async () => "https://example.com/file",
        delete: async () => undefined,
      },
    } as unknown as ActionCtx;
    const component = api as unknown as AgentComponent;
    const content = [
      {
        type: "file" as const,
        data: ab,
        filename: "bigfile.bin",
        mimeType: "application/octet-stream",
        providerOptions: {},
      },
    ];
    const { content: ser, fileIds } = await serializeContent(
      ctx,
      component,
      content,
    );
    expect(called).toBe(true);
    expect(fileIds).toEqual(["file-123"]);
    // Should have replaced data with a URL
    const serArr = ser as SerializedContent;
    expect(typeof (serArr as { data: unknown }[])[0].data).toBe("string");
    expect((serArr as { data: unknown }[])[0].data as string).toMatch(
      /^https?:\/\//,
    );
  });

  test("materializes only oversized canonical reasoning and tool-result files", async () => {
    const largeBytes = new Uint8Array(65 * 1024).fill(7);
    const largeBase64 = convertUint8ArrayToBase64(largeBytes);
    const largeDataUrl = `data:application/octet-stream;base64,${largeBase64}`;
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
        getUrl: async (storageId: string) => `https://example.com/${storageId}`,
        delete: async () => undefined,
      },
    } as unknown as ActionCtx;
    const component = {
      files: { useExistingFile: {}, addFile: {} },
    } as unknown as AgentComponent;
    const input = [
      {
        type: "reasoning-file",
        data: largeBase64,
        mediaType: "application/octet-stream",
      },
      {
        type: "tool-result",
        toolCallId: "call-1",
        toolName: "files",
        output: {
          type: "content",
          value: [
            {
              type: "file",
              data: { type: "data", data: largeBytes },
              mediaType: "application/octet-stream",
              filename: "large.bin",
            },
            {
              type: "file",
              data: { type: "text", text: "x".repeat(65 * 1024) },
              mediaType: "text/plain",
            },
            {
              type: "file",
              data: { type: "data", data: new Uint8Array([1, 2]) },
              mediaType: "application/octet-stream",
            },
            {
              type: "file",
              data: { type: "url", url: largeDataUrl },
              mediaType: "application/octet-stream",
            },
            {
              type: "file",
              data: { type: "url", url: "https://example.com/remote" },
              mediaType: "application/pdf",
            },
          ],
        },
      },
    ] as Parameters<typeof serializeContent>[2];

    const { content, fileIds } = await serializeContent(ctx, component, input);
    const serialized = content as Array<Record<string, unknown>>;
    const toolOutput = serialized[1]!.output as {
      value: Array<Record<string, unknown>>;
    };

    expect(serialized[0]).toMatchObject({
      type: "reasoning-file",
      url: expect.stringMatching(/^https:\/\/example\.com\/storage-/),
    });
    expect(toolOutput.value.slice(0, 2)).toMatchObject([
      { type: "file", data: { type: "url", url: expect.any(String) } },
      { type: "file", data: { type: "url", url: expect.any(String) } },
    ]);
    expect(toolOutput.value[2]).toMatchObject({
      type: "file",
      data: { type: "data", data: expect.any(ArrayBuffer) },
    });
    expect(toolOutput.value.slice(3)).toMatchObject([
      { type: "file", data: { type: "url", url: expect.any(String) } },
      {
        type: "file",
        data: { type: "url", url: "https://example.com/remote" },
      },
    ]);
    expect(fileIds).toHaveLength(4);
    expect(storageCount).toBe(4);
  });

  test("materializes every oversized inline image and file encoding", async () => {
    const bytes = new Uint8Array(65 * 1024).fill(7);
    const base64 = convertUint8ArrayToBase64(bytes);
    const stored: Array<{ filename?: string }> = [];
    const ctx = {
      runAction: async () => undefined,
      runMutation: async (_fn: unknown, args: Record<string, unknown>) => {
        if (!("storageId" in args)) return null;
        stored.push({ filename: args.filename as string | undefined });
        return { fileId: `file-${stored.length}`, storageId: args.storageId };
      },
      storage: {
        store: async () => `storage-${stored.length + 1}`,
        getUrl: async (storageId: string) => `https://example.com/${storageId}`,
        delete: async () => undefined,
      },
    } as unknown as ActionCtx;
    const component = {
      files: { useExistingFile: {}, addFile: {} },
    } as unknown as AgentComponent;
    const { content, fileIds } = await serializeContent(ctx, component, [
      {
        type: "image",
        image: bytes,
        mediaType: "image/png",
      },
      {
        type: "file",
        data: base64,
        filename: "base64.bin",
        mediaType: "application/octet-stream",
      },
      {
        type: "file",
        data: `data:application/octet-stream;base64,${base64}`,
        filename: "data-url.bin",
        mediaType: "application/octet-stream",
      },
      {
        type: "file",
        data: { type: "data", data: base64 },
        filename: "tagged-data.bin",
        mediaType: "application/octet-stream",
      },
      {
        type: "file",
        data: { type: "text", text: "x".repeat(65 * 1024) },
        filename: "tagged-text.txt",
        mediaType: "text/plain",
      },
    ] as Parameters<typeof serializeContent>[2]);

    expect(content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ image: expect.stringMatching(/^https:/) }),
        ...Array.from({ length: 4 }, () =>
          expect.objectContaining({ data: expect.stringMatching(/^https:/) }),
        ),
      ]),
    );
    expect(fileIds).toHaveLength(5);
    expect(stored.map(({ filename }) => filename ?? "").sort()).toEqual(
      [
        "",
        "base64.bin",
        "data-url.bin",
        "tagged-data.bin",
        "tagged-text.txt",
      ].sort(),
    );
  });

  test("serializeOrThrow rejects every oversized durable file surface", async () => {
    const base64 = convertUint8ArrayToBase64(new Uint8Array(65 * 1024));
    const messages = [
      {
        role: "user",
        content: [
          {
            type: "file",
            data: { type: "data", data: base64 },
            mediaType: "application/octet-stream",
          },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "reasoning-file",
            data: { type: "data", data: base64 },
            mediaType: "application/octet-stream",
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "download",
            output: {
              type: "content",
              value: [
                {
                  type: "file",
                  data: { type: "text", text: "x".repeat(65 * 1024) },
                  mediaType: "text/plain",
                },
              ],
            },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-url",
            toolName: "download",
            output: {
              type: "content",
              value: [
                {
                  type: "file",
                  data: {
                    type: "url",
                    url: `data:application/octet-stream;base64,${base64}`,
                  },
                  mediaType: "application/octet-stream",
                },
              ],
            },
          },
        ],
      },
    ] as ModelMessage[];
    for (const message of messages) {
      await expect(serializeOrThrow(message)).rejects.toThrow(
        "save a file that's too large in a mutation / workflow",
      );
    }
  });

  test("materializes and rejects persisted reasoning-file data URLs", async () => {
    const dataUrl = `data:application/octet-stream;base64,${convertUint8ArrayToBase64(new Uint8Array(65 * 1024))}`;
    const reasoningFile = {
      type: "reasoning-file" as const,
      url: dataUrl,
      mediaType: "application/octet-stream",
    };
    await expect(
      serializeOrThrow({
        role: "assistant",
        content: [reasoningFile],
      } as unknown as ModelMessage),
    ).rejects.toThrow("save a file that's too large in a mutation / workflow");

    const ctx = {
      runAction: async () => undefined,
      runMutation: async (_fn: unknown, args: Record<string, unknown>) =>
        "storageId" in args
          ? { fileId: "reasoning-file", storageId: args.storageId }
          : null,
      storage: {
        store: async () => "reasoning-storage",
        getUrl: async () => "https://example.com/reasoning",
        delete: async () => undefined,
      },
    } as unknown as ActionCtx;
    const { content, fileIds } = await serializeContent(
      ctx,
      { files: { useExistingFile: {}, addFile: {} } } as AgentComponent,
      [reasoningFile] as Parameters<typeof serializeContent>[2],
    );
    expect(content).toEqual([
      {
        type: "reasoning-file",
        url: "https://example.com/reasoning",
        mediaType: "application/octet-stream",
      },
    ]);
    expect(fileIds).toEqual(["reasoning-file"]);
  });

  test.each([
    ["media", "image/png", undefined],
    ["file-data", "application/pdf", "report.pdf"],
    ["image-data", "image/jpeg", undefined],
  ] as const)(
    "normalizes and materializes oversized legacy %s tool output",
    async (type, mediaType, filename) => {
      const data = convertUint8ArrayToBase64(new Uint8Array(65 * 1024));
      let storedFilename: string | undefined;
      const ctx = {
        runAction: async () => undefined,
        runMutation: async (_fn: unknown, args: Record<string, unknown>) => {
          if (!("storageId" in args)) return null;
          storedFilename = args.filename as string | undefined;
          return { fileId: "legacy-file", storageId: args.storageId };
        },
        storage: {
          store: async () => "legacy-storage",
          getUrl: async () => "https://example.com/legacy",
          delete: async () => undefined,
        },
      } as unknown as ActionCtx;
      const { content, fileIds } = await serializeContent(
        ctx,
        { files: { useExistingFile: {}, addFile: {} } } as AgentComponent,
        [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "download",
            output: {
              type: "content",
              value: [{ type, data, mediaType, filename }],
            },
          },
        ] as Parameters<typeof serializeContent>[2],
      );
      expect(content).toMatchObject([
        {
          output: {
            type: "content",
            value: [
              {
                type: "file",
                data: { type: "url", url: "https://example.com/legacy" },
                mediaType,
              },
            ],
          },
        },
      ]);
      expect(fileIds).toEqual(["legacy-file"]);
      expect(storedFilename).toBe(filename);
    },
  );

  test("validates a batch before materializing its first file", async () => {
    let stores = 0;
    const ctx = {
      runAction: async () => undefined,
      runMutation: async () => ({
        fileId: "file-1",
        storageId: "storage-1",
      }),
      storage: {
        store: async () => {
          stores++;
          return "storage-1";
        },
        getUrl: async () => "https://example.com/storage-1",
        delete: async () => undefined,
      },
    } as unknown as ActionCtx;
    await expect(
      serializeMessages(ctx, api as unknown as AgentComponent, [
        {
          role: "user",
          content: [
            {
              type: "file",
              data: new Uint8Array(65 * 1024),
              mediaType: "application/octet-stream",
            },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "future-content" }],
        } as unknown as ModelMessage,
      ]),
    ).rejects.toThrow('unsupported content part type "future-content"');
    expect(stores).toBe(0);
  });

  test("validation preserves persisted provider content metadata", async () => {
    const message = {
      role: "assistant" as const,
      content: [
        {
          type: "tool-call" as const,
          toolCallId: "call-1",
          toolName: "lookup",
          input: {},
          title: "Lookup",
          toolMetadata: { category: "search" },
        },
        {
          type: "redacted-reasoning" as const,
          data: "encrypted",
        },
        {
          type: "reasoning" as const,
          text: "private",
          signature: "signed",
        },
        {
          type: "tool-result" as const,
          toolCallId: "provider-call",
          toolName: "search",
          providerExecuted: true,
          output: { type: "text" as const, value: "found" },
        },
        {
          type: "source" as const,
          sourceType: "url" as const,
          id: "source-1",
          url: "https://example.com/source",
          title: "Source",
        },
      ],
    };
    const { message: persisted } = await serializeMessage(
      {} as ActionCtx,
      {} as AgentComponent,
      message,
    );
    expect(persisted).toMatchObject(message);
  });

  test("sanity: fileIds are not returned for small files", async () => {
    const arr = new Uint8Array([1, 2, 3, 4, 5]);
    const ab = arr.buffer.slice(
      arr.byteOffset,
      arr.byteOffset + arr.byteLength,
    );
    const ctx = {
      runAction: async () => undefined,
      runMutation: async () => ({
        fileId: "file-123",
        storageId: "storage-123",
      }),
      storage: {
        store: async () => "storageId",
        getUrl: async () => "https://example.com/file",
        delete: async () => undefined,
      },
    } as unknown as ActionCtx;
    const component = api as unknown as AgentComponent;
    const content = [
      {
        type: "file" as const,
        data: ab,
        filename: "smallfile.bin",
        mimeType: "application/octet-stream",
        providerOptions: {},
      },
    ];
    const { fileIds } = await serializeContent(ctx, component, content);
    expect(fileIds).toBeUndefined();
  });

  test("tool-approval-request is preserved after serialization", async () => {
    const approvalRequest = {
      type: "tool-approval-request" as const,
      approvalId: "approval-123",
      toolCallId: "tool-call-456",
    };
    const { content } = await serializeContent(
      {} as ActionCtx,
      {} as AgentComponent,
      [approvalRequest],
    );
    expect(content).toHaveLength(1);
    expect((content as unknown[])[0]).toMatchObject(approvalRequest);
    expect(toModelMessageContent(content)).toMatchObject([approvalRequest]);
  });

  test("tool-approval-response with approved: true is preserved", async () => {
    const approvalResponse = {
      type: "tool-approval-response" as const,
      approvalId: "approval-123",
      approved: true,
      reason: "User approved",
    };
    const { content } = await serializeContent(
      {} as ActionCtx,
      {} as AgentComponent,
      [approvalResponse],
    );
    expect(content).toHaveLength(1);
    expect((content as unknown[])[0]).toMatchObject(approvalResponse);
  });

  test("tool-approval-response with approved: false is preserved", async () => {
    const approvalResponse = {
      type: "tool-approval-response" as const,
      approvalId: "approval-123",
      approved: false,
      reason: "User denied",
      providerExecuted: false,
    };
    const { content } = await serializeContent(
      {} as ActionCtx,
      {} as AgentComponent,
      [approvalResponse],
    );
    expect(content).toHaveLength(1);
    expect((content as unknown[])[0]).toMatchObject(approvalResponse);
  });

  test("stored reasoning-file URLs survive serialization", async () => {
    const reasoningFile: SerializedContent = [
      {
        type: "reasoning-file",
        url: "https://example.com/reasoning",
        mediaType: "text/plain",
      },
    ];
    const { content } = await serializeContent(
      {} as ActionCtx,
      {} as AgentComponent,
      reasoningFile,
    );
    expect(content).toEqual(reasoningFile);
  });

  describe("serializeResponseMessages", () => {
    const ctx = {
      runAction: async () => undefined,
      runMutation: async () => undefined,
      storage: {
        store: async () => "storageId",
        getUrl: async () => "https://example.com/file",
        delete: async () => undefined,
      },
    } as unknown as ActionCtx;
    const component = api as unknown as AgentComponent;

    const step0Messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "search",
            input: {},
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "search",
            output: { type: "text", value: "ok" },
          },
        ],
      },
    ];
    const step1Messages: ModelMessage[] = [
      { role: "assistant", content: [{ type: "text", text: "thinking" }] },
    ];
    const step2Messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "c2",
            toolName: "search",
            input: {},
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "c2",
            toolName: "search",
            output: { type: "text", value: "done" },
          },
        ],
      },
    ];

    const makeStep = (messages: ModelMessage[]): StepResult<ToolSet> =>
      ({
        content: [],
        text: "",
        reasoning: [],
        reasoningText: undefined,
        files: [],
        sources: [],
        toolCalls: [],
        staticToolCalls: [],
        dynamicToolCalls: [],
        toolResults: [],
        staticToolResults: [],
        dynamicToolResults: [],
        finishReason: "stop",
        rawFinishReason: undefined,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: undefined,
        request: {},
        response: {
          id: "resp",
          timestamp: new Date(),
          modelId: "test",
          messages,
        },
        providerMetadata: undefined,
      }) as unknown as StepResult<ToolSet>;

    const contentTypes = (msg: { content: unknown }): string[] => {
      const c = msg.content;
      if (!Array.isArray(c)) return ["text"];
      return c.map((p: { type?: string }) => p.type ?? "?");
    };

    test("explicitly provided empty response messages stay empty", async () => {
      const res = await serializeResponseMessages(
        ctx,
        component,
        makeStep([]),
        undefined,
        [],
      );
      expect(res.messages).toEqual([]);
    });

    test("serializes all response messages for a step", async () => {
      const res = await serializeResponseMessages(
        ctx,
        component,
        makeStep(step0Messages),
        undefined,
        step0Messages,
      );
      expect(res.messages).toHaveLength(2);
      expect(res.messages[0].message.role).toBe("assistant");
      expect(contentTypes(res.messages[0].message)).toEqual(["tool-call"]);
      expect(res.messages[1].message.role).toBe("tool");
      expect(contentTypes(res.messages[1].message)).toEqual(["tool-result"]);
    });

    test("serializes the text response from a later step", async () => {
      const res = await serializeResponseMessages(
        ctx,
        component,
        makeStep(step1Messages),
        undefined,
        step1Messages,
      );
      expect(res.messages).toHaveLength(1);
      expect(res.messages[0].message.role).toBe("assistant");
      expect(contentTypes(res.messages[0].message)).toEqual(["text"]);
    });

    test("persists the model that generated an SDK 7 step over the fallback", async () => {
      const routedModel = mockModel({
        provider: "routed-provider",
        modelId: "routed-model",
      });
      const step = {
        ...makeStep(step1Messages),
        model: routedModel,
      } as StepResult<ToolSet>;

      const res = await serializeResponseMessages(
        ctx,
        component,
        step,
        { provider: "fallback-provider", model: "fallback-model" },
        step1Messages,
      );

      expect(res.messages[0]).toMatchObject({
        model: "routed-model",
        provider: "routed-provider",
      });
    });

    test("serializes a tool-call and tool-result from the same step", async () => {
      const res = await serializeResponseMessages(
        ctx,
        component,
        makeStep(step2Messages),
        undefined,
        step2Messages,
      );
      expect(res.messages).toHaveLength(2);
      expect(res.messages[0].message.role).toBe("assistant");
      expect(contentTypes(res.messages[0].message)).toEqual(["tool-call"]);
      expect(res.messages[1].message.role).toBe("tool");
      expect(contentTypes(res.messages[1].message)).toEqual(["tool-result"]);
    });

    test("preserves text, a tool call, and its result from one step", async () => {
      const stepMessages: ModelMessage[] = [
        {
          role: "assistant",
          content: [{ type: "text", text: "Let me check..." }],
        },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "c3",
              toolName: "search",
              input: {},
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "c3",
              toolName: "search",
              output: { type: "text", value: "done" },
            },
          ],
        },
      ];
      const res = await serializeResponseMessages(
        ctx,
        component,
        makeStep(stepMessages),
        undefined,
        stepMessages,
      );
      expect(res.messages).toHaveLength(3);
      expect(res.messages[0].message.role).toBe("assistant");
      expect(contentTypes(res.messages[0].message)).toEqual(["text"]);
      expect(res.messages[1].message.role).toBe("assistant");
      expect(contentTypes(res.messages[1].message)).toEqual(["tool-call"]);
      expect(res.messages[2].message.role).toBe("tool");
      expect(contentTypes(res.messages[2].message)).toEqual(["tool-result"]);
    });

    test("validates step metadata before materializing response files", async () => {
      let stores = 0;
      const storageCtx = {
        ...ctx,
        storage: {
          ...ctx.storage,
          store: async () => {
            stores++;
            return "storageId";
          },
        },
      } as unknown as ActionCtx;
      const messages: ModelMessage[] = [
        {
          role: "assistant",
          content: [
            {
              type: "file",
              data: new Uint8Array(65 * 1024),
              mediaType: "application/octet-stream",
            },
          ],
        },
      ];
      const step = {
        ...makeStep(messages),
        finishReason: "invalid-finish-reason",
      } as unknown as StepResult<ToolSet>;

      await expect(
        serializeResponseMessages(
          storageCtx,
          component,
          step,
          undefined,
          messages,
        ),
      ).rejects.toThrow();
      expect(stores).toBe(0);
    });
  });

  describe("autoDenyUnresolvedApprovals", () => {
    test("returns messages unchanged when no unresolved approvals", () => {
      const messages = [
        { role: "user" as const, content: "hello" },
        {
          role: "assistant" as const,
          content: [
            { type: "tool-call", toolCallId: "tc1", toolName: "a", input: {} },
            {
              type: "tool-approval-request",
              approvalId: "ap1",
              toolCallId: "tc1",
            },
          ],
        },
        {
          role: "tool" as const,
          content: [
            {
              type: "tool-approval-response",
              approvalId: "ap1",
              approved: true,
            },
          ],
        },
      ] as any;

      const result = autoDenyUnresolvedApprovals(messages);
      expect(result).toBe(messages); // same reference, no changes
    });

    test("injects synthetic denial for a single unresolved approval", () => {
      const messages = [
        { role: "user" as const, content: "hello" },
        {
          role: "assistant" as const,
          content: [
            { type: "tool-call", toolCallId: "tc1", toolName: "a", input: {} },
            {
              type: "tool-approval-request",
              approvalId: "ap1",
              toolCallId: "tc1",
            },
          ],
        },
        { role: "user" as const, content: "new message" },
      ] as any;

      const result = autoDenyUnresolvedApprovals(messages);
      expect(result).toHaveLength(4); // original 3 + 1 synthetic tool message
      // Synthetic denial should be inserted right after the assistant message (index 1)
      expect(result[2].role).toBe("tool");
      const denialContent = result[2].content as any[];
      expect(denialContent).toHaveLength(1);
      expect(denialContent[0].type).toBe("tool-approval-response");
      expect(denialContent[0].approvalId).toBe("ap1");
      expect(denialContent[0].approved).toBe(false);
      expect(denialContent[0].reason).toBe(
        "auto-denied: new generation started",
      );
      // The new user message should follow
      expect(result[3].role).toBe("user");
      expect(result[3].content).toBe("new message");
    });

    test("groups multiple unresolved approvals from the same step into a single synthetic message", () => {
      const messages = [
        {
          role: "assistant" as const,
          content: [
            { type: "tool-call", toolCallId: "tc1", toolName: "a", input: {} },
            { type: "tool-call", toolCallId: "tc2", toolName: "b", input: {} },
            {
              type: "tool-approval-request",
              approvalId: "ap1",
              toolCallId: "tc1",
            },
            {
              type: "tool-approval-request",
              approvalId: "ap2",
              toolCallId: "tc2",
            },
          ],
        },
      ] as any;

      const result = autoDenyUnresolvedApprovals(messages);
      expect(result).toHaveLength(2); // assistant + 1 synthetic tool message
      expect(result[1].role).toBe("tool");
      const denialContent = result[1].content as any[];
      expect(denialContent).toHaveLength(2);
      expect(denialContent[0].approvalId).toBe("ap1");
      expect(denialContent[0].approved).toBe(false);
      expect(denialContent[1].approvalId).toBe("ap2");
      expect(denialContent[1].approved).toBe(false);
    });

    test("only auto-denies unresolved approvals, leaves resolved ones alone", () => {
      const messages = [
        {
          role: "assistant" as const,
          content: [
            { type: "tool-call", toolCallId: "tc1", toolName: "a", input: {} },
            { type: "tool-call", toolCallId: "tc2", toolName: "b", input: {} },
            {
              type: "tool-approval-request",
              approvalId: "ap1",
              toolCallId: "tc1",
            },
            {
              type: "tool-approval-request",
              approvalId: "ap2",
              toolCallId: "tc2",
            },
          ],
        },
        {
          role: "tool" as const,
          content: [
            {
              type: "tool-approval-response",
              approvalId: "ap1",
              approved: true,
            },
          ],
        },
        { role: "user" as const, content: "next question" },
      ] as any;

      const result = autoDenyUnresolvedApprovals(messages);
      // Should inject a denial for ap2 (unresolved) after the assistant message
      expect(result).toHaveLength(4); // assistant + existing tool + synthetic denial + user
      // The synthetic denial is inserted after the assistant (index 0)
      expect(result[0].role).toBe("assistant");
      expect(result[1].role).toBe("tool"); // synthetic denial for ap2
      const denialContent = result[1].content as any[];
      expect(denialContent).toHaveLength(1);
      expect(denialContent[0].approvalId).toBe("ap2");
      expect(denialContent[0].approved).toBe(false);
      // Original tool message (ap1 response) follows
      expect(result[2].role).toBe("tool");
      const originalToolContent = result[2].content as any[];
      expect(originalToolContent[0].approvalId).toBe("ap1");
      expect(originalToolContent[0].approved).toBe(true);
      // User message last
      expect(result[3].role).toBe("user");
    });

    test("emits console.warn for each auto-denied approval", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const messages = [
        {
          role: "assistant" as const,
          content: [
            { type: "tool-call", toolCallId: "tc1", toolName: "a", input: {} },
            { type: "tool-call", toolCallId: "tc2", toolName: "b", input: {} },
            {
              type: "tool-approval-request",
              approvalId: "ap1",
              toolCallId: "tc1",
            },
            {
              type: "tool-approval-request",
              approvalId: "ap2",
              toolCallId: "tc2",
            },
          ],
        },
      ] as any;

      autoDenyUnresolvedApprovals(messages);

      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("ap1"));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("ap2"));
      warnSpy.mockRestore();
    });
  });
});
