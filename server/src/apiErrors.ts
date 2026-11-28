import type { NextFunction, Request, Response } from "express";
import { apiErrorCodeForStatus } from "./contracts.js";
import { HostDisabledError, disabledHostPayload } from "./hostDisabled.js";

function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

export function apiErrorContract(req: Request, res: Response, next: NextFunction): void {
  if (!isApiPath(req.path)) {
    next();
    return;
  }
  const sendJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (
      res.statusCode >= 400 &&
      body !== null &&
      typeof body === "object" &&
      !Buffer.isBuffer(body) &&
      typeof (body as Record<string, unknown>).error === "string"
    ) {
      const payload = body as Record<string, unknown>;
      return sendJson({
        ...payload,
        code: payload.code ?? apiErrorCodeForStatus(res.statusCode),
      });
    }
    return sendJson(body);
  }) as Response["json"];
  next();
}

export function apiErrorHandler(
  error: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!isApiPath(req.path) || res.headersSent) {
    next(error);
    return;
  }

  if (error instanceof HostDisabledError) {
    res.status(409).json(disabledHostPayload());
    return;
  }

  const candidate = error as { status?: unknown; statusCode?: unknown };
  const rawStatus = candidate?.statusCode ?? candidate?.status;
  const status =
    typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
      ? rawStatus
      : 500;
  const message =
    status === 400
      ? "invalid request"
      : status === 413
        ? "request body too large"
        : status === 415
          ? "unsupported request content"
          : status >= 500
            ? "internal server error"
            : "request rejected";
  res.status(status).json({ error: message, code: apiErrorCodeForStatus(status) });
}
