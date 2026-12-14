import fs from "node:fs";
import path from "node:path";
import { assertFencedPath, atomicWriteFile, McpSkillsError, readBoundedFile } from "../../mcpSkills/fsFence.js";
import { documentDigest, MAX_DOCUMENT_BYTES } from "../documentIndex.js";
import { getProjectDocumentIndex } from "../documentIndexRegistry.js";
import { resolveProjectPmContext } from "../workspaceCoupling.js";
import { appendEvidence } from "./evidence.js";
import { parseOkrDocument } from "./parser.js";
import type { OkrDocument, OkrEvidence } from "./types.js";

export function getProjectOkr(userId: string, projectId: string): { documents: OkrDocument[]; diagnostics: string[] } {
  const index = getProjectDocumentIndex(userId, projectId);
  index.recover();
  const snapshot = index.snapshot();
  const documents: OkrDocument[] = [];
  const identities = new Set<string>();
  const diagnostics = [...snapshot.diagnostics];
  for (const entry of snapshot.documents.filter((candidate) => candidate.kind === "okr")) {
    try {
      const read = index.read(entry.path);
      if (!read) { diagnostics.push(`unreadable:${entry.path}`); continue; }
      const document = parseOkrDocument({ projectId, relativePath: entry.path, content: read.content });
      documents.push(document);
      diagnostics.push(...document.diagnostics.map((diagnostic) => `${entry.path}:${diagnostic}`));
    } catch { diagnostics.push(`unreadable:${entry.path}`); }
  }
  for (const document of documents) {
    for (const kr of document.objectives.flatMap((objective) => objective.keyResults)) {
      const identity = JSON.stringify([projectId, kr.cycle, kr.krId]);
      if (identities.has(identity)) diagnostics.push(`duplicate_kr_identity:${kr.cycle}:${kr.krId}`);
      identities.add(identity);
    }
  }
  return { documents, diagnostics };
}

export function appendProjectOkrEvidence(userId: string, projectId: string, input: {
  path: string;
  expectedDigest: string;
  event: OkrEvidence;
}): { document: OkrDocument; appended: boolean } {
  const context = resolveProjectPmContext(userId, projectId);
  if (!context.localRoot || !context.definition) {
    throw new McpSkillsError("Verified Markdown project source required", 409, "config_source_ambiguous");
  }
  const root = context.localRoot;
  const configured = context.definition.definition.documentPaths.okr.replace(/\\/g, "/");
  const relative = input.path.replace(/\\/g, "/");
  if (!relative.startsWith(`${configured}/`) || !relative.endsWith(".md") || relative.split("/").includes("..")) {
    throw new McpSkillsError("Document is outside configured OKR path", 403, "path_forbidden");
  }
  const absolute = path.resolve(root, relative);
  assertFencedPath(root, absolute);
  const read = readBoundedFile(absolute, MAX_DOCUMENT_BYTES);
  if (!read) throw new McpSkillsError("OKR document not found", 404, "not_found");
  const document = parseOkrDocument({ projectId, relativePath: relative, content: read.content });
  if (document.digest !== input.expectedDigest) throw new McpSkillsError("OKR document changed", 409, "revision_conflict");
  if (document.diagnostics.length) throw new McpSkillsError("Resolve OKR document diagnostics before appending", 409, "okr_identity_mismatch");
  const matches = document.objectives.flatMap((objective) => objective.keyResults).filter((kr) =>
    kr.projectId === input.event.projectId && kr.cycle === input.event.cycle && kr.krId === input.event.krId);
  if (input.event.projectId !== projectId || matches.length !== 1) {
    throw new McpSkillsError("Evidence must identify one KR in this document", 409, "okr_identity_mismatch");
  }
  const project = getProjectOkr(userId, projectId);
  if (project.diagnostics.length) {
    throw new McpSkillsError("Complete valid OKR document scan required", 409, "okr_scan_incomplete");
  }
  const projectMatches = project.documents
    .flatMap((entry) => entry.objectives.flatMap((objective) => objective.keyResults))
    .filter((kr) => kr.cycle === input.event.cycle && kr.krId === input.event.krId);
  if (projectMatches.length !== 1) {
    throw new McpSkillsError("KR identity is ambiguous across project documents", 409, "okr_identity_mismatch");
  }
  const result = appendEvidence(read.content, input.event);
  if (Buffer.byteLength(result.content) > MAX_DOCUMENT_BYTES) throw new McpSkillsError("OKR document too large", 413, "payload_too_large");
  const candidate = parseOkrDocument({ projectId, relativePath: relative, content: result.content });
  if (candidate.diagnostics.length) {
    throw new McpSkillsError("Evidence would make the OKR document invalid", 400, "okr_evidence_invalid");
  }
  if (result.appended) {
    // Check immediately before the synchronous atomic replacement, preserving all original bytes.
    assertFencedPath(root, absolute);
    if (documentDigest(fs.readFileSync(absolute, "utf8")) !== input.expectedDigest) {
      throw new McpSkillsError("OKR document changed", 409, "revision_conflict");
    }
    atomicWriteFile(absolute, result.content, fs.statSync(absolute).mode & 0o777);
    getProjectDocumentIndex(userId, projectId).notify();
  }
  return { document: candidate, appended: result.appended };
}
