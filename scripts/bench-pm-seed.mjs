// Run in an isolated child before Gateway startup; imports bind to CODEX_HUB_DATA once.
import path from "node:path";
import { generateDataset, hashTree, treeDigest } from "./bench-pm-dataset.mjs";

const [root, count = "100", tasks = "100"] = process.argv.slice(2);
if (!root || !process.env.CODEX_HUB_DATA) throw new Error("An isolated root and CODEX_HUB_DATA are required");
const manifest = generateDataset(root, { projects: Number(count), tasksPerProject: Number(tasks) });
const db = await import("../server/dist/db.js");
const bindings = await import("../server/dist/db/pmBindings.js");
const auth = await import("../server/dist/auth.js");
const user = db.createUser({ id: "pm-benchmark-user", username: "pm-benchmark", passwordHash: "unused", role: "admin" });
db.insertHost(user.id, "pm-benchmark-local", { name: "Isolated local fixture", kind: "local", enabled: true });
for (const project of manifest.projects) {
  const cwd = path.join(root, project.directory);
  const workspaceId = `workspace-${project.projectId}`;
  db.insertProject(user.id, project.projectId, `Project ${project.directory.slice(-3)}`);
  db.insertWorkspace({ id: workspaceId, userId: user.id, projectId: project.projectId,
    hostId: "pm-benchmark-local", cwd, branch: null, kind: "checkout", parentWorkspaceId: null });
  db.savePathMapping({ userId: user.id, hostId: "pm-benchmark-local", workspaceId,
    localRoot: cwd, hostRoot: cwd, state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: root, verifiedAt: Date.now(), errorCode: null, error: null });
  bindings.setProjectDefinitionWorkspace(user.id, project.projectId, workspaceId);
}
const hashes = hashTree(root);
process.stdout.write(JSON.stringify({
  manifest, sourceDigest: treeDigest(hashes), fileCount: Object.keys(hashes).length,
  session: auth.createSessionToken(user.id),
}));
