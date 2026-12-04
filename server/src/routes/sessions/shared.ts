import { type Request, type Response } from "express";
import { type AuthenticatedRequest } from "../../auth.js";
import { getHost } from "../../db.js";
import { disabledHostPayload, isHostDisabled } from "../../hostDisabled.js";

export function hostOr404(req: Request, res: Response): { userId: string; host: ReturnType<typeof getHost> } | null {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return null;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return null;
  }
  return { userId: user.id, host };
}
