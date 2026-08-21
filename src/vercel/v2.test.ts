import { modelMessageSchema } from "ai";
import { describe, expect, test } from "vitest";
import type { ModelInputMessage } from "../index.js";
import { toModelMessages } from "./v2.js";

function input(message: ModelInputMessage["message"]): ModelInputMessage {
  return {
    id: crypto.randomUUID(),
    order: 0,
    stepOrder: 0,
    message,
    fileIds: [],
  };
}

describe("toModelMessages", () => {
  test("preserves valid empty messages and discards only legacy null rows", () => {
    expect(
      toModelMessages([
        input({ role: "system", content: "" }),
        input({ role: "user", content: "" }),
        input({ role: "assistant", content: "" }),
        input(null),
      ]),
    ).toEqual([
      { role: "system", content: "" },
      { role: "user", content: "" },
      { role: "assistant", content: "" },
    ]);
  });

  test("reads legacy durable parts through the AI SDK 7 boundary", () => {
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const [userMessage, message, legacyToolMessage] = toModelMessages([
      input({
        role: "user",
        content: [{ type: "image", image: bytes, mediaType: "image/png" }],
      }),
      input({
        role: "assistant",
        providerOptions: { anthropic: { cacheControl: "ephemeral" } },
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "weather",
            args: { city: "Paris" },
          },
          {
            type: "reasoning-file",
            url: "https://files.example/reasoning.txt",
            mediaType: "text/plain",
          },
          {
            type: "redacted-reasoning",
            data: "redacted",
            providerOptions: { anthropic: { thinking: "signed" } },
          },
          { type: "custom", kind: "provider-event" },
          {
            type: "source",
            sourceType: "url",
            id: "source-1",
            url: "https://example.com",
          },
          {
            type: "tool-approval-request",
            approvalId: "approval-1",
            toolCallId: "call-1",
            isAutomatic: false,
            signature: "signature",
          },
          {
            type: "file",
            data: { type: "reference", reference: { openai: "file-1" } },
            mediaType: "application/pdf",
          },
          {
            type: "file",
            data: "https://files.example/unknown",
          },
        ],
      }),
      input({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "weather",
            result: { temperature: 22 },
          },
          {
            type: "tool-approval-response",
            approvalId: "approval-1",
            approved: true,
            providerExecuted: true,
          },
        ],
      }),
    ]);

    expect(message).toMatchObject({
      role: "assistant",
      providerOptions: { anthropic: { cacheControl: "ephemeral" } },
    });
    expect(message.content).toContainEqual(
      expect.objectContaining({
        type: "tool-approval-request",
        approvalId: "approval-1",
        isAutomatic: false,
        signature: "signature",
      }),
    );
    expect(message.content).toMatchObject([
      {
        type: "tool-call",
        input: { city: "Paris" },
        toolCallId: "call-1",
      },
      {
        type: "reasoning-file",
        data: {
          type: "url",
          url: new URL("https://files.example/reasoning.txt"),
        },
      },
      {
        type: "reasoning",
        text: "",
        providerOptions: {
          anthropic: { thinking: "signed", redactedData: "redacted" },
        },
      },
      { type: "custom", kind: "provider-event" },
      { type: "tool-approval-request", approvalId: "approval-1" },
      {
        type: "file",
        data: { type: "reference", reference: { openai: "file-1" } },
      },
      {
        type: "file",
        data: new URL("https://files.example/unknown"),
        mediaType: "application/octet-stream",
      },
    ]);
    expect(userMessage).toMatchObject({
      role: "user",
      content: [{ type: "image", image: bytes }],
    });
    expect(legacyToolMessage).toMatchObject({
      role: "tool",
      content: [
        {
          type: "tool-result",
          output: { type: "json", value: { temperature: 22 } },
        },
        { type: "tool-approval-response", approvalId: "approval-1" },
      ],
    });
    expect(legacyToolMessage.content).toContainEqual(
      expect.objectContaining({
        type: "tool-approval-response",
        approvalId: "approval-1",
        providerExecuted: true,
      }),
    );

    const [, toolMessage] = toModelMessages([
      input({
        role: "assistant",
        content: "already covered above",
      }),
      input({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "weather",
            output: {
              type: "content",
              value: [
                {
                  type: "file",
                  data: {
                    type: "url",
                    url: "https://files.example/result.pdf",
                  },
                  mediaType: "application/pdf",
                },
              ],
            },
          },
          {
            type: "tool-approval-response",
            approvalId: "approval-1",
            approved: true,
            providerExecuted: true,
          },
        ],
      }),
    ]);
    expect(toolMessage).toMatchObject({
      role: "tool",
      content: [
        {
          type: "tool-result",
          output: {
            type: "content",
            value: [
              {
                type: "file",
                data: {
                  type: "url",
                  url: new URL("https://files.example/result.pdf"),
                },
              },
            ],
          },
        },
        {
          type: "tool-approval-response",
          approvalId: "approval-1",
          approved: true,
        },
      ],
    });

    for (const modelMessage of toModelMessages([
      input({
        role: "assistant",
        content: [
          {
            type: "source",
            sourceType: "url",
            id: "citation-only",
            url: "https://example.com/citation",
          },
          {
            type: "file",
            data: "https://files.example/unknown",
          },
        ],
      }),
    ])) {
      expect(modelMessageSchema.safeParse(modelMessage).success).toBe(true);
    }

    const [legacyFailure] = toModelMessages([
      input({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-failure",
            toolName: "weather",
            result: "provider unavailable",
            isError: true,
          },
        ],
      }),
    ]);
    expect(legacyFailure).toMatchObject({
      role: "tool",
      content: [
        {
          type: "tool-result",
          output: { type: "error-text", value: "provider unavailable" },
        },
      ],
    });
    expect(modelMessageSchema.safeParse(legacyFailure).success).toBe(true);

    const [normalizedLegacyFailure] = toModelMessages([
      input({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-normalized-failure",
            toolName: "weather",
            output: { type: "json", value: { code: "unavailable" } },
            isError: true,
          },
        ],
      }),
    ]);
    expect(normalizedLegacyFailure).toMatchObject({
      content: [
        {
          type: "tool-result",
          output: { type: "error-json", value: { code: "unavailable" } },
        },
      ],
    });
    expect(modelMessageSchema.safeParse(normalizedLegacyFailure).success).toBe(
      true,
    );

    const [legacyNormalizedResult] = toModelMessages([
      input({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-old-normalized",
            toolName: "weather",
            result: { type: "error-text", value: "old provider error" },
          },
          {
            type: "tool-result",
            toolCallId: "call-old-content",
            toolName: "report",
            result: {
              type: "content",
              value: [
                {
                  type: "file",
                  data: { type: "url", url: "https://files.example/report" },
                  mediaType: "application/pdf",
                },
              ],
            },
          },
        ],
      }),
    ]);
    expect(legacyNormalizedResult).toMatchObject({
      content: [
        {
          type: "tool-result",
          output: { type: "error-text", value: "old provider error" },
        },
        {
          type: "tool-result",
          output: {
            type: "content",
            value: [
              {
                type: "file",
                data: {
                  type: "url",
                  url: new URL("https://files.example/report"),
                },
              },
            ],
          },
        },
      ],
    });
    expect(modelMessageSchema.safeParse(legacyNormalizedResult).success).toBe(
      true,
    );

    const domainResult = {
      type: "text",
      value: "forecast",
      domain: "weather",
    };
    const [domainResultMessage] = toModelMessages([
      input({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-domain-json",
            toolName: "weather",
            result: domainResult,
          },
        ],
      }),
    ]);
    expect(domainResultMessage).toMatchObject({
      content: [
        {
          type: "tool-result",
          output: { type: "json", value: domainResult },
        },
      ],
    });

    expect(() =>
      toModelMessages([
        input({
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call-invalid",
              toolName: "weather",
              result: BigInt(1),
            },
          ],
        }),
      ]),
    ).toThrow();
  });
});
