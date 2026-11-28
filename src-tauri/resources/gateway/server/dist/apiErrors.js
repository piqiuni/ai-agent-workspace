import { apiErrorCodeForStatus } from "./contracts.js";
function isApiPath(pathname) {
    return pathname === "/api" || pathname.startsWith("/api/");
}
export function apiErrorContract(req, res, next) {
    if (!isApiPath(req.path)) {
        next();
        return;
    }
    const sendJson = res.json.bind(res);
    res.json = ((body) => {
        if (res.statusCode >= 400 &&
            body !== null &&
            typeof body === "object" &&
            !Buffer.isBuffer(body) &&
            typeof body.error === "string") {
            const payload = body;
            return sendJson({
                ...payload,
                code: payload.code ?? apiErrorCodeForStatus(res.statusCode),
            });
        }
        return sendJson(body);
    });
    next();
}
export function apiErrorHandler(error, req, res, next) {
    if (!isApiPath(req.path) || res.headersSent) {
        next(error);
        return;
    }
    const candidate = error;
    const rawStatus = candidate?.statusCode ?? candidate?.status;
    const status = typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
        ? rawStatus
        : 500;
    const message = status === 400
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
//# sourceMappingURL=apiErrors.js.map