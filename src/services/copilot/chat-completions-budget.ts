import type {
  ChatCompletionsPayload,
  ContentPart,
  TextPart,
} from "~/lib/types/chat-completions"

import { HTTPError } from "~/lib/http/error"

import { OMITTED_HISTORY_IMAGE_TEXT } from "./responses-image-budget"

// GitHub Copilot /chat/completions ingress rejects HTTP bodies above 5 MiB
// (5,242,880 bytes) with HTTP 413 Request Entity Too Large. Leave headroom
// below the hard cliff so serialized JSON stays safely accepted.
export const COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES = 5_000_000

const formatMiB = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(2)

const countImageParts = (payload: ChatCompletionsPayload): number => {
  let count = 0
  for (const message of payload.messages) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part.type === "image_url") count += 1
    }
  }
  return count
}

const hasImagePart = (payload: ChatCompletionsPayload): boolean =>
  payload.messages.some(
    (message) =>
      Array.isArray(message.content)
      && message.content.some((part) => part.type === "image_url"),
  )

const getProtectedStartIndex = (
  messages: ChatCompletionsPayload["messages"],
): number => {
  const lastAssistantIndex = messages.findLastIndex(
    (message) => message.role === "assistant",
  )
  const hasPostAssistantTool =
    lastAssistantIndex >= 0
    && messages
      .slice(lastAssistantIndex + 1)
      .some((message) => message.role === "tool")
  if (hasPostAssistantTool) {
    return lastAssistantIndex + 1
  }

  const lastUserIndex = messages.findLastIndex(
    (message) => message.role === "user",
  )
  return Math.max(lastAssistantIndex + 1, lastUserIndex)
}

/** Copy-on-write byte and image-count budget projection for Copilot /chat/completions. */
export const budgetCopilotChatCompletionsPayload = (
  payload: ChatCompletionsPayload,
  options:
    | number
    | {
        maxRequestBytes?: number
        maxPromptImages?: number
      } = COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
): {
  payload: ChatCompletionsPayload
  body: string
  omitted: number
  bodyBytes: number
} => {
  const normalized =
    typeof options === "number" ? { maxRequestBytes: options } : options
  const maxRequestBytes =
    normalized.maxRequestBytes ?? COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES
  const rawMaxImages = normalized.maxPromptImages
  const maxPromptImages =
    typeof rawMaxImages === "number" && rawMaxImages > 0 ?
      rawMaxImages
    : undefined

  const initialBody = JSON.stringify(payload)
  const initialBytes = Buffer.byteLength(initialBody, "utf8")
  const initialImages = countImageParts(payload)
  const withinImageLimit =
    maxPromptImages === undefined || initialImages <= maxPromptImages
  if (initialBytes <= maxRequestBytes && withinImageLimit) {
    return {
      payload,
      body: initialBody,
      omitted: 0,
      bodyBytes: initialBytes,
    }
  }

  const protectedStart = getProtectedStartIndex(payload.messages)
  let estimatedBytes = initialBytes
  let remainingImages = initialImages
  let omitted = 0

  const projectedMessages = payload.messages.map((message, messageIndex) => {
    if (
      messageIndex >= protectedStart
      || (estimatedBytes <= maxRequestBytes
        && (maxPromptImages === undefined
          || remainingImages <= maxPromptImages))
      || !Array.isArray(message.content)
    ) {
      return message
    }

    let messageChanged = false
    const nextContent: Array<ContentPart> = message.content.map((part) => {
      const overImageLimit =
        maxPromptImages !== undefined && remainingImages > maxPromptImages
      if (
        part.type !== "image_url"
        || (estimatedBytes <= maxRequestBytes && !overImageLimit)
      ) {
        return part
      }

      const replacement: TextPart = {
        type: "text",
        text: OMITTED_HISTORY_IMAGE_TEXT,
        ...(part.cache_control ? { cache_control: part.cache_control } : {}),
      }
      const savedBytes =
        Buffer.byteLength(JSON.stringify(part), "utf8")
        - Buffer.byteLength(JSON.stringify(replacement), "utf8")
      if (savedBytes <= 0 && !overImageLimit) {
        return part
      }

      estimatedBytes -= Math.max(0, savedBytes)
      remainingImages -= 1
      omitted += 1
      messageChanged = true
      return replacement
    })

    return messageChanged ? { ...message, content: nextContent } : message
  })

  const projectedPayload =
    omitted > 0 ? { ...payload, messages: projectedMessages } : payload
  const projectedBody =
    omitted > 0 ? JSON.stringify(projectedPayload) : initialBody
  const finalBytes = Buffer.byteLength(projectedBody, "utf8")

  if (maxPromptImages !== undefined && remainingImages > maxPromptImages) {
    const omittedSuffix =
      omitted > 0 ? ` even after omitting ${omitted} historical image(s)` : ""
    const message = `The current turn contains more than ${maxPromptImages} images (${remainingImages})${omittedSuffix}. No current-turn images were discarded. Reduce the current image input or explicitly start a clean handoff.`
    throw new HTTPError(
      message,
      Response.json(
        {
          error: {
            code: "current_turn_image_limit_exceeded",
            type: "invalid_request_error",
            message,
          },
        },
        { status: 400 },
      ),
    )
  }

  if (finalBytes <= maxRequestBytes) {
    return {
      payload: projectedPayload,
      body: projectedBody,
      omitted,
      bodyBytes: finalBytes,
    }
  }

  const sizeMiB = formatMiB(finalBytes)
  const limitMiB = formatMiB(maxRequestBytes)
  if (hasImagePart(projectedPayload)) {
    const omittedSuffix =
      omitted > 0 ? ` even after omitting ${omitted} historical image(s)` : ""
    const message = `The current turn exceeds the ${limitMiB} MiB GitHub Copilot /chat/completions request limit (${sizeMiB} MiB)${omittedSuffix}. No current-turn images were discarded. Reduce or compress images in the current turn, or switch to a Responses-native model.`
    throw new HTTPError(
      message,
      Response.json(
        {
          error: {
            code: "current_turn_payload_too_large",
            type: "invalid_request_error",
            message,
          },
        },
        { status: 400 },
      ),
    )
  }

  const message = `The request exceeds the ${limitMiB} MiB GitHub Copilot /chat/completions request limit (${sizeMiB} MiB). Compact the conversation or start a new thread.`
  throw new HTTPError(
    message,
    Response.json(
      {
        error: {
          code: "context_length_exceeded",
          type: "invalid_request_error",
          message,
        },
      },
      { status: 400 },
    ),
  )
}
