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

  test("keeps tool responses paired when a user steer interrupts between tool call and output", () => {
    const translated = translateResponsesToMessages(
      {
        model: "gemini-4-neon",
        instructions: "Help the user.",
        tools: [
          {
            type: "function",
            name: "run_cmd",
            description: "Run command",
            parameters: { type: "object", properties: {} },
          },
        ],
        input: [
          { type: "message", role: "user", content: "Start task" },
          {
            type: "function_call",
            call_id: "call_1",
            name: "run_cmd",
            arguments: "{}",
          },
          {
            type: "function_call",
            call_id: "call_2",
            name: "run_cmd",
            arguments: "{}",
          },
          { type: "message", role: "user", content: "Steer while running" },
          {
            type: "function_call_output",
            call_id: "call_1",
            output: "out 1",
          },
          {
            type: "message",
            role: "developer",
            content: "<tools> Added deferred tool namespaces </tools>",
          },
          {
            type: "function_call_output",
            call_id: "call_2",
            output: "out 2",
          },
        ],
      },
      {
        model: "gemini-4-neon",
        publicModel: "gemini-4-neon",
        toolCallTips: false,
      },
    )

    const openAI = translateToOpenAI(translated.messagesPayload)
    const assistantIndex = openAI.messages.findIndex(
      (message) => message.role === "assistant",
    )
    expect(assistantIndex).toBeGreaterThan(-1)
    expect(openAI.messages[assistantIndex + 1]).toMatchObject({
      role: "tool",
      tool_call_id: "call_1",
      content: "out 1",
    })
    expect(openAI.messages[assistantIndex + 2]).toMatchObject({
      role: "tool",
      tool_call_id: "call_2",
      content: "out 2",
    })
    expect(openAI.messages[assistantIndex + 3]).toMatchObject({
      role: "user",
      content: "Steer while running",
    })
  })

  test("synthesizes missing tool results for interrupted assistant tool calls", () => {
    const translated = translateResponsesToMessages(
      {
        model: "gemini-4-neon",
        instructions: "Help the user.",
        tools: [
          {
            type: "function",
            name: "run_cmd",
            description: "Run command",
            parameters: { type: "object", properties: {} },
          },
        ],
        input: [
          { type: "message", role: "user", content: "First try" },
          {
            type: "function_call",
            call_id: "call_aborted",
            name: "run_cmd",
            arguments: "{}",
          },
          { type: "message", role: "user", content: "Follow up after cancel" },
        ],
      },
      {
        model: "gemini-4-neon",
        publicModel: "gemini-4-neon",
        toolCallTips: false,
      },
    )

    const openAI = translateToOpenAI(translated.messagesPayload)
    const assistantIndex = openAI.messages.findIndex(
      (message) => message.role === "assistant",
    )
    expect(openAI.messages[assistantIndex + 1]).toMatchObject({
      role: "tool",
      tool_call_id: "call_aborted",
    })
    expect(openAI.messages[assistantIndex + 2]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "Follow up after cancel" }],
    })
  })
})
