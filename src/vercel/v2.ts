import { modelMessageSchema, type JSONValue, type ModelMessage } from "ai";
import { validate } from "convex-helpers/validators";
import type { ModelInputMessage } from "../index.js";
import { vToolResultOutput, type Message } from "../validators.js";

type StoredContentPart = Exclude<Message["content"], string>[number];
type StoredToolResultOutput = NonNullable<
  Extract<StoredContentPart, { type: "tool-result" }>["output"]
>;
type StoredProviderReference = {
  type: "reference";
  reference: Record<string, string>;
};
type Metadata = {
  providerOptions?: Record<string, Record<string, unknown>>;
  providerMetadata?: Record<string, Record<string, unknown>>;
};

/**
 * Convert a v2 Generation's canonical stored Messages to AI SDK 7 model
 * messages. This is intentionally a one-way compatibility boundary: it
 * reads the durable Message formats written by Agent v1/v6 and v2, but does
 * not retain the v1 execution or UI runtime.
 */
export function toModelMessages(messages: ModelInputMessage[]): ModelMessage[] {
  const converted = messages.flatMap(({ message }) =>
    message === null ? [] : [toModelMessage(message)],
  );
  // Stored V1 result payloads include legacy `any` fields. Validate the
  // complete converted prompt here—before a model action crosses its provider
  // boundary—so malformed historical data is a known input failure, never an
  // ambiguous provider outcome.
  // `parse` is deliberately validation-only. AI SDK's schema omits some
  // provider-owned approval fields that are still valid ModelMessage data;
  // returning its parsed value would silently lose those fields.
  converted.forEach((message) => modelMessageSchema.parse(message));
  return converted;
}

function toModelMessage(message: Message): ModelMessage {
  return {
    role: message.role,
    content:
      typeof message.content === "string"
        ? message.content
        : message.content.flatMap(toModelContentPart),
    ...(message.providerOptions
      ? { providerOptions: message.providerOptions }
      : {}),
  } as ModelMessage;
}

function toModelContentPart(part: StoredContentPart): unknown[] {
  const metadata = metadataFor(part);
  switch (part.type) {
    case "text":
      return [{ type: "text", text: part.text, ...metadata }];
    case "image":
      return [
        {
          type: "image",
          image: isStoredProviderReference(part.image)
            ? part.image.reference
            : toModelDataOrUrl(part.image),
          mediaType: mediaType(part),
          ...metadata,
        },
      ];
    case "file":
      return [
        {
          type: "file",
          data: isStoredProviderReference(part.data)
            ? { type: "reference", reference: part.data.reference }
            : toModelDataOrUrl(part.data),
          filename: part.filename,
          // AI SDK 7 requires a media type for file parts. A persisted V1
          // file without one is still opaque binary data, not text or an
          // image, so preserve it with the standard unknown-binary type.
          mediaType: mediaType(part) ?? "application/octet-stream",
          ...metadata,
        },
      ];
    case "tool-call":
      return [
        {
          type: "tool-call",
          input: part.input ?? part.args ?? {},
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          providerExecuted: part.providerExecuted,
          ...metadata,
        },
      ];
    case "tool-result":
      return [toModelToolResult(part, metadata)];
    case "reasoning":
      return [{ type: "reasoning", text: part.text, ...metadata }];
    case "reasoning-file":
      return [
        {
          type: "reasoning-file",
          data: toModelReasoningFile(part),
          mediaType: part.mediaType,
          ...metadata,
        },
      ];
    case "custom":
      return [{ type: "custom", kind: part.kind, ...metadata }];
    case "redacted-reasoning":
      return [
        {
          type: "reasoning",
          text: "",
          ...metadata,
          providerOptions: redactedReasoningOptions(
            metadata.providerOptions,
            part.data,
          ),
        },
      ];
    case "source":
      // Sources are UI citation metadata. They have no ModelMessage
      // representation in AI SDK 7, so do not leak the stored UI shape into
      // a provider prompt.
      return [];
    case "tool-approval-request":
      return [
        {
          type: "tool-approval-request",
          approvalId: part.approvalId,
          toolCallId: part.toolCallId,
          isAutomatic: part.isAutomatic,
          signature: part.signature,
          ...metadata,
        },
      ];
    case "tool-approval-response":
      return [
        {
          type: "tool-approval-response",
          approvalId: part.approvalId,
          approved: part.approved,
          reason: part.reason,
          providerExecuted: part.providerExecuted,
          ...metadata,
        },
      ];
  }
}

function toModelToolResult(
  part: Extract<StoredContentPart, { type: "tool-result" }>,
  metadata: Metadata,
) {
  const output =
    part.output === undefined
      ? legacyToolOutput(part.result, part.isError)
      : normalizedToolOutput(part.output, part.isError);
  return {
    type: "tool-result",
    output,
    toolCallId: part.toolCallId,
    toolName: part.toolName,
    ...metadata,
  };
}

function normalizedToolOutput(
  output: NonNullable<
    Extract<StoredContentPart, { type: "tool-result" }>["output"]
  >,
  isError: boolean | undefined,
) {
  const converted = toModelToolOutput(output);
  if (!isError) return converted;
  if (converted.type === "text") {
    return { type: "error-text" as const, value: converted.value };
  }
  if (converted.type === "json") {
    return { type: "error-json" as const, value: converted.value };
  }
  return converted;
}

function legacyToolOutput(result: unknown, isError: boolean | undefined) {
  // Some persisted v1 rows predate the `output` field but already stored its
  // normalized value in `result`. Preserve that wire shape rather than
  // wrapping it as arbitrary JSON.
  if (validate(vToolResultOutput, result)) {
    return normalizedToolOutput(result as StoredToolResultOutput, isError);
  }
  if (typeof result === "string") {
    return isError
      ? { type: "error-text" as const, value: result }
      : { type: "text" as const, value: result };
  }
  return isError
    ? { type: "error-json" as const, value: (result ?? null) as JSONValue }
    : { type: "json" as const, value: (result ?? null) as JSONValue };
}

function toModelToolOutput(output: StoredToolResultOutput) {
  if (output.type !== "content") return output;
  return {
    type: "content" as const,
    value: output.value.map(toModelToolOutputContentPart),
  };
}

function toModelToolOutputContentPart(
  part: Extract<
    NonNullable<Extract<StoredContentPart, { type: "tool-result" }>["output"]>,
    { type: "content" }
  >["value"][number],
): unknown {
  if (part.type === "file") {
    return {
      ...part,
      data:
        part.data.type === "url"
          ? { type: "url", url: new URL(part.data.url) }
          : part.data,
    };
  }
  switch (part.type) {
    case "media":
      return {
        type: "file",
        data: { type: "data", data: part.data },
        mediaType: part.mediaType,
      };
    case "file-data":
      return {
        type: "file",
        data: { type: "data", data: part.data },
        mediaType: part.mediaType,
        ...(part.filename === undefined ? {} : { filename: part.filename }),
        ...(part.providerOptions === undefined
          ? {}
          : { providerOptions: part.providerOptions }),
      };
    case "file-url":
      return {
        type: "file",
        data: { type: "url", url: new URL(part.url) },
        mediaType: part.mediaType ?? "application/octet-stream",
        ...(part.providerOptions === undefined
          ? {}
          : { providerOptions: part.providerOptions }),
      };
    case "file-id":
    case "image-file-id":
      if (typeof part.fileId === "string") return part;
      return {
        type: "file",
        data: { type: "reference", reference: part.fileId },
        mediaType:
          part.type === "image-file-id" ? "image" : "application/octet-stream",
        ...(part.providerOptions === undefined
          ? {}
          : { providerOptions: part.providerOptions }),
      };
    case "file-reference":
    case "image-file-reference":
      return {
        type: "file",
        data: { type: "reference", reference: part.providerReference },
        mediaType:
          part.type === "image-file-reference"
            ? "image"
            : "application/octet-stream",
        ...(part.providerOptions === undefined
          ? {}
          : { providerOptions: part.providerOptions }),
      };
    case "image-data":
      return {
        type: "file",
        data: { type: "data", data: part.data },
        mediaType: part.mediaType,
        ...(part.providerOptions === undefined
          ? {}
          : { providerOptions: part.providerOptions }),
      };
    case "image-url":
      return {
        type: "file",
        data: { type: "url", url: new URL(part.url) },
        mediaType: "image",
        ...(part.providerOptions === undefined
          ? {}
          : { providerOptions: part.providerOptions }),
      };
    default:
      return part;
  }
}

function toModelReasoningFile(
  part: Extract<StoredContentPart, { type: "reasoning-file" }>,
) {
  if (part.url !== undefined) return { type: "url", url: new URL(part.url) };
  if (part.data !== undefined) return { type: "data", data: part.data };
  throw new Error("Persisted reasoning-file requires data or url");
}

function toModelDataOrUrl(value: string | ArrayBuffer) {
  if (typeof value === "string" && /^(https?):\/\//.test(value)) {
    return new URL(value);
  }
  return value;
}

function mediaType(part: { mediaType?: string; mimeType?: string }) {
  return part.mediaType ?? part.mimeType;
}

function metadataFor(part: StoredContentPart): Metadata {
  return {
    ...(part.providerOptions === undefined
      ? {}
      : { providerOptions: part.providerOptions }),
    ...("providerMetadata" in part && part.providerMetadata !== undefined
      ? { providerMetadata: part.providerMetadata }
      : {}),
  };
}

function redactedReasoningOptions(
  providerOptions: Metadata["providerOptions"],
  data: string,
) {
  if (!providerOptions) return undefined;
  return Object.fromEntries(
    Object.entries(providerOptions).map(([provider, options]) => [
      provider,
      { ...options, redactedData: data },
    ]),
  );
}

function isStoredProviderReference(
  value: unknown,
): value is StoredProviderReference {
  return (
    isRecord(value) &&
    value.type === "reference" &&
    isRecord(value.reference) &&
    Object.values(value.reference).every((entry) => typeof entry === "string")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
