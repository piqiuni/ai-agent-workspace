// P0 probe: for each SSH alias, can we speak app-server JSON-RPC through
// `codex app-server proxy`? Prints version, thread count and whether the daemon
// refuses resume because another client owns the thread.
import { spawn } from "node:child_process";
import readline from "node:readline";

const ALIASES = (process.env.PROBE_ALIASES || "ali,zgca,zgca_gpu,zgca_cpu,tencent")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

const REMOTE = "sh -c 'PATH=$HOME/.local/bin:$PATH exec codex app-server proxy'";

function probe(alias) {
  return new Promise((resolve) => {
    const child = spawn(
      "ssh",
      ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=12", "--", alias, REMOTE],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    const pending = new Map();
    let nextId = 1;
    let stderr = "";
    const done = (result) => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      resolve(result);
    };
    const timer = setTimeout(() => done({ alias, ok: false, error: "timeout" }), 30_000);
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const lines = readline.createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.method) return;
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message || "rpc error"));
      else entry.resolve(message.result);
    });
    const request = (method, params = {}) => {
      const id = nextId++;
      return new Promise((res, rej) => {
        pending.set(id, { resolve: res, reject: rej });
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    };

    (async () => {
      const init = await request("initialize", {
        clientInfo: { name: "codex_hub_probe", title: "probe", version: "0.0.1" },
        capabilities: { experimentalApi: true },
      });
      child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
      const list = await request("thread/list", {
        limit: 3,
        sortKey: "updated_at",
        sortDirection: "desc",
        useStateDbOnly: false,
      });
      const threads = Array.isArray(list.data) ? list.data : [];
      let resume = "n/a";
      if (threads[0]?.id) {
        try {
          await request("thread/resume", { threadId: threads[0].id });
          resume = "free";
        } catch (error) {
          resume = /active writer/i.test(error.message) ? "owned-by-desktop" : `error:${error.message}`;
        }
      }
      clearTimeout(timer);
      done({
        alias,
        ok: true,
        version: init?.userAgent ?? null,
        codexHome: init?.codexHome ?? null,
        threads: threads.length,
        firstTitle: String(threads[0]?.preview ?? "").split("\n")[0].slice(0, 40),
        resume,
      });
    })().catch((error) => {
      clearTimeout(timer);
      done({ alias, ok: false, error: error.message, stderr: stderr.trim().slice(0, 200) });
    });
  });
}

const results = [];
for (const alias of ALIASES) {
  const result = await probe(alias);
  results.push(result);
  console.log(JSON.stringify(result));
}

const usable = results.filter((entry) => entry.ok);
console.log(`usable ${usable.length}/${results.length}: ${usable.map((entry) => entry.alias).join(",")}`);
