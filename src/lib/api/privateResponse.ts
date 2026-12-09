import { logger } from "@/lib/telemetry/logger";
import { AppResultError } from "./result";
import { jsonError, jsonOk } from "./result.server";

export async function privateResponse(
  operation: string,
  work: () => Promise<unknown>,
) {
  let response: Response;
  try {
    const value = await work();
    response = value instanceof Response ? value : jsonOk(value);
  } catch (error) {
    if (error instanceof AppResultError)
      response = jsonError(error.detail.code, error.detail.message, {
        fields: error.detail.fields,
      });
    else {
      logger.error("Request failed", {
        operation,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      response = jsonError("INTERNAL_ERROR", "Request failed.");
    }
  }
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  response.headers.set("X-Robots-Tag", "noindex, nofollow");
  return response;
}
