import http from "node:http";
import https from "node:https";
import net, { type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { assertResolvedAddressesForNetworkClass } from "../urlPolicy.js";
import {
  OpenAICompatibleAdapterError,
  type OpenAICompatibleTransportRequest,
} from "./openaiCompatibleTypes.js";

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

function requestHeaders(headers: RequestInit["headers"]): Record<string, string> {
  const result: Record<string, string> = {};
  new Headers(headers).forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

function bodyBytes(body: RequestInit["body"]): Buffer | null {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
}

function responseHeaders(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(name, entry);
    } else {
      headers.append(name, value);
    }
  }
  return headers;
}

/**
 * Opens a one-shot HTTP(S) connection to an address that was validated by the
 * endpoint resolver. Keeping the URL hostname preserves Host, SNI, and
 * certificate verification while the custom lookup prevents a second DNS
 * answer from redirecting the socket.
 */
export async function fetchPinnedEndpoint(
  transportRequest: OpenAICompatibleTransportRequest,
): Promise<Response> {
  const { url: rawUrl, init, lease } = transportRequest;
  if (!Array.isArray(lease.verifiedAddresses) || lease.verifiedAddresses.length === 0) {
    throw new OpenAICompatibleAdapterError("endpoint_network_unverified", "resolve");
  }
  try {
    assertResolvedAddressesForNetworkClass(lease.networkClass, lease.verifiedAddresses);
  } catch {
    throw new OpenAICompatibleAdapterError("endpoint_network_unverified", "resolve");
  }

  const url = new URL(rawUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new OpenAICompatibleAdapterError("endpoint_policy_invalid", "resolve");
  }
  const pinnedAddresses = Array.from(
    new Set(lease.verifiedAddresses.map((address) => address.trim())),
  )
    .map((address) => ({ address, family: net.isIP(address) }))
    .filter((candidate): candidate is { address: string; family: 4 | 6 } =>
      candidate.family === 4 || candidate.family === 6,
    );
  if (pinnedAddresses.length !== lease.verifiedAddresses.length) {
    throw new OpenAICompatibleAdapterError("endpoint_network_unverified", "resolve");
  }
  const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
    const candidates =
      options.family === 4 || options.family === 6
        ? pinnedAddresses.filter((candidate) => candidate.family === options.family)
        : pinnedAddresses;
    const selected = candidates[0];
    if (!selected) {
      const error = new Error(
        "Pinned endpoint has no address for the requested family",
      ) as NodeJS.ErrnoException;
      error.code = "ENOTFOUND";
      callback(error, []);
      return;
    }
    if (options.all) {
      callback(null, candidates);
      return;
    }
    callback(null, selected.address, selected.family);
  };
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const bytes = bodyBytes(init.body);
  const headers = requestHeaders(init.headers);
  if (bytes && headers["content-length"] === undefined) {
    headers["content-length"] = String(bytes.byteLength);
  }
  const transport = url.protocol === "https:" ? https : http;
  let resolve!: (response: Response) => void;
  let reject!: (error: Error) => void;
  const response = new Promise<Response>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const request = transport.request(
    {
      protocol: url.protocol,
      hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: init.method ?? "GET",
      headers,
      lookup: pinnedLookup,
      ...(url.protocol === "https:" && net.isIP(hostname) === 0
        ? { servername: hostname }
        : {}),
      agent: false,
      signal: init.signal ?? undefined,
    },
    (incoming) => {
      const status = incoming.statusCode ?? 502;
      if (status < 200 || status > 599) {
        incoming.destroy();
        reject(new OpenAICompatibleAdapterError("upstream_protocol_error", "connect"));
        return;
      }
      const headers = responseHeaders(incoming.headers);
      try {
        if (NULL_BODY_STATUSES.has(status)) {
          incoming.resume();
          resolve(new Response(null, {
            status,
            statusText: incoming.statusMessage ?? "",
            headers,
          }));
          return;
        }
        const body = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
        resolve(new Response(body, {
          status,
          statusText: incoming.statusMessage ?? "",
          headers,
        }));
      } catch {
        incoming.destroy();
        reject(new OpenAICompatibleAdapterError("upstream_protocol_error", "connect"));
      }
    },
  );
  request.once("error", (error) => reject(error));
  if (bytes) request.write(bytes);
  request.end();
  return response;
}
