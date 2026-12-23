import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadStunConfig, StunConfigError } from "./config.mjs";

const MAX_HEALTH_BODY_BYTES = 4096;

function emitFailure(code) {
  process.stderr.write(
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      event: "stun_healthcheck_failed",
      code,
    })}\n`,
  );
}

export function checkHealth(config, { timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const request = http.request(
      {
        host: config.health.host,
        port: config.health.port,
        path: "/readyz",
        method: "GET",
        agent: false,
        headers: {
          Accept: "application/json",
          Connection: "close",
        },
      },
      (response) => {
        const chunks = [];
        let bytes = 0;
        response.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > MAX_HEALTH_BODY_BYTES) {
            response.destroy();
            finish({ ok: false, code: "health_body_too_large" });
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          if (response.statusCode !== 200) {
            finish({ ok: false, code: "health_not_ready" });
            return;
          }
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            finish(
              payload && payload.ready === true
                ? { ok: true, code: null }
                : { ok: false, code: "health_not_ready" },
            );
          } catch {
            finish({ ok: false, code: "health_json_invalid" });
          }
        });
        response.on("error", () => finish({ ok: false, code: "healthcheck_failed" }));
      },
    );

    request.setTimeout(timeoutMs, () => {
      request.destroy();
      finish({ ok: false, code: "health_timeout" });
    });
    request.on("error", () => finish({ ok: false, code: "healthcheck_failed" }));
    request.end();
  });
}

export async function runHealthcheck(env = process.env) {
  let config;
  try {
    config = loadStunConfig(env.SOVREL_STUN_CONFIG_FILE);
  } catch (error) {
    return {
      ok: false,
      code: error instanceof StunConfigError ? error.code : "config_unreadable",
    };
  }
  return checkHealth(config);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const current = path.resolve(fileURLToPath(import.meta.url));
  const entry = path.resolve(process.argv[1]);
  return process.platform === "win32"
    ? current.toLowerCase() === entry.toLowerCase()
    : current === entry;
}

if (isMainModule()) {
  runHealthcheck()
    .then((result) => {
      if (!result.ok) {
        emitFailure(result.code);
        process.exitCode = 1;
      }
    })
    .catch(() => {
      emitFailure("healthcheck_failed");
      process.exitCode = 1;
    });
}
