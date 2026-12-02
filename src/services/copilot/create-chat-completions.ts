import consola from "consola"
import { events } from "fetch-event-stream"

import type { CompactType } from "~/lib/http/compact"
import type { SubagentMarker } from "~/lib/http/subagent"
import type {
  ChatCompletionResponse,
  ChatCompletionsPayload,
  Message,
} from "~/lib/types/chat-completions"

import {
  copilotBaseUrl,
  copilotHeaders,
  prepareForCompact,
  prepareInteractionHeaders,
} from "~/lib/providers/api-config"
import { getUpstreamTransportConfig } from "~/lib/config"
import { logCopilotRateLimits } from "~/lib/providers/copilot-rate-limit"
import { HTTPError } from "~/lib/http/error"
import { setPluginRequestActualModel } from "~/lib/http/request-context"
import { state } from "~/lib/state"
import { fetchUpstreamWithLifecycle } from "~/services/upstream-http"
import {
  budgetCopilotChatCompletionsPayload,
  COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
} from "./chat-completions-budget"

const isGeminiChatModel = (model: string): boolean =>
  /^gemini-/i.test(model.trim())

const hasNonEmptyAssistantContent = (content: Message["content"]): boolean => {
  if (typeof content === "string") {
    return content.trim().length > 0
  }
  if (Array.isArray(content)) {
    return content.some((part) =>
      part.type === "text" ? part.text.trim().length > 0 : true,
    )
  }
  return false
}

/**
 * GitHub Copilot's Gemini /chat/completions backend silently drops `content`
 * on assistant messages that also carry `tool_calls`, causing Gemini to forget
 * commentary it just emitted and repeat the same answer across tool steps.
 * Splitting mixed assistant turns into a text-only assistant message followed
 * by the reasoning_opaque + tool_calls assistant message preserves both text
 * visibility and tool-call thought signatures.
 */
export const normalizeCopilotGeminiAssistantMessages = (
  payload: ChatCompletionsPayload,
): ChatCompletionsPayload => {
  if (!isGeminiChatModel(payload.model)) {
    return payload
  }

  let changed = false
  const messages: Array<Message> = []
  for (const message of payload.messages) {
    if (
      message.role === "assistant"
      && Array.isArray(message.tool_calls)
      && message.tool_calls.length > 0
      && hasNonEmptyAssistantContent(message.content)
    ) {
      changed = true
      messages.push(
        {
          role: "assistant",
          content: message.content,
        },
        {
          ...message,
          content: null,
        },
      )
    } else {
      messages.push(message)
    }
  }
  return changed ? { ...payload, messages } : payload
}

export const createChatCompletions = async (
  payload: ChatCompletionsPayload,
  options: {
    clientSignal?: AbortSignal
    subagentMarker?: SubagentMarker | null
    requestId: string
    sessionId?: string
    compactType?: CompactType
  },
) => {
  if (!state.copilotToken) throw new Error("Copilot token not found")

  payload = normalizeCopilotGeminiAssistantMessages(payload)
  const budgeted = budgetCopilotChatCompletionsPayload(payload, {
    maxRequestBytes: COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
    maxPromptImages: 50,
  })
  payload = budgeted.payload
  if (budgeted.omitted > 0) {
    consola.warn(
      `Omitted ${budgeted.omitted} oldest historical image(s) from this Copilot Chat Completions request to fit the ${COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES}-byte / 50-image limit; original history is unchanged`,
    )
  }

  const enableVision = payload.messages.some(
    (x) =>
      typeof x.content !== "string"
      && x.content?.some((x) => x.type === "image_url"),
  )

  // Agent/user check for x-initiator header
  // Determine if any message is from an agent ("assistant" or "tool")
  // Refactor `isAgentCall` logic to check only the last message in the history rather than any message. This prevents valid user messages from being incorrectly flagged as agent calls due to previous assistant history, ensuring proper credit consumption for multi-turn conversations.
  let isAgentCall = false
  if (payload.messages.length > 0) {
    const lastMessage = payload.messages.at(-1)
    if (lastMessage) {
      isAgentCall = ["assistant", "tool"].includes(lastMessage.role)
    }
  }

  // Build headers and add x-initiator
  const headers: Record<string, string> = {
    ...copilotHeaders(state, options.requestId, enableVision),
    "x-initiator": isAgentCall ? "agent" : "user",
  }

  prepareInteractionHeaders(
    options.sessionId,
    Boolean(options.subagentMarker),
    headers,
  )

  prepareForCompact(headers, options.compactType)

  consola.log(`<-- model: ${payload.model}`)

  const transportConfig = getUpstreamTransportConfig()
  setPluginRequestActualModel(payload.model)
  const response = await fetchUpstreamWithLifecycle(
    `${copilotBaseUrl(state)}/chat/completions`,
    {
      method: "POST",
      headers,
      body: budgeted.body,
    },
    {
      clientSignal: options.clientSignal,
      headersTimeoutMs: transportConfig.headersTimeoutMs,
      streamInactivityTimeoutMs: transportConfig.streamInactivityTimeoutMs,
    },
  )

  logCopilotRateLimits(response.headers)

  if (!response.ok) {
    consola.error("Failed to create chat completions", response)
    throw new HTTPError("Failed to create chat completions", response)
  }

  if (payload.stream) {
    return events(response)
  }

  return (await response.json()) as ChatCompletionResponse
}
