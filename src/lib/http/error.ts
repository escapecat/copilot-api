import type { Context } from "hono"
import type { ContentfulStatusCode } from "hono/utils/http-status"

import consola from "consola"

import {
  HTTPError,
  UpstreamHeadersTimeoutError,
  UpstreamStreamInactivityTimeoutError,
} from "@copilot-api/runtime/http/http-error"

export {
  HTTPError,
  UpstreamHeadersTimeoutError,
  UpstreamStreamInactivityTimeoutError,
} from "@copilot-api/runtime/http/http-error"

export async function forwardError(
  c: Context,
  error: unknown,
): Promise<Response> {
  // Undici wraps request-body stream errors in a fetch TypeError on Node.
  if (error instanceof TypeError && error.cause instanceof HTTPError) {
    error = error.cause
  }

  if (
    error instanceof UpstreamHeadersTimeoutError
    || error instanceof UpstreamStreamInactivityTimeoutError
  ) {
    consola.error("Error occurred:", error)
    return c.json(
      {
        error: {
          message: error.message,
          type: "upstream_timeout",
        },
      },
      504,
    )
  }

  if (c.req.raw.signal.aborted || isAbortError(error)) {
    return new Response(null, {
      status: 499,
      statusText: "Client Closed Request",
    })
  }

  consola.error("Error occurred:", error)

  if (error instanceof HTTPError) {
    for (const [name, value] of error.response.headers) {
      const lowerName = name.toLowerCase()
      if (
        lowerName === "retry-after"
        || lowerName === "x-request-id"
        || lowerName === "x-oai-request-id"
        || (error.response.status === 429 && lowerName.startsWith("x-"))
      ) {
        c.header(name, value)
      }
    }

    const errorText = await error.response.text()
    let errorJson: unknown
    try {
      errorJson = JSON.parse(errorText)
    } catch {
      errorJson = errorText
    }
    consola.error("HTTP error:", errorJson)
    if (isUpstreamErrorResponse(errorJson)) {
      return c.json(errorJson, error.response.status as ContentfulStatusCode)
    }
    return c.json(
      {
        error: {
          message: errorText,
          type: "error",
        },
      },
      error.response.status as ContentfulStatusCode,
    )
  }

  return c.json(
    {
      error: {
        message: getErrorMessage(error),
        type: "error",
      },
    },
    500,
  )
}

const buildPayloadTooLargeResponsesBody = (upstreamDetail: string) => {
  const detail = upstreamDetail.trim()
  const suffix = detail ? `: ${detail}` : ""
  return {
    error: {
      code: "context_length_exceeded",
      type: "invalid_request_error",
      message: `Upstream rejected the request as too large (HTTP 413${suffix}). Reduce conversation or image size, compact history, or start a new thread.`,
    },
  }
}

const extractErrorDetail = (text: string): string => {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } } | null
    if (typeof parsed?.error?.message === "string") {
      return parsed.error.message
    }
  } catch {
    // Upstream may return plain text (e.g. "Request Entity Too Large").
  }
  return text
}

export async function normalizeResponsesPayloadTooLargeResponse(
  c: Context,
  response: Response,
): Promise<Response> {
  if (response.status !== 413) {
    return response
  }
  for (const [name, value] of response.headers) {
    const lowerName = name.toLowerCase()
    if (lowerName === "x-request-id" || lowerName === "x-oai-request-id") {
      c.header(name, value)
    }
  }
  const detail = extractErrorDetail(await response.text())
  consola.warn(
    "Normalized Responses HTTP 413 to HTTP 400 context_length_exceeded:",
    detail,
  )
  return c.json(buildPayloadTooLargeResponsesBody(detail), 400)
}

export async function forwardResponsesError(
  c: Context,
  error: unknown,
): Promise<Response> {
  if (error instanceof TypeError && error.cause instanceof HTTPError) {
    error = error.cause
  }
  if (error instanceof HTTPError && error.response.status === 413) {
    return await normalizeResponsesPayloadTooLargeResponse(c, error.response)
  }
  return await forwardError(c, error)
}

function getErrorMessage(error: unknown): string {
  try {
    if (typeof error === "object" && error !== null && "message" in error) {
      const { message } = error
      if (typeof message === "string") return message
    }
    return String(error)
  } catch {
    return "Unknown error"
  }
}

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === "AbortError"

type UpstreamErrorResponse = Record<string, unknown> & {
  error: Record<string, unknown>
}

const isUpstreamErrorResponse = (
  value: unknown,
): value is UpstreamErrorResponse => {
  if (typeof value !== "object" || value === null || !("error" in value)) {
    return false
  }
  const error = value.error
  return typeof error === "object" && error !== null && !Array.isArray(error)
}
