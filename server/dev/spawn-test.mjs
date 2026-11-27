import { spawn } from "node:child_process";

console.log("spawning ssh");
const child = spawn("ssh", ["-T", "-o", "BatchMode=yes", "ali", "echo hi"], {
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});
child.stdout.on("data", (data) => console.log("OUT", data.toString().trim()));
child.stderr.on("data", (data) => console.log("ERR", data.toString().trim()));
child.on("error", (error) => console.log("SPAWN ERROR", error.message));
child.on("exit", (code) => console.log("EXIT", code));
setTimeout(() => {
  console.log("timeout kill");
  child.kill();
}, 15000);
