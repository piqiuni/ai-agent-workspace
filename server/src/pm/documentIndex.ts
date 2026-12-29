import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertFencedPath, McpSkillsError, readBoundedFile } from "../mcpSkills/fsFence.js";
import type { ProjectDocumentPaths } from "./projectDefinitionTypes.js";

export interface IndexedProjectDocument {
  path: string;
  kind: keyof ProjectDocumentPaths;
  title: string;
  digest: string;
  bytes: number;
  updatedAt: number;
  references: string[];
}

export interface DocumentIndexSnapshot {
  instanceId: string;
  revision: number;
  documents: IndexedProjectDocument[];
  invalidated: boolean;
  changes: Array<{ path: string; kind: "added" | "changed" | "deleted" }>;
  resetRequired: boolean;
  diagnostics: string[];
  scans: number;
  reads: number;
  watching: boolean;
}

interface CachedDocument {
  entry: IndexedProjectDocument;
  fingerprint: string;
}

const IGNORED = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  ".next",
  "coverage",
  ".vite",
  ".turbo",
  ".cache",
  "out",
  "tmp",
]);
const MAX_DOCUMENTS = 5000;
export const MAX_DOCUMENT_BYTES = 512 * 1024;

export function documentDigest(content: string): string {
  return `sha256:${crypto.createHash("sha256").update(content).digest("hex")}`;
}

/** Rebuildable metadata only: document bodies and editor drafts remain outside the index. */
export class ProjectDocumentIndex {
  private readonly instanceId = crypto.randomUUID();
  private documents = new Map<string, CachedDocument>();
  private watchers: fs.FSWatcher[] = [];
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private recovery: ReturnType<typeof setInterval> | undefined;
  private revision = 0;
  private scans = 0;
  private reads = 0;
  private diagnostics: string[] = [];
  private history: Array<{ revision: number; changes: DocumentIndexSnapshot["changes"] }> = [];
  private closed = false;
  private watching = false;

  constructor(
    readonly root: string,
    readonly paths: ProjectDocumentPaths,
    private readonly options: { debounceMs?: number; recoveryMs?: number; watch?: boolean } = {},
  ) {
    this.reconcile(true);
    if (options.watch !== false) {
      this.installWatchers();
      this.recovery = setInterval(() => this.periodicReconcile(), options.recoveryMs ?? 30_000);
      this.recovery.unref();
    }
  }

  snapshot(since?: number, instanceId?: string): DocumentIndexSnapshot {
    const validSince = since !== undefined && Number.isSafeInteger(since) && since >= 0;
    const oldest = this.history[0]?.revision ?? this.revision;
    const resetRequired = validSince && (instanceId !== this.instanceId || since > this.revision || since < oldest - 1);
    const changes = validSince && !resetRequired
      ? this.history.filter((batch) => batch.revision > since).flatMap((batch) => batch.changes)
      : [];
    return {
      instanceId: this.instanceId,
      revision: this.revision,
      documents: [...this.documents.values()].map(({ entry }) => ({ ...entry, references: [...entry.references] }))
        .sort((a, b) => a.path.localeCompare(b.path)),
      invalidated: validSince && (resetRequired || since !== this.revision),
      changes,
      resetRequired,
      diagnostics: [...this.diagnostics],
      scans: this.scans,
      reads: this.reads,
      watching: this.watching,
    };
  }

  notify(): void {
    if (this.closed) return;
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      this.reconcile(false);
    }, this.options.debounceMs ?? 75);
    this.debounce.unref();
  }

  recover(): void {
    if (this.closed) return;
    clearTimeout(this.debounce);
    this.debounce = undefined;
    this.reconcile(true);
    if (this.options.watch !== false) this.installWatchers();
  }

  private periodicReconcile(): void {
    if (this.closed) return;
    clearTimeout(this.debounce);
    this.debounce = undefined;
    this.reconcile(false);
    if (this.options.watch !== false && !this.watching) this.installWatchers();
  }

  read(relativePath: string): { path: string; content: string; digest: string; updatedAt: number } | null {
    const normalized = relativePath.replace(/\\/g, "/");
    if (!this.kindForPath(normalized)) {
      throw new McpSkillsError("Document is outside configured document paths", 403, "path_forbidden");
    }
    const absolute = path.resolve(this.root, normalized);
    assertFencedPath(this.root, absolute);
    const read = readBoundedFile(absolute, MAX_DOCUMENT_BYTES);
    return read ? { path: normalized, content: read.content, digest: documentDigest(read.content), updatedAt: read.mtimeMs } : null;
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.debounce);
    clearInterval(this.recovery);
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
    this.watching = false;
    this.documents.clear();
    this.history = [];
  }

  private roots(): Array<{ relative: string; kind: IndexedProjectDocument["kind"]; directory: boolean }> {
    return [
      ...Object.entries(this.paths).map(([kind, relative]) => ({
        relative: relative.replace(/\\/g, "/"),
        kind: kind as keyof ProjectDocumentPaths,
        directory: ["issues", "okr", "reviews", "milestones", "adr"].includes(kind),
      })),
    ];
  }

  private kindForPath(relative: string): IndexedProjectDocument["kind"] | null {
    if (!relative || relative.startsWith("/") || relative.split("/").some((part) => part === ".." || IGNORED.has(part))) return null;
    if (!relative.toLowerCase().endsWith(".md")) return null;
    for (const root of this.roots()) {
      if (relative === root.relative || (root.directory && relative.startsWith(`${root.relative}/`))) return root.kind;
    }
    return null;
  }

  private candidates(): Map<string, IndexedProjectDocument["kind"]> {
    const found = new Map<string, IndexedProjectDocument["kind"]>();
    let visited = 0;
    const walk = (relative: string, kind: IndexedProjectDocument["kind"], depth: number): void => {
      if (depth > 24 || found.size >= MAX_DOCUMENTS || ++visited > 20_000) {
        if (!this.diagnostics.includes("scan_limit_reached")) this.diagnostics.push("scan_limit_reached");
        return;
      }
      const absolute = path.resolve(this.root, relative);
      try {
        assertFencedPath(this.root, absolute);
        const stat = fs.lstatSync(absolute);
        if (stat.isSymbolicLink()) return;
        if (stat.isFile()) {
          if (this.kindForPath(relative)) found.set(relative, kind);
        } else if (stat.isDirectory()) {
          for (const child of fs.readdirSync(absolute).sort()) {
            if (visited > 20_000) break;
            if (!IGNORED.has(child)) walk(`${relative}/${child}`, kind, depth + 1);
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.diagnostics.push(`unreadable:${relative}`);
      }
    };
    for (const entry of this.roots()) walk(entry.relative, entry.kind, 0);
    return found;
  }

  private reconcile(force: boolean): void {
    if (this.closed) return;
    this.scans++;
    this.diagnostics = [];
    const next = new Map<string, CachedDocument>();
    const changes: DocumentIndexSnapshot["changes"] = [];
    for (const [relative, kind] of this.candidates()) {
      try {
        const absolute = path.resolve(this.root, relative);
        assertFencedPath(this.root, absolute);
        const stat = fs.lstatSync(absolute);
        const fingerprint = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
        const cached = this.documents.get(relative);
        if (!force && cached?.fingerprint === fingerprint) {
          next.set(relative, cached);
          continue;
        }
        const read = readBoundedFile(absolute, MAX_DOCUMENT_BYTES);
        if (!read) continue;
        this.reads++;
        const digest = documentDigest(read.content);
        const references = [...new Set([...read.content.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)]
          .map((match) => match[1]!).filter((ref) => ref.length <= 512))].slice(0, 200);
        const entry = {
          path: relative, kind, digest, bytes: read.bytes, updatedAt: read.mtimeMs, references,
          title: /^#\s+(.+)$/m.exec(read.content)?.[1]?.trim() ?? path.basename(relative),
        };
        next.set(relative, { entry, fingerprint });
        if (!cached || cached.entry.digest !== digest) changes.push({ path: relative, kind: cached ? "changed" : "added" });
      } catch {
        this.diagnostics.push(`unreadable:${relative}`);
      }
    }
    for (const relative of this.documents.keys()) {
      if (!next.has(relative)) changes.push({ path: relative, kind: "deleted" });
    }
    this.documents = next;
    if (changes.length || this.revision === 0) {
      this.revision++;
      this.history.push({ revision: this.revision, changes });
      if (this.history.length > 100) this.history.shift();
    }
  }

  private installWatchers(): void {
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
    this.watching = false;
    try {
      const watcher = fs.watch(this.root, { recursive: true, persistent: false }, (_event, filename) => {
        const relative = filename?.toString().replace(/\\/g, "/");
        if (relative?.split("/").some((part) => IGNORED.has(part))) return;
        this.notify();
      });
      watcher.on("error", () => {
        this.watching = false;
        this.notify();
      });
      this.watchers.push(watcher);
      this.watching = true;
    } catch {
      // Periodic digest reconciliation also covers platforms without recursive watchers.
      this.watching = false;
    }
  }
}
