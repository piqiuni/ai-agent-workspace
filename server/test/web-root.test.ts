import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { resolveWebRoot } from "../src/webRoot.ts";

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
