import { describe, expect, test } from "bun:test"
import { Hono } from "hono"
import { streamSSE } from "hono/streaming"

import type { GatewayPlugins } from "~/lib/plugins/gateway-plugins"

import { requestContext } from "~/lib/http/request-context"
import { requestEventsMiddleware } from "~/lib/http/request-events"
import { writeSSEIfConnected } from "~/lib/http/sse"

describe("SSE request outcome classification", () => {
  test("records completed when client cancels stream after response.completed was written", async () => {
    const events: Array<{ type: string; payload: Record<string, unknown> }> = []
    const plugins = {
      enabled: true,
      publish: (type: string, payload: Record<string, unknown>) => {
        events.push({ type, payload })
      },
    } as unknown as GatewayPlugins

    const app = new Hono()
    app.use("*", async (_c, next) => {
      await requestContext.run(
        {
          traceId: "trace-1",
          startTime: Date.now(),
          userAgent: "codex_cli_rs/0.171.0",
          sessionAffinity: undefined,
          parentSessionId: undefined,
        },
        next,
      )
    })
    app.use("*", requestEventsMiddleware(plugins, 4141))
    app.post("/v1/responses", (c) =>
      streamSSE(c, async (stream) => {
        await writeSSEIfConnected(
          stream,
          { event: "response.completed", data: "{}" },
          "response.completed",
        )
        await new Promise((resolve) => setTimeout(resolve, 50))
      }),
    )

    const response = await app.request("/v1/responses", { method: "POST" })
    const reader = response.body?.getReader()
    expect(reader).toBeDefined()
    await reader?.read()
    await reader?.cancel("client closed after response.completed")

    const end = events.find((item) => item.type === "request.end")
    expect(end?.payload.outcome).toBe("completed")
  })

  test("records cancelled when client cancels before any terminal completion event", async () => {
    const events: Array<{ type: string; payload: Record<string, unknown> }> = []
    const plugins = {
      enabled: true,
      publish: (type: string, payload: Record<string, unknown>) => {
        events.push({ type, payload })
      },
    } as unknown as GatewayPlugins

    const app = new Hono()
    app.use("*", async (_c, next) => {
      await requestContext.run(
        {
          traceId: "trace-2",
          startTime: Date.now(),
          userAgent: "codex_cli_rs/0.171.0",
          sessionAffinity: undefined,
          parentSessionId: undefined,
        },
        next,
      )
    })
    app.use("*", requestEventsMiddleware(plugins, 4141))
    app.post("/v1/responses", (c) =>
      streamSSE(c, async (stream) => {
        await writeSSEIfConnected(
          stream,
          { event: "response.output_text.delta", data: "{}" },
          "response.output_text.delta",
        )
        await new Promise((resolve) => setTimeout(resolve, 50))
      }),
    )

    const response = await app.request("/v1/responses", { method: "POST" })
    const reader = response.body?.getReader()
    expect(reader).toBeDefined()
    await reader?.read()
    await reader?.cancel("client aborted mid-stream")

    const end = events.find((item) => item.type === "request.end")
    expect(end?.payload.outcome).toBe("cancelled")
  })
})
