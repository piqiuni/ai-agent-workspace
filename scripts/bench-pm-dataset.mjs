import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DATASET_VERSION = "pm-scale-v1";
export const STATUSES = ["ready", "backlog", "in_progress", "review", "blocked", "done", "inbox", "cancelled"];

export function stableProjectId(index) {
  if (!Number.isInteger(index) || index < 0 || index > 9999) throw new Error("Invalid project index");
  return `25600000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
}

export function canonicalItem(projectId, ref) {
  return `sovrel-ref:v1:${JSON.stringify([projectId, "work-item", "markdown", ref])}`;
}

export function taskTitle(projectIndex, taskIndex) {
  return `Project ${String(projectIndex + 1).padStart(3, "0")} task ${String(taskIndex + 1).padStart(3, "0")}`;
}

export function taskSource(projectIndex, taskIndex, { legacy = false } = {}) {
  const ref = `MD-${String(taskIndex + 1).padStart(3, "0")}`;
  const status = legacy ? STATUSES[taskIndex % 6] : STATUSES[taskIndex % STATUSES.length];
  const dependency = taskIndex > 0 && taskIndex % 7 === 0
    ? `[MD-${String(taskIndex).padStart(3, "0")}]` : "[]";
  const lines = [
    "---", `id: ${ref}`, `title: ${taskTitle(projectIndex, taskIndex)}`,
    `type: ${legacy ? "feature" : "task"}`, "phase: M1",
    `status: ${status} # preserve this comment`, `priority: p${taskIndex % 4}`,
    "ownerFiles: []", `dependsOn: ${dependency}`, "parentRef: null", "githubIssue: null",
    "labels: [baseline]", "customNotes: |", "  Preserve unknown YAML",
    "  Unicode fixture: \u9879\u76ee \u00e9",
    "---", "", `## ${taskTitle(projectIndex, taskIndex)}`, "",
    "User-owned prose: \u7814\u7a76\u8bb0\u5f55 / caf\u00e9. Never normalize or discard.", "",
    "## Acceptance Criteria (DoD)", "", "- [ ] Review the result", "- [x] Preserve the source", "",
    "[Source](../../docs/PROJECT.md)", "",
  ];
  const newline = taskIndex % 3 === 0 ? "\r\n" : "\n";
  const bom = taskIndex % 5 === 0 ? "\uFEFF" : "";
  return bom + lines.join(newline);
}

function write(root, relative, content) {
  const absolute = path.join(root, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content, { flag: "wx" });
}

/** Deterministic bytes and references; no wall-clock time, machine path or random seed in files. */
export function generateDataset(root, { projects = 100, tasksPerProject = 100, legacy = false } = {}) {
  if (!Number.isInteger(projects) || projects < 1 || projects > 1000 ||
      !Number.isInteger(tasksPerProject) || tasksPerProject < 1 || tasksPerProject > 500) {
    throw new Error("Dataset requires 1..1000 projects and 1..500 tasks per project");
  }
  fs.mkdirSync(root, { recursive: true });
  const manifest = [];
  for (let i = 0; i < projects; i++) {
    const directory = `project-${String(i + 1).padStart(3, "0")}`;
    const projectId = stableProjectId(i);
    const projectRoot = path.join(root, directory);
    if (legacy) {
      write(projectRoot, ".sovrel/pm.json", `${JSON.stringify({ schemaVersion: 1, mdRoot: ".sovrel", roadmapPath: "docs/roadmap.md" })}\n`);
    } else {
      write(projectRoot, ".sovrel/project.yaml", [
        "schemaVersion: 2", `projectId: "${projectId}"`, `name: "Project ${i + 1}"`,
        "areas: []", "goals: []", 'scope: "Portable non-code fixture"', "documentPaths:",
        '  project: "docs/PROJECT.md"', '  roadmap: "docs/roadmap.md"', '  issues: ".sovrel/issues"', "",
      ].join("\n"));
    }
    write(projectRoot, "docs/PROJECT.md", `# Project ${i + 1}\n\nPortable non-code project.\n`);
    write(projectRoot, "docs/roadmap.md", "# Roadmap\n\n## M1 Baseline\n\nStable project references.\n");
    const refs = [];
    for (let j = 0; j < tasksPerProject; j++) {
      const ref = `MD-${String(j + 1).padStart(3, "0")}`;
      write(projectRoot, `.sovrel/issues/${String(j + 1).padStart(3, "0")}-task.md`, taskSource(i, j, { legacy }));
      refs.push(canonicalItem(projectId, ref));
    }
    manifest.push({ projectId, directory, refs });
  }
  return { version: DATASET_VERSION, projects: manifest, tasksPerProject };
}

/** Relative-path hashes intentionally exclude mtimes and temporary root locations. */
export function hashTree(root) {
  const hashes = {};
  const walk = (relative) => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const next = path.posix.join(relative, entry.name);
      if (entry.isSymbolicLink()) throw new Error("Fixture tree must not contain symbolic links");
      if (entry.isDirectory()) walk(next);
      else if (entry.isFile()) hashes[next] = crypto.createHash("sha256").update(fs.readFileSync(path.join(root, next))).digest("hex");
    }
  };
  walk("");
  return hashes;
}

export function treeDigest(hashes) {
  return crypto.createHash("sha256").update(JSON.stringify(Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b)))).digest("hex");
}
