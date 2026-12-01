import { describe, expect, test } from "bun:test"

import { translateToOpenAI } from "~/routes/messages/completions-translation"
import { translateResponsesToMessages } from "~/routes/responses/messages-translation"

describe("Gemini Responses to Chat Completions multi-turn normalization", () => {
  test("flattens plain-text assistant history to string while preserving tool calls and call IDs", () => {
    const translated = translateResponsesToMessages(
      {
        model: "gemini-4-neon",
        instructions: "Answer follow-up questions concisely.",
        reasoning: { effort: "high" },
        tools: [
          {
            type: "function",
            name: "read_status",
            description: "Read status",
            parameters: {
              type: "object",
              properties: { key: { type: "string" } },
              required: ["key"],
            },
          },
        ],
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Check postlogin status" }],
          },
          {
            type: "function_call",
            call_id: "call_1",
            name: "read_status",
            arguments: '{"key":"postlogin"}',
          },
          {
            type: "function_call_output",
            call_id: "call_1",
            output: '{"isolated":true}',
          },
          {
            type: "message",
            role: "assistant",
            content: [
              {
                type: "output_text",
                text: "Postlogin runs with isolated execution and cache.",
              },
            ],
          },
          {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "Why does it need isolated execution and cache?",
              },
            ],
          },
        ],
      },
      {
        model: "gemini-4-neon",
        publicModel: "gemini-4-neon",
        toolCallTips: true,
      },
    )

    const openAI = translateToOpenAI(translated.messagesPayload)
    const assistantMessages = openAI.messages.filter(
      (message) => message.role === "assistant",
    )

    expect(assistantMessages).toHaveLength(2)

    const toolCallAssistant = assistantMessages[0]
    expect(toolCallAssistant.tool_calls).toEqual([
      {
        id: "call_1",
        type: "function",
        function: {
          name: "read_status",
          arguments: '{"key":"postlogin"}',
        },
      },
    ])

    const toolResult = openAI.messages.find(
      (message) => message.role === "tool",
    )
    expect(toolResult).toMatchObject({
      role: "tool",
      tool_call_id: "call_1",
    })

    const textAssistant = assistantMessages[1]
    expect(typeof textAssistant.content).toBe("string")
    expect(textAssistant.content).toBe(
      "Postlogin runs with isolated execution and cache.",
    )
  })
})
