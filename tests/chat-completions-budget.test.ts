import { describe, expect, test } from "bun:test"

import type { ChatCompletionsPayload } from "~/lib/types/chat-completions"

import { HTTPError } from "~/lib/http/error"
import {
  budgetCopilotChatCompletionsPayload,
  COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
} from "~/services/copilot/chat-completions-budget"
import { OMITTED_HISTORY_IMAGE_TEXT } from "~/services/copilot/responses-image-budget"

const makeImage = (label: string, payloadBytes: number) => ({
  type: "image_url" as const,
  image_url: {
    url: `data:image/png;base64,${label}_${"A".repeat(payloadBytes)}`,
  },
})

const countImages = (payload: ChatCompletionsPayload) =>
  JSON.stringify(payload).match(/"type":"image_url"/gu)?.length ?? 0

describe("Copilot Chat Completions request byte budget", () => {
  test("returns under-limit payloads untouched by reference", () => {
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "hi" }, makeImage("small", 128)],
        },
      ],
    }
    const result = budgetCopilotChatCompletionsPayload(payload, 10_000)
    expect(result.payload).toBe(payload)
    expect(result.omitted).toBe(0)
    expect(result.bodyBytes).toBeLessThanOrEqual(10_000)
  })

  test("omits oldest already-seen tool-step images within one user turn while preserving fresh tool images", () => {
    const original: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [
        { role: "system", content: "system prompt" },
        { role: "user", content: "investigate submission 1525254" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "exec", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "moved" },
        {
          role: "user",
          content: [
            { type: "text", text: "step 1 caption" },
            {
              ...makeImage("step1_a", 2_000),
              cache_control: { type: "ephemeral" },
            },
            makeImage("step1_b", 2_000),
          ],
        },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_2",
              type: "function",
              function: { name: "exec", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_2", content: "moved" },
        {
          role: "user",
          content: [
            { type: "text", text: "step 2 caption" },
            makeImage("step2_a", 2_000),
            makeImage("step2_b", 2_000),
          ],
        },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_3",
              type: "function",
              function: { name: "exec", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_3", content: "moved" },
        {
          role: "user",
          content: [
            { type: "text", text: "fresh step 3 caption" },
            makeImage("step3_fresh", 2_000),
          ],
        },
      ],
    }
    const saved = structuredClone(original)

    // Limit fits step 2b + step 3 fresh + all text/tool metadata, requiring step 1a, 1b, 2a omitted.
    const result = budgetCopilotChatCompletionsPayload(original, 6_000)

    expect(original).toEqual(saved)
    expect(result.omitted).toBe(3)
    expect(result.bodyBytes).toBeLessThanOrEqual(6_000)
    expect(countImages(result.payload)).toBe(2)
    expect(result.body).not.toContain("step1_a_")
    expect(result.body).not.toContain("step1_b_")
    expect(result.body).not.toContain("step2_a_")
    expect(result.body).toContain("step2_b_")
    expect(result.body).toContain("step3_fresh_")
    expect(result.body).toContain("step 1 caption")
    expect(result.body).toContain("fresh step 3 caption")
    expect(result.body).toContain(OMITTED_HISTORY_IMAGE_TEXT)
    // Preserves cache_control on omitted image block.
    const step1Content = result.payload.messages[4].content
    expect(Array.isArray(step1Content)).toBe(true)
    if (Array.isArray(step1Content)) {
      expect(step1Content[1]).toEqual({
        type: "text",
        text: OMITTED_HISTORY_IMAGE_TEXT,
        cache_control: { type: "ephemeral" },
      })
    }
    // Idempotent & deterministic.
    expect(
      budgetCopilotChatCompletionsPayload(result.payload, 6_000).omitted,
    ).toBe(0)
    expect(budgetCopilotChatCompletionsPayload(original, 6_000)).toEqual(result)
  })

  test("protects all parallel tool-result image messages after the last assistant message", async () => {
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [
        { role: "user", content: "check both" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: { name: "a", arguments: "{}" },
            },
            {
              id: "c2",
              type: "function",
              function: { name: "b", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: "c1", content: "moved" },
        { role: "user", content: [makeImage("parallel_1", 3_000)] },
        { role: "tool", tool_call_id: "c2", content: "moved" },
        { role: "user", content: [makeImage("parallel_2", 3_000)] },
      ],
    }

    let caught: unknown
    try {
      budgetCopilotChatCompletionsPayload(payload, 5_000)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(HTTPError)
    const httpError = caught as HTTPError
    expect(httpError.response.status).toBe(400)
    expect(await httpError.response.json()).toMatchObject({
      error: {
        code: "current_turn_payload_too_large",
        type: "invalid_request_error",
      },
    })
  })

  test("omits older user images in multi-turn chat without tool messages", () => {
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "turn 1" },
            makeImage("old_user", 4_000),
          ],
        },
        { role: "assistant", content: "answer 1" },
        {
          role: "user",
          content: [
            { type: "text", text: "turn 2" },
            makeImage("new_user", 1_500),
          ],
        },
      ],
    }

    const result = budgetCopilotChatCompletionsPayload(payload, 3_000)
    expect(result.omitted).toBe(1)
    expect(result.body).not.toContain("old_user_")
    expect(result.body).toContain("new_user_")
  })

  test("fails locally with HTTP 400 context_length_exceeded when pure text exceeds limit", async () => {
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [{ role: "user", content: "x".repeat(6_000) }],
    }

    let caught: unknown
    try {
      budgetCopilotChatCompletionsPayload(payload, 5_000)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(HTTPError)
    const httpError = caught as HTTPError
    expect(httpError.response.status).toBe(400)
    expect(await httpError.response.json()).toMatchObject({
      error: {
        code: "context_length_exceeded",
        type: "invalid_request_error",
      },
    })
  })

  test("skips tiny image URLs that would not shrink the request body", () => {
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: "https://a.b/1" } }],
        },
        { role: "assistant", content: "ok" },
        { role: "user", content: "x".repeat(6_000) },
      ],
    }

    let caught: unknown
    try {
      budgetCopilotChatCompletionsPayload(payload, 5_000)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(HTTPError)
    expect((caught as HTTPError).response.status).toBe(400)
  })

  test("defaults to 5,000,000 bytes below Copilot 5 MiB ingress limit", () => {
    expect(COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES).toBe(5_000_000)
    expect(COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES).toBeLessThan(
      5 * 1024 * 1024,
    )
  })

  test("enforces maxPromptImages by omitting oldest historical images first", () => {
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: "https://a.b/1" } },
            { type: "image_url", image_url: { url: "https://a.b/2" } },
          ],
        },
        { role: "assistant", content: "seen" },
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: "https://a.b/3" } },
            { type: "image_url", image_url: { url: "https://a.b/4" } },
          ],
        },
      ],
    }

    const result = budgetCopilotChatCompletionsPayload(payload, {
      maxRequestBytes: 5_000_000,
      maxPromptImages: 3,
    })
    expect(result.omitted).toBe(1)
    expect(result.payload.messages[0]?.content).toEqual([
      { type: "text", text: expect.stringContaining("Historical image omitted") },
      { type: "image_url", image_url: { url: "https://a.b/2" } },
    ])
    expect(result.payload.messages[2]?.content).toEqual(
      payload.messages[2]?.content,
    )
  })

  test("fails fast with HTTP 400 when current turn alone exceeds maxPromptImages", async () => {
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: "https://a.b/1" } },
            { type: "image_url", image_url: { url: "https://a.b/2" } },
            { type: "image_url", image_url: { url: "https://a.b/3" } },
          ],
        },
      ],
    }

    let caught: unknown
    try {
      budgetCopilotChatCompletionsPayload(payload, {
        maxRequestBytes: 5_000_000,
        maxPromptImages: 2,
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(HTTPError)
    const httpError = caught as HTTPError
    expect(httpError.response.status).toBe(400)
    expect(await httpError.response.json()).toMatchObject({
      error: {
        code: "current_turn_image_limit_exceeded",
        type: "invalid_request_error",
      },
    })
  })
})
