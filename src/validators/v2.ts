import type { Infer } from "convex/values";
import { vSuccessfulAssistantMessageWithMetadataInternal } from "../validators.js";

/** A model action's complete durable success payload. */
export const vModelCallSuccess =
  vSuccessfulAssistantMessageWithMetadataInternal;
export type ModelCallSuccess = Infer<typeof vModelCallSuccess>;

// The public v2 validator boundary deliberately contains durable
// Message/Thread data and AI SDK prompt-part compatibility. V1 generation
// and stream transport validators remain implementation details.
export {
  type Content,
  type Message,
  type MessageContentParts,
  type MessageDoc,
  type MessageEmbeddings,
  type MessageEmbeddingsWithDimension,
  type MessageStatus,
  type MessageWithMetadata,
  type ProviderMetadata,
  type ProviderOptions,
  type SourcePart,
  type ThreadDoc,
  type Usage,
  vAssistantContent,
  vAssistantMessage,
  vCustomContentPart,
  vContent,
  vEmbeddingsWithMetadata,
  vFilePart,
  vFinishReason,
  vImagePart,
  vLanguageModelCallWarning,
  vMessage,
  vMessageDoc,
  vMessageEmbeddings,
  vMessageEmbeddingsWithDimension,
  vMessageStatus,
  vMessageWithMetadata,
  vPaginationResult,
  vProviderMetadata,
  vProviderOptions,
  vProviderReference,
  vReasoningDetails,
  vReasoningFilePart,
  vReasoningPart,
  vRedactedReasoningPart,
  vRole,
  vSource,
  vSourcePart,
  vSystemMessage,
  vTextPart,
  vThreadDoc,
  vThreadStatus,
  vToolApprovalRequest,
  vToolApprovalResponse,
  vToolCallPart,
  vToolContent,
  vToolMessage,
  vToolResultOutput,
  vToolResultPart,
  vUsage,
  vUserContent,
  vUserMessage,
} from "../validators.js";
