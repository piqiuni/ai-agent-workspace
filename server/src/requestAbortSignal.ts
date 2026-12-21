import type { Response } from "express";

export function requestAbortSignal(res: Response): AbortSignal {
  const controller = new AbortController();
  const onClose = (): void => {
    if (!res.writableEnded) controller.abort();
  };
  const onFinish = (): void => {
    res.off("close", onClose);
  };
  res.once("close", onClose);
  res.once("finish", onFinish);
  return controller.signal;
}
