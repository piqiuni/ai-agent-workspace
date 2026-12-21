import type { Response } from "express";

/**
 * Converts premature response disconnects into an AbortSignal. A normal
 * completed response is not considered a cancellation.
 */
export function responseAbortSignal(res: Response): AbortSignal {
  const controller = new AbortController();
  const closed = res.destroyed || Boolean((res as Response & { closed?: boolean }).closed);
  if (closed && !res.writableEnded) {
    const error = new Error("client disconnected");
    error.name = "AbortError";
    controller.abort(error);
    return controller.signal;
  }
  res.once("close", () => {
    if (!res.writableEnded) {
      const error = new Error("client disconnected");
      error.name = "AbortError";
      controller.abort(error);
    }
  });
  return controller.signal;
}
