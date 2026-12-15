import { afterEach, beforeEach, expect, mock, test } from "bun:test"

import type { ChatCompletionsPayload } from "~/lib/types/chat-completions"

import { HTTPError } from "~/lib/http/error"
import { COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES } from "~/services/copilot/chat-completions-budget"
import { state } from "@copilot-api/runtime/state"
import { createChatCompletions } from "~/services/copilot/create-chat-completions"

const originalFetch = globalThis.fetch
const originalState = {
  accountType: state.accountType,
  copilotToken: state.copilotToken,
  vsCodeVersion: state.vsCodeVersion,
}

// Helper to mock fetch
const fetchMock = mock(
  (_url: string, opts: { headers: Record<string, string> }) => {
    return {
      ok: true,
      json: () => ({ id: "123", object: "chat.completion", choices: [] }),
      headers: opts.headers,
    }
  },
)
beforeEach(() => {
  state.copilotToken = "test-token"
  state.vsCodeVersion = "1.0.0"
  state.accountType = "individual"
  fetchMock.mockClear()
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
    fetchMock as unknown as typeof fetch
})

afterEach(() => {
  state.copilotToken = originalState.copilotToken
  state.vsCodeVersion = originalState.vsCodeVersion
  state.accountType = originalState.accountType
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch
})

test("sets x-initiator to agent if tool/assistant present", async () => {
  const payload: ChatCompletionsPayload = {
    messages: [
      { role: "user", content: "hi" },
      { role: "tool", content: "tool call" },
    ],
    model: "gpt-test",
  }
  await createChatCompletions(payload, { requestId: "1" })
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const headers = (
    fetchMock.mock.calls[0][1] as { headers: Record<string, string> }
  ).headers
  expect(headers["x-initiator"]).toBe("agent")
})

test("sets x-initiator to user if only user present", async () => {
  const payload: ChatCompletionsPayload = {
    messages: [
      { role: "user", content: "hi" },
      { role: "user", content: "hello again" },
    ],
    model: "gpt-test",
  }
  await createChatCompletions(payload, { requestId: "1" })
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const headers = (
    fetchMock.mock.calls[0][1] as { headers: Record<string, string> }
  ).headers
  expect(headers["x-initiator"]).toBe("user")
})

test("omits oldest historical images before calling Copilot /chat/completions when body exceeds 5 MB", async () => {
  const chunk = "A".repeat(2_000_000)
  const payload: ChatCompletionsPayload = {
    model: "gemini-4-neon",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "old prompt" },
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,OLD1_${chunk}` },
          },
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,OLD2_${chunk}` },
          },
        ],
      },
      { role: "assistant", content: "saw old images" },
      {
        role: "user",
        content: [
          { type: "text", text: "new prompt" },
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,NEW1_${chunk}` },
          },
        ],
      },
    ],
  }

  await createChatCompletions(payload, { requestId: "budget-1" })

  expect(fetchMock).toHaveBeenCalledTimes(1)
  const sentInit = fetchMock.mock.calls[0][1] as unknown as {
    body: string
    headers: Record<string, string>
  }
  expect(Buffer.byteLength(sentInit.body, "utf8")).toBeLessThanOrEqual(
    COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
  )
  expect(sentInit.body).not.toContain("OLD1_")
  expect(sentInit.body).toContain("NEW1_")
  expect(sentInit.headers["copilot-vision-request"]).toBe("true")
  // Original caller payload is never mutated.
  expect(JSON.stringify(payload)).toContain("OLD1_")
})

test("clears copilot-vision-request header when all historical images are omitted on text follow-up", async () => {
  const huge = "B".repeat(5_200_000)
  const payload: ChatCompletionsPayload = {
    model: "gemini-4-neon",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${huge}` },
          },
        ],
      },
      { role: "assistant", content: "analyzed" },
      { role: "user", content: "follow-up question" },
    ],
  }

  await createChatCompletions(payload, { requestId: "budget-2" })

  expect(fetchMock).toHaveBeenCalledTimes(1)
  const sentInit = fetchMock.mock.calls[0][1] as unknown as {
    body: string
    headers: Record<string, string>
  }
  expect(sentInit.headers["copilot-vision-request"]).toBeUndefined()
})

test("rejects oversized current-turn payload locally with HTTP 400 without calling upstream", async () => {
  const huge = "C".repeat(5_200_000)
  const payload: ChatCompletionsPayload = {
    model: "gemini-4-neon",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${huge}` },
          },
        ],
      },
    ],
  }

  let caught: unknown
  try {
    await createChatCompletions(payload, { requestId: "budget-3" })
  } catch (error) {
    caught = error
  }
  expect(fetchMock).not.toHaveBeenCalled()
  expect(caught).toBeInstanceOf(HTTPError)
  expect((caught as HTTPError).response.status).toBe(400)
})
