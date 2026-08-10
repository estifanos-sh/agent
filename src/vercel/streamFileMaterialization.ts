import type { UIMessageChunk } from "ai";
import { convertUint8ArrayToBase64 } from "@ai-sdk/provider-utils";
import type { ActionCtx, AgentComponent } from "./client/types.js";
import {
  decodeInlineFileData,
  MAX_FILE_SIZE,
  storeFile,
} from "./client/files.js";

export async function materializeUIMessageChunkFiles(
  ctx: ActionCtx,
  component: AgentComponent,
  parts: readonly UIMessageChunk[],
): Promise<{
  parts: UIMessageChunk[];
  fileRefs: Array<{ url: string; fileId: string }>;
}> {
  const materialized: UIMessageChunk[] = [];
  const aliasesByInlineData = new Map<
    string,
    { url: string; fileId: string }
  >();
  const fileRefs = new Map<string, { url: string; fileId: string }>();

  const storeInline = async (
    data: ArrayBuffer,
    aliasKey: string,
    mediaType: string,
    filename?: string,
  ) => {
    let alias = aliasesByInlineData.get(aliasKey);
    if (!alias) {
      const { file } = await storeFile(
        ctx,
        component,
        new Blob([data], { type: mediaType }),
        filename === undefined ? {} : { filename },
      );
      alias = { url: file.url, fileId: file.fileId };
      aliasesByInlineData.set(aliasKey, alias);
    }
    fileRefs.set(`${alias.url}\0${alias.fileId}`, alias);
    return alias;
  };

  for (const part of parts) {
    if (part.type === "tool-output-available") {
      const output = part.output;
      if (
        isRecord(output) &&
        output.type === "content" &&
        Array.isArray(output.value)
      ) {
        let hasCanonicalFile = false;
        const value = [];
        for (const outputPart of output.value) {
          if (
            !isRecord(outputPart) ||
            outputPart.type !== "file" ||
            !isRecord(outputPart.data)
          ) {
            value.push(outputPart);
            continue;
          }
          hasCanonicalFile = true;
          const normalized = normalizeToolFileData(outputPart.data);
          const cloned = {
            ...outputPart,
            data: normalized?.stored ?? { ...outputPart.data },
          };
          const inline = normalized?.inline;
          if (inline && inline.data.byteLength > MAX_FILE_SIZE) {
            const mediaType =
              typeof outputPart.mediaType === "string"
                ? outputPart.mediaType
                : inline.mediaType || "application/octet-stream";
            const filename =
              typeof outputPart.filename === "string"
                ? outputPart.filename
                : undefined;
            const alias = await storeInline(
              inline.data,
              `${mediaType}\0${filename ?? ""}\0${inline.aliasKey}`,
              mediaType,
              filename,
            );
            cloned.data = { type: "url", url: alias.url };
          }
          value.push(cloned);
        }
        if (hasCanonicalFile) {
          materialized.push({
            ...part,
            output: { ...output, value },
          } as UIMessageChunk);
          continue;
        }
      }
    }
    if (
      (part.type !== "file" && part.type !== "reasoning-file") ||
      !part.url.startsWith("data:")
    ) {
      materialized.push(part);
      continue;
    }

    const decoded = decodeInlineFileData(part.url);
    if (!decoded || decoded.data.byteLength <= MAX_FILE_SIZE) {
      materialized.push(part);
      continue;
    }

    const mediaType =
      part.mediaType || decoded.mediaType || "application/octet-stream";
    const filename =
      "filename" in part && typeof part.filename === "string"
        ? part.filename
        : undefined;
    const alias = await storeInline(
      decoded.data,
      `${mediaType}\0${filename ?? ""}\0data:${part.url}`,
      mediaType,
      filename,
    );
    materialized.push({ ...part, url: alias.url });
  }

  return { parts: materialized, fileRefs: [...fileRefs.values()] };
}

function normalizeToolFileData(data: Record<string, unknown>):
  | {
      stored: Record<string, unknown>;
      inline?: { data: ArrayBuffer; mediaType?: string; aliasKey: string };
    }
  | undefined {
  if (data.type === "text" && typeof data.text === "string") {
    const bytes = new TextEncoder().encode(data.text);
    return {
      stored: { type: "text", text: data.text },
      inline: {
        data: toArrayBuffer(bytes),
        mediaType: "text/plain",
        aliasKey: `text:${data.text}`,
      },
    };
  }
  if (data.type === "url") {
    if (typeof data.url !== "string" && !(data.url instanceof URL)) {
      return undefined;
    }
    const url = data.url.toString();
    const decoded = url.startsWith("data:")
      ? decodeInlineFileData(url)
      : undefined;
    return {
      stored: { type: "url", url },
      ...(decoded
        ? { inline: { ...decoded, aliasKey: bytesAlias(decoded.data) } }
        : {}),
    };
  }
  if (data.type === "reference") {
    return { stored: { ...data } };
  }
  if (data.type !== "data") return undefined;
  let buffer: ArrayBuffer | undefined;
  let aliasKey: string | undefined;
  if (typeof data.data === "string") {
    const decoded = decodeInlineFileData(data.data);
    buffer = decoded?.data;
    aliasKey = buffer ? bytesAlias(buffer) : undefined;
  } else if (data.data instanceof ArrayBuffer) {
    buffer = data.data.slice(0);
    aliasKey = bytesAlias(buffer);
  } else if (data.data instanceof Uint8Array) {
    buffer = toArrayBuffer(data.data);
    aliasKey = bytesAlias(buffer);
  }
  if (!buffer || !aliasKey) return undefined;
  return {
    stored: { type: "data", data: buffer },
    inline: { data: buffer, aliasKey },
  };
}

function bytesAlias(data: ArrayBuffer) {
  return `bytes:${convertUint8ArrayToBase64(new Uint8Array(data))}`;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
