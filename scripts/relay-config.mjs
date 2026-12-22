#!/usr/bin/env node

import { accessSync, constants } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const command = args[0] && !args[0].startsWith("--") ? args[0] : "validate";

function option(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function emit(value, stream = process.stdout) {
  stream.write(`${JSON.stringify(value, null, 2)}\n`);
}

if (command !== "validate" && command !== "summary") {
  emit({ ok: false, code: "invalid_command", message: "use validate or summary" }, process.stderr);
  process.exit(2);
}

const configFile = option("--config");
if (!configFile) {
  emit({ ok: false, code: "config_required", message: "--config <path> is required" }, process.stderr);
  process.exit(2);
}

const builtModule = path.join(root, "relay", "dist", "src", "selfHostConfig.js");
let configModule;
let controlSecretModule;
let protectedFileModule;
try {
  configModule = await import(pathToFileURL(builtModule).href);
  controlSecretModule = await import(
    pathToFileURL(path.join(root, "relay", "dist", "src", "controlSecret.js")).href
  );
  protectedFileModule = await import(
    pathToFileURL(path.join(root, "relay", "dist", "src", "protectedFile.js")).href
  );
} catch (error) {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  emit(
    {
      ok: false,
      code: "relay_build_required",
      message: "run `npm --prefix relay run build` before validating a self-host config",
      ...(code === "ERR_MODULE_NOT_FOUND" ? {} : { reason: "module_import_failed" }),
    },
    process.stderr,
  );
  process.exit(1);
}

try {
  const config = configModule.loadSelfHostConfig(path.resolve(configFile));
  const summary = configModule.summarizeSelfHostConfig(config);
  let tlsFilesReadable = null;
  let tlsPrivateKeyProtected = null;
  if (args.includes("--check-files") && config.listen.tls) {
    try {
      accessSync(config.listen.tls.certFile, constants.R_OK);
      accessSync(config.listen.tls.keyFile, constants.R_OK);
      tlsFilesReadable = true;
    } catch {
      tlsFilesReadable = false;
    }
    if (tlsFilesReadable) {
      try {
        protectedFileModule.readBoundedRegularFile(config.listen.tls.certFile, {
          minBytes: 1,
          maxBytes: 4 * 1024 * 1024,
          requireProtected: false,
        });
        protectedFileModule.readBoundedRegularFile(config.listen.tls.keyFile, {
          minBytes: 1,
          maxBytes: 4 * 1024 * 1024,
          requireProtected: true,
        });
        tlsPrivateKeyProtected = true;
      } catch {
        tlsPrivateKeyProtected = false;
      }
    }
  }
  let controlSecretValid = null;
  if (args.includes("--check-files") && config.gatewayControl) {
    try {
      controlSecretModule.loadGatewayControlSecret(config.gatewayControl.sharedSecretFile);
      controlSecretValid = true;
    } catch {
      controlSecretValid = false;
    }
  }
  const filesOk =
    tlsFilesReadable !== false &&
    tlsPrivateKeyProtected !== false &&
    controlSecretValid !== false;
  emit({
    ok: filesOk,
    command,
    summary,
    ...(tlsFilesReadable === null ? {} : { tlsFilesReadable }),
    ...(tlsPrivateKeyProtected === null ? {} : { tlsPrivateKeyProtected }),
    ...(controlSecretValid === null ? {} : { controlSecretValid }),
  });
  if (!filesOk) process.exitCode = 1;
} catch (error) {
  const known = error instanceof configModule.SelfHostConfigError;
  emit(
    {
      ok: false,
      code: known ? error.code : "config_invalid",
      ...(known ? { path: error.path, message: error.message } : {}),
    },
    process.stderr,
  );
  process.exitCode = 1;
}
