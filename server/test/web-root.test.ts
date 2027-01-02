import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  resolveContainedWebFile,
  resolveWebRoot,
} from "../src/webRoot.ts";

function tempRoot(t: test.TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-web-root-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeIndex(directory: string): void {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "index.html"), "<!doctype html>");
}

test("packaged Gateway finds its sibling web directory from an unrelated cwd", (t) => {
  const root = tempRoot(t);
  const unrelated = path.join(root, "launch");
  const moduleUrl = pathToFileURL(path.join(root, "gateway", "server", "dist", "env.js"));
  const packagedWeb = path.join(root, "gateway", "web");
  fs.mkdirSync(unrelated, { recursive: true });
  writeIndex(packagedWeb);
  fs.writeFileSync(path.join(root, "gateway", "version.json"), "{\"version\":\"0.1.93\"}\n");

  assert.equal(
    resolveWebRoot({ cwd: unrelated, moduleUrl }),
    packagedWeb,
  );
});

test("source build prefers web/dist over the unbuilt Vite index", (t) => {
  const root = tempRoot(t);
  const moduleUrl = pathToFileURL(path.join(root, "repo", "server", "dist", "env.js"));
  writeIndex(path.join(root, "repo", "web"));
  const dist = path.join(root, "repo", "web", "dist");
  writeIndex(dist);

  assert.equal(resolveWebRoot({ cwd: root, moduleUrl }), dist);
});

test("an unbuilt source checkout never exposes its Vite web source directory", (t) => {
  const root = tempRoot(t);
  const moduleUrl = pathToFileURL(path.join(root, "repo", "server", "dist", "env.js"));
  writeIndex(path.join(root, "repo", "web"));

  assert.equal(
    resolveWebRoot({ cwd: root, moduleUrl }),
    path.join(root, "web", "dist"),
  );
});

test("explicit web root wins and is resolved relative to the launch directory", (t) => {
  const root = tempRoot(t);
  const explicit = path.join(root, "override");
  writeIndex(explicit);

  assert.equal(
    resolveWebRoot({
      override: "override",
      cwd: root,
      moduleUrl: pathToFileURL(path.join(root, "unrelated", "env.js")),
    }),
    explicit,
  );
});

test("gzip static lookup only accepts regular visible files below webDir", (t) => {
  const root = tempRoot(t);
  const web = path.join(root, "web");
  const assets = path.join(web, "assets");
  const file = path.join(assets, "app.js");
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(file, "console.log('ok')");

  assert.equal(resolveContainedWebFile(web, "/assets/app.js"), file);
  for (const requestPath of [
    "/../web-secrets/config.json",
    "/%2e%2e/web-secrets/config.json",
    "/assets/%2e%2e/%2e%2e/web-secrets/config.json",
    "/assets\\..\\web-secrets\\config.json",
    "/.env",
    "/assets//app.js",
  ]) {
    assert.equal(resolveContainedWebFile(web, requestPath), null, requestPath);
  }
});

test("gzip static lookup rejects a realpath that escapes through a symlink", () => {
  const root = path.resolve("fixture", "web");
  const file = path.resolve(root, "assets", "app.js");
  const realRoot = path.resolve("real", "web");
  const outside = path.resolve("real", "web-secrets", "config.json");
  const map = new Map([
    [root, realRoot],
    [file, outside],
  ]);

  assert.equal(
    resolveContainedWebFile(root, "/assets/app.js", (candidate) => {
      const resolved = map.get(path.resolve(candidate));
      if (!resolved) throw new Error("fixture missing");
      return resolved;
    }),
    null,
  );
});

test("invalid explicit web root fails with the checked path", (t) => {
  const root = tempRoot(t);
  const missing = path.join(root, "missing");

  assert.throws(
    () => resolveWebRoot({ override: missing, cwd: root }),
    (error: Error) =>
      error.message.includes("CODEX_HUB_WEB does not contain index.html") &&
      error.message.includes(missing),
  );
});

test("unbuilt development layouts retain the legacy cwd fallback", (t) => {
  const root = tempRoot(t);
  const expected = path.join(root, "web", "dist");

  assert.equal(
    resolveWebRoot({
      cwd: root,
      moduleUrl: pathToFileURL(path.join(root, "server", "src", "env.ts")),
    }),
    expected,
  );
});
