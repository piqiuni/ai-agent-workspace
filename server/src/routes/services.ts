import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getHost, type HostRow } from "../db.js";
import {
  createService,
  deleteService,
  fetchService,
  getService,
  listServices,
  probeServiceStatus,
  publicServiceUrl,
  serviceByHostLabel,
  type ServiceRecord,
  type ServiceStatusProbe,
} from "../services.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import {
  serviceProxyResponseHeaders,
  type ServiceProxyMode,
} from "../serviceProxyPolicy.js";

export const servicesRouter = express.Router();
export const serviceStatusRouter = express.Router();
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

function describe(
  record: ReturnType<typeof createService>,
  host?: HostRow | null,
  status?: ServiceStatusProbe,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...record,
    url: `/svc/${record.id}/`,
    publicUrl: publicServiceUrl(record),
    directUrl:
      host?.config.kind === "local" ? `http://127.0.0.1:${record.port}/` : null,
  };
  if (status) payload.status = status;
  return payload;
}

servicesRouter.get("/:id/services", requireUser, async (req: Request, res: Response) => {
  const context = contextOf(req, res);
  if (!context) return;
  const records = listServices(context.userId, context.host.id);
  const wantProbe = req.query.probe === "1" || req.query.probe === "true";
  if (!wantProbe) {
    res.json({
      services: records.map((record) => describe(record, context.host)),
    });
    return;
  }
  const statuses = await Promise.all(
    records.map((record) => probeServiceStatus(context.userId, context.host, record)),
  );
  res.json({
    services: records.map((record, index) =>
      describe(record, context.host, statuses[index]),
    ),
  });
});

servicesRouter.get(
  "/:id/services/:sid/status",
  requireUser,
  async (req: Request, res: Response) => {
    const context = contextOf(req, res);
    if (!context) return;
    const service = getService(context.userId, String(req.params.sid));
    if (!service || service.hostId !== context.host.id) {
      res.status(404).json({ error: "service not found" });
      return;
    }
    const status = await probeServiceStatus(context.userId, context.host, service);
    res.json({ status });
  },
);

serviceStatusRouter.get(
  "/:sid/status",
  requireUser,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const service = getService(user.id, String(req.params.sid));
    if (!service) {
      res.status(404).json({ error: "service not found" });
      return;
    }
    const host = getHost(user.id, service.hostId);
    if (!host) {
      res.status(404).json({ error: "host not found" });
      return;
    }
    if (isHostDisabled(host.config)) {
      res.status(409).json(disabledHostPayload());
      return;
    }
    const status = await probeServiceStatus(user.id, host, service);
    res.json({ status });
  },
);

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
    res.json({ service: describe(service, context.host) });
  } catch (error) {
    res.status(400).json({ error: (error as Error).message });
  }
});

servicesRouter.delete("/:id/services/:sid", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.json({ ok: deleteService(user.id, String(req.params.sid)) });
});

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function resolveUserService(userId: string, idOrLabel: string): ServiceRecord | null {
  const direct = getService(userId, idOrLabel);
  if (direct) return direct;
  const label = idOrLabel.trim().toLowerCase();
  if (!label) return null;
  const byLabel = serviceByHostLabel(label);
  return byLabel && byLabel.userId === userId ? byLabel : null;
}

function stripServicePathPrefix(
  requestPath: string,
  service: ServiceRecord,
  prefixToken: string,
): string | null {
  const qIndex = requestPath.indexOf("?");
  const pathname = qIndex >= 0 ? requestPath.slice(0, qIndex) : requestPath;
  const query = qIndex >= 0 ? requestPath.slice(qIndex) : "";
  const candidates = Array.from(
    new Set([prefixToken, service.id, service.hostLabel].filter(Boolean)),
  );
  for (const token of candidates) {
    for (const prefix of [`/svc/${token}`, `/svc/${encodeURIComponent(token)}`]) {
      if (pathname === prefix || pathname === `${prefix}/`) {
        return `/${query}`;
      }
      if (pathname.startsWith(`${prefix}/`)) {
        const rest = pathname.slice(prefix.length);
        return `${rest.startsWith("/") ? rest : `/${rest}`}${query}`;
      }
    }
  }
  return null;
}

function proxyPath(req: Request): string {
  const parsed = new URL(String(req.originalUrl ?? req.url ?? "/"), "http://localhost");
  return `${parsed.pathname}${parsed.search}`;
}

async function proxyService(
  req: Request,
  res: Response,
  userId: string,
  service: ServiceRecord,
  path: string,
  mode: ServiceProxyMode,
  prefixToken: string = service.id,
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
    const requestHeaders = Object.fromEntries(
      Object.entries(req.headers).map(([key, value]) => [
        key,
        Array.isArray(value) ? value.join(", ") : String(value ?? ""),
      ]),
    );
    let result = await fetchService(userId, host, service, {
      method: req.method,
      path,
      headers: requestHeaders,
      body,
    });
    if (
      result.status === 404 &&
      mode === "path-prefix" &&
      (req.method === "GET" || req.method === "HEAD")
    ) {
      const strippedPath = stripServicePathPrefix(path, service, prefixToken);
      if (strippedPath && strippedPath !== path) {
        const retry = await fetchService(userId, host, service, {
          method: req.method,
          path: strippedPath,
          headers: requestHeaders,
          body,
        });
        if (retry.status !== 404) {
          result = retry;
        }
      }
    }
    const forwarded = serviceProxyResponseHeaders(
      result.headers,
      mode,
      service.id,
    );
    for (const [key, value] of forwarded.headers) {
      const lower = key.toLowerCase();
      if (mode === "path-prefix" && lower === "x-frame-options") {
        // Hub security middleware already sets X-Frame-Options: SAMEORIGIN; do not let upstream DENY break embedded preview.
        continue;
      }
      if (
        mode === "path-prefix" &&
        lower === "content-security-policy" &&
        /\bframe-ancestors\b/i.test(value)
      ) {
        res.setHeader(key, value.replace(/\bframe-ancestors\s+[^;]+/gi, "frame-ancestors 'self'"));
        continue;
      }
      res.setHeader(key, value);
    }
    if (forwarded.cookies.length) res.setHeader("set-cookie", forwarded.cookies);
    res.status(result.status);
    if (req.method === "HEAD") res.end();
    else res.end(result.body);
  } catch (error) {
    const message = (error as Error).message;
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      String(req.headers.accept ?? "").includes("text/html")
    ) {
      const hostLabel = escapeHtml(host.config.name || host.id);
      const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>${hostLabel} :${service.port}</title></head><body style="font-family:system-ui,sans-serif;max-width:520px;margin:12vh auto;padding:24px;line-height:1.6"><h2>Web 映射端口暂不可达 / Port Not Listening</h2><p>当前 <strong>${hostLabel}</strong> 的 <code>:${service.port}</code> 端口尚无运行中的 Web 服务，请先在该机器启动服务后刷新页面。</p><p style="opacity:0.75;font-size:13px">${escapeHtml(message)}</p></body></html>`;
      res.status(502).type("text/html; charset=utf-8").send(req.method === "HEAD" ? "" : html);
      return;
    }
    res.status(502).type("text/plain").send(message);
  }
}

async function proxy(req: Request, res: Response): Promise<void> {
  const user = (req as AuthenticatedRequest).user!;
  const param = String(req.params.sid);
  const service = resolveUserService(user.id, param);
  if (!service) {
    res.status(404).json({ error: "service not found" });
    return;
  }
  const parsed = new URL(String(req.originalUrl ?? req.url ?? "/"), "http://localhost");
  if (
    (req.method === "GET" || req.method === "HEAD") &&
    !parsed.pathname.endsWith("/") &&
    (parsed.pathname === `/svc/${param}` ||
      parsed.pathname === `/svc/${encodeURIComponent(param)}`)
  ) {
    res.redirect(307, `${parsed.pathname}/${parsed.search}`);
    return;
  }
  await proxyService(req, res, user.id, service, proxyPath(req), "path-prefix", param);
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
  const service = resolveUserService(user.id, decodeURIComponent(match[1]!));
  if (!service) {
    next();
    return;
  }
  const queryIndex = req.url.indexOf("?");
  const query = queryIndex >= 0 ? req.url.slice(queryIndex) : "";
  void proxyService(
    req,
    res,
    user.id,
    service,
    `/svc/${service.id}${req.path}${query}`,
    "path-prefix",
    service.id,
  );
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
  const tokenQueryAuthenticates = queryToken === service.token;
  if (cookieToken !== service.token && !tokenQueryAuthenticates) {
    res.status(401).json({ error: "service token is required" });
    return;
  }
  if (tokenQueryAuthenticates && cookieToken !== service.token) {
    res.setHeader(
      "set-cookie",
      `ch_service=${service.token}; Path=/; HttpOnly; SameSite=Lax`,
    );
  }
  const parsed = new URL(req.originalUrl, "http://localhost");
  if (tokenQueryAuthenticates) parsed.searchParams.delete("token");
  const path = `${parsed.pathname}${parsed.search}`;
  void proxyService(req, res, service.userId, service, path, "hostname");
}

serviceProxyRouter.all("/:sid", requireUser, proxy);
serviceProxyRouter.all("/:sid/*", requireUser, proxy);
