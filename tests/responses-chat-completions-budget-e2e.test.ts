import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"

import type { ResponsesPayload } from "~/lib/types/responses"

import { state } from "@copilot-api/runtime/state"
import { responsesRoutes } from "~/routes/responses/route"
import { COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES } from "~/services/copilot/chat-completions-budget"
import { OMITTED_HISTORY_IMAGE_TEXT } from "~/services/copilot/responses-image-budget"

const originalFetch = globalThis.fetch
const originalState = {
  accountType: state.accountType,
  copilotToken: state.copilotToken,
  models: state.models,
  vsCodeVersion: state.vsCodeVersion,
}

const geminiModel = {
  id: "gemini-4-neon",
  name: "Gemini 4 Neon",
  object: "model",
  vendor: "Google",
  version: "gemini-4-neon",
  preview: false,
  model_picker_enabled: true,
  supported_endpoints: ["/chat/completions"],
  capabilities: {
    family: "gemini-4-neon",
    limits: {
      max_context_window_tokens: 1_048_576,
      max_output_tokens: 65_536,
      max_prompt_tokens: 983_040,
      vision: {
        max_prompt_image_size: 3_145_728,
        max_prompt_images: 10,
      },
    },
    object: "model_capabilities",
    supports: {
      parallel_tool_calls: true,
      reasoning_effort: ["low", "medium", "high", "xhigh"],
      streaming: true,
      tool_calls: true,
      vision: true,
    },
    tokenizer: "o200k_base",
    type: "chat",
  },
}

const pngDataUrl = (tag: string, length: number) =>
  `data:image/png;base64,${tag}${"A".repeat(length)}`

describe("Responses -> Chat Completions fallback payload budget & 413 guard", () => {
  beforeEach(() => {
    state.copilotToken = "test-token"
    state.vsCodeVersion = "1.0.0"
    state.accountType = "individual"
    state.models = { object: "list", data: [geminiModel] }
  })

  afterEach(() => {
    state.copilotToken = originalState.copilotToken
    state.vsCodeVersion = originalState.vsCodeVersion
    state.accountType = originalState.accountType
    state.models = originalState.models
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch
  })

  test("budgets multi-step custom_tool_call_output PNGs on gemini-4-neon under 5 MB while keeping fresh frames", async () => {
    let capturedBody = ""
    const fetchMock = mock((_url: string, init: { body?: string }) => {
      capturedBody = init.body ?? ""
      return Promise.resolve(
        Response.json({
          id: "chatcmpl-1",
          object: "chat.completion",
          created: 1_700_000_000,
          model: "gemini-4-neon",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "diagnosis complete" },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 10,
            total_tokens: 110,
          },
        }),
      )
    })
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const payload: ResponsesPayload = {
      model: "gemini-4-neon",
      stream: false,
      input: [
        { role: "user", content: "investigate submission 1525254" },
        {
          type: "custom_tool_call",
          call_id: "call_1",
          name: "exec",
          input: "view frames batch 1",
        },
        {
          type: "custom_tool_call_output",
          call_id: "call_1",
          output: [
            { type: "input_text", text: "batch 1" },
            { type: "input_image", image_url: pngDataUrl("OLD1_", 1_900_000) },
            { type: "input_image", image_url: pngDataUrl("OLD2_", 1_900_000) },
          ],
        },
        {
          type: "custom_tool_call",
          call_id: "call_2",
          name: "exec",
          input: "view frames batch 2",
        },
        {
          type: "custom_tool_call_output",
          call_id: "call_2",
          output: [
            { type: "input_text", text: "batch 2 fresh" },
            { type: "input_image", image_url: pngDataUrl("FRESH_", 1_900_000) },
          ],
        },
      ],
    }

    const response = await responsesRoutes.request("/", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "codex_cli_rs/0.171.0",
      },
      body: JSON.stringify(payload),
    })

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(Buffer.byteLength(capturedBody, "utf8")).toBeLessThanOrEqual(
      COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
    )
    expect(capturedBody).not.toContain("OLD1_")
    expect(capturedBody).toContain("FRESH_")
    expect(capturedBody).toContain(OMITTED_HISTORY_IMAGE_TEXT)
  })

  test("normalizes unexpected upstream HTTP 413 on /v1/responses to HTTP 400 context_length_exceeded", async () => {
    const fetchMock = mock(() =>
      Promise.resolve(
        new Response("Request Entity Too Large\n", {
          status: 413,
          headers: { "x-request-id": "gh-413-req" },
        }),
      ),
    )
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const response = await responsesRoutes.request("/", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "codex_cli_rs/0.171.0",
      },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        input: [{ role: "user", content: "hello" }],
      }),
    })

    expect(response.status).toBe(400)
    expect(response.headers.get("x-request-id")).toBe("gh-413-req")
    const body = (await response.json()) as {
      error: { code: string; type: string; message: string }
    }
    expect(body.error.code).toBe("context_length_exceeded")
    expect(body.error.type).toBe("invalid_request_error")
    expect(body.error.message).toContain("Request Entity Too Large")
  })
})
