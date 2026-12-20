import type { IncomingMessage, ServerResponse } from "node:http";
import { isRecord, PublicRelayError } from "./validation.js";

export function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

export function singleHeader(value: string | string[] | undefined): string | null {
  return typeof value === "string" ? value : null;
}

export function decodePathSegment(value: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new PublicRelayError("invalid_request", "path contains invalid encoding");
  }
  if (!decoded || decoded.length > 256 || /[\u0000-\u0020\u007f/]/.test(decoded)) {
    throw new PublicRelayError("invalid_request", "path segment is invalid");
  }
  return decoded;
}

export function bearerToken(request: IncomingMessage): string | null {
  const header = singleHeader(request.headers.authorization);
  if (!header) return null;
  const match = /^Bearer ([\x21-\x7e]+)$/.exec(header);
  if (!match || match[1]!.length < 16 || match[1]!.length > 512) return null;
  return match[1]!;
}

export async function rejectUnexpectedJsonBody(request: IncomingMessage): Promise<void> {
  const contentLength = singleHeader(request.headers["content-length"]);
  if ((contentLength && contentLength !== "0") || request.headers["transfer-encoding"]) {
    throw new PublicRelayError("invalid_request", "request body is not accepted");
  }
}

function readBodyBuffer(request: IncomingMessage, maxBodyBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (error: Error | null, value?: Buffer): void => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value ?? Buffer.alloc(0));
    };
    request.on("data", (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.byteLength;
      if (size > maxBodyBytes) {
        request.removeAllListeners("data");
        request.resume();
        finish(new PublicRelayError("payload_too_large", "request body exceeds the size limit"));
        return;
      }
      chunks.push(bytes);
    });
    request.on("end", () => finish(null, Buffer.concat(chunks)));
    request.on("aborted", () =>
      finish(new PublicRelayError("invalid_request", "request body was aborted")),
    );
    request.on("error", () =>
      finish(new PublicRelayError("invalid_request", "request body could not be read")),
    );
  });
}

function isJsonContentType(value: string | null): boolean {
  if (!value) return false;
  return value.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

export async function readJsonObjectBody(
  request: IncomingMessage,
  maxBodyBytes: number,
  required: boolean,
): Promise<Record<string, unknown>> {
  const contentType = singleHeader(request.headers["content-type"]);
  const contentLengthHeader = singleHeader(request.headers["content-length"]);
  if (contentLengthHeader !== null) {
    if (!/^\d+$/.test(contentLengthHeader)) {
      throw new PublicRelayError("invalid_request", "content-length is invalid");
    }
    const declared = Number(contentLengthHeader);
    if (declared > maxBodyBytes) {
      throw new PublicRelayError("payload_too_large", "request body exceeds the size limit");
    }
    if (declared > 0 && !isJsonContentType(contentType)) {
      throw new PublicRelayError(
        "unsupported_media_type",
        "request body must use application/json",
      );
    }
  }
  const buffer = await readBodyBuffer(request, maxBodyBytes);
  if (buffer.byteLength === 0) {
    if (required) throw new PublicRelayError("invalid_request", "JSON body is required");
    return {};
  }
  if (!isJsonContentType(contentType)) {
    throw new PublicRelayError("unsupported_media_type", "request body must use application/json");
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
  } catch {
    throw new PublicRelayError("invalid_request", "request body is not valid JSON");
  }
  if (!isRecord(value)) {
    throw new PublicRelayError("invalid_request", "request body must be a JSON object");
  }
  return value;
}

export function setBaseResponseHeaders(response: ServerResponse): void {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
}

export function sendJsonResponse(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  payload: unknown,
  headers: Readonly<Record<string, string>> = {},
): void {
  setBaseResponseHeaders(response);
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  for (const [key, value] of Object.entries(headers)) response.setHeader(key, value);
  if (status >= 400 && !headers.Connection && !request.complete) {
    response.setHeader("Connection", "close");
  }
  response.end(JSON.stringify(payload));
}

export function sendTextResponse(
  response: ServerResponse,
  status: number,
  body: string,
  contentType: string,
): void {
  setBaseResponseHeaders(response);
  response.statusCode = status;
  response.setHeader("Content-Type", contentType);
  response.end(body);
}
