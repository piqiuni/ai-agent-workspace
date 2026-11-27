import { spawn } from "node:child_process";

const alias = process.argv[2] || "ali";
const remote = "PATH=$HOME/.local/bin:$PATH exec codex app-server proxy";
const child = spawn(
  "ssh",
  ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=12", "--", alias, remote],
  { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
);

child.stdout.on("data", (data) => process.stdout.write(`OUT ${data}`));
child.stderr.on("data", (data) => process.stdout.write(`ERR ${data}`));
child.on("exit", (code, signal) => console.log("EXIT", code, signal));

child.stdin.write(
  `${JSON.stringify({
    id: 1,
    method: "initialize",
    params: {
      clientInfo: { name: "probe", title: "probe", version: "1" },
      capabilities: { experimentalApi: true },
    },
  })}\n`,
);

console.log("spawned", alias, remote);

setTimeout(() => {
  console.log("giving up");
  child.kill();
}, 12000);
