import { Hono } from "hono"

import {
  forwardResponsesError,
  normalizeResponsesPayloadTooLargeResponse,
} from "~/lib/http/error"
import { zstdDecompressionMiddleware } from "~/lib/http/zstd-request"

import { handleResponses } from "./handler"

export const responsesRoutes = new Hono()

responsesRoutes.use(zstdDecompressionMiddleware)

responsesRoutes.post("/", async (c) => {
  try {
    return await normalizeResponsesPayloadTooLargeResponse(
      c,
      await handleResponses(c),
    )
  } catch (error) {
    return await forwardResponsesError(c, error)
  }
})
