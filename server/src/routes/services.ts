import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getHost, type HostRow } from "../db.js";
import {
  createService,
  deleteService,
  fetchService,
  getService,
  listServices,
  publicServiceUrl,
  serviceByHostLabel,
  type ServiceRecord,
} from "../services.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";

export const servicesRouter = express.Router();
export const serviceProxyRouter = express.Router();

function contextOf(
  req: Request,
  res: Response,
): { userId: string; host: HostRow } | null {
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

function describe(record: ReturnType<typeof createService>): Record<string, unknown> {
  return {
    ...record,
    url: `/svc/${record.id}/`,
    publicUrl: publicServiceUrl(record),
  };
}

servicesRouter.get("/:id/services", requireUser, (req: Request, res: Response) => {
  const context = contextOf(req, res);
  if (!context) return;
  res.json({ services: listServices(context.userId, context.host.id).map(describe) });
});

servicesRouter.post("/:id/services", requireUser, (req: Request, res: Response) => {
  const context = contextOf(req, res);
  if (!context) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const service = createService(
      context.userId,
      context.host.id,
      body.port,
      body.label,
    );
    res.json({ service: describe(service) });
  } catch (error) {
    res.status(400).json({ error: (error as Error).message });
  }
});

servicesRouter.delete("/:id/services/:sid", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.json({ ok: deleteService(user.id, String(req.params.sid)) });
});

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
]);

function proxyPath(req: Request): string {
  const wildcard = (req.params as Record<string, string | undefined>)[0] ?? "";
  const raw = String(req.url ?? "");
  const queryIndex = raw.indexOf("?");
  const query = queryIndex >= 0 ? raw.slice(queryIndex) : "";
  return `/${wildcard}${query}`;
}

async function proxyService(
  req: Request,
  res: Response,
  userId: string,
  service: ServiceRecord,
  path: string,
): Promise<void> {
  const host = getHost(userId, service.hostId);
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return;
  }
  const rawBody = req.body;
  const body =
    req.method === "GET" || req.method === "HEAD"
      ? null
      : Buffer.isBuffer(rawBody)
        ? rawBody
        : rawBody && typeof rawBody === "object"
          ? Buffer.from(JSON.stringify(rawBody), "utf8")
          : null;
  try {
    // The hub sets no-referrer globally. A proxied page needs its own referrer
    // so root-relative fetches can be routed back to the same service.
    res.setHeader("Referrer-Policy", "same-origin");
    const result = await fetchService(userId, host, service, {
      method: req.method,
      path,
      headers: Object.fromEntries(
        Object.entries(req.headers).map(([key, value]) => [
          key,
          Array.isArray(value) ? value.join(", ") : String(value ?? ""),
        ]),
      ),
      body,
    });
    const cookies: string[] = [];
    for (const [key, value] of result.headers) {
      const name = key.toLowerCase();
      if (HOP_BY_HOP.has(name)) continue;
      if (name === "set-cookie") cookies.push(value);
      else if (name === "location" && value.startsWith("/") && !value.startsWith("/svc/")) {
        res.setHeader("location", `/svc/${service.id}${value}`);
      } else {
        res.setHeader(key, value);
      }
    }
    if (cookies.length) res.setHeader("set-cookie", cookies);
    res.status(result.status);
    if (req.method === "HEAD") res.end();
    else res.end(result.body);
  } catch (error) {
    res.status(502).type("text/plain").send((error as Error).message);
  }
}

async function proxy(req: Request, res: Response): Promise<void> {
  const user = (req as AuthenticatedRequest).user!;
  const service = getService(user.id, String(req.params.sid));
  if (!service) {
    res.status(404).json({ error: "service not found" });
    return;
  }
  await proxyService(req, res, user.id, service, proxyPath(req));
}

/**
 * Absolute root paths from a proxied page (`/assets/x.js`, `/api`) keep their
 * path but carry the service URL as Referer. Proxy those requests to the same
 * service so path-prefix mapping also works for SPAs before a wildcard
 * subdomain is configured.
 */
export function serviceRefererProxy(req: Request, res: Response, next: () => void): void {
  if (req.path.startsWith("/svc/") || req.path.startsWith("/api/agent/")) {
    next();
    return;
  }
  const referer = String(req.headers.referer ?? "");
  const match = /\/svc\/([^/?#]+)/.exec(referer);
  if (!match) {
    next();
    return;
  }
  const user = (req as AuthenticatedRequest).user;
  if (!user) {
    next();
    return;
  }
  const service = getService(user.id, match[1]!);
  if (!service) {
    next();
    return;
  }
  const queryIndex = req.url.indexOf("?");
  const query = queryIndex >= 0 ? req.url.slice(queryIndex) : "";
  void proxyService(req, res, user.id, service, `${req.path}${query}`);
}

export function serviceHostProxy(req: Request, res: Response, next: () => void): void {
  const host = (String(req.headers.host ?? "").split(":")[0] ?? "").toLowerCase();
  const label = (host.split(".")[0] ?? "").toLowerCase();
  if (!label) {
    next();
    return;
  }
  const service = serviceByHostLabel(label);
  if (!service) {
    next();
    return;
  }
  const queryToken = String(req.query.token ?? "");
  const cookieToken = String(
    ((req as Request & { cookies?: Record<string, string> }).cookies ?? {}).ch_service ?? "",
  );
  const token = queryToken || cookieToken;
  if (!token || token !== service.token) {
    res.status(401).json({ error: "service token is required" });
    return;
  }
  if (queryToken) {
    res.setHeader(
      "set-cookie",
      `ch_service=${service.token}; Path=/; HttpOnly; SameSite=Lax`,
    );
  }
  const parsed = new URL(req.originalUrl, "http://localhost");
  parsed.searchParams.delete("token");
  const path = `${parsed.pathname}${parsed.search}`;
  void proxyService(req, res, service.userId, service, path);
}

serviceProxyRouter.all("/:sid", requireUser, proxy);
serviceProxyRouter.all("/:sid/*", requireUser, proxy);
