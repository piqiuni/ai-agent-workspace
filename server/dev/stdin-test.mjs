import { spawn } from "node:child_process";

const cmd = process.argv[2] || "cat";
const child = spawn("ssh", ["-T", "-o", "BatchMode=yes", "ali", cmd], {
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});
child.stdout.on("data", (data) => console.log("OUT", JSON.stringify(data.toString())));
child.stderr.on("data", (data) => console.log("ERR", JSON.stringify(data.toString())));
child.on("exit", (code) => console.log("EXIT", code));
child.stdin.write("hello\n");
setTimeout(() => child.kill(), 8000);
