import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertFencedPath, readBoundedFile } from "../mcpSkills/fsFence.js";
import {
  ProjectDefinitionError,
  type ProjectDefinitionDiagnostic,
  type ProjectDefinitionSource,
  type ProjectDefinitionV2,
} from "./projectDefinitionTypes.js";
import {
  defaultDocumentPaths,
  mergeProjectDefinitionSources,
  parseLegacyPmJson,
  parseProjectYaml,
  ProjectDefinitionSyntaxError,
  type ParsedLegacyPmJson,
  type ParsedProjectYaml,
} from "./projectDefinitionYaml.js";

const MAX_PROJECT_DEFINITION_BYTES = 512 * 1024;

export interface ExistingProjectDefinitionFile {
  path: ".sovrel/project.yaml" | ".sovrel/pm.json";
  bytes: number;
  digest: string;
}

export interface ProjectDefinitionSourceSnapshot {
  source: ProjectDefinitionSource;
  definition: ProjectDefinitionV2;
  identity: {
    hubProjectId: string;
    documentProjectId: string;
    matches: boolean;
  };
  conflicts: Array<{
    code:
      | "project_id_mismatch"
      | "legacy_project_id_conflict"
      | "legacy_path_conflict";
    field: "projectId" | "documentPaths.roadmap" | "documentPaths.issues";
    message: string;
    projectYamlValue: string | null;
    hubOrLegacyValue: string | null;
  }>;
  diagnostics: ProjectDefinitionDiagnostic[];
  files: ExistingProjectDefinitionFile[];
}

export function readProjectDefinitionSource(
  repoRoot: string,
  hubProject: { id: string; name: string },
): ProjectDefinitionSourceSnapshot {
  const root = path.resolve(repoRoot);
  const projectYamlPath = path.join(root, ".sovrel", "project.yaml");
  const legacyPmPath = path.join(root, ".sovrel", "pm.json");
  assertFencedPath(root, projectYamlPath);
  assertFencedPath(root, legacyPmPath);

  const projectYamlRead = readBoundedFile(projectYamlPath, MAX_PROJECT_DEFINITION_BYTES);
  const legacyRead = readBoundedFile(legacyPmPath, MAX_PROJECT_DEFINITION_BYTES);

  let projectYaml: ParsedProjectYaml | null = null;
  let legacy: ParsedLegacyPmJson | null = null;
  if (projectYamlRead) {
    try {
      projectYaml = parseProjectYaml(projectYamlRead.content);
    } catch (error) {
      throw mapSyntaxError(error, ".sovrel/project.yaml");
    }
  }
  if (legacyRead) {
    try {
      legacy = parseLegacyPmJson(legacyRead.content);
    } catch (error) {
      throw mapSyntaxError(error, ".sovrel/pm.json");
    }
  }

  const files: ExistingProjectDefinitionFile[] = [];
  if (projectYamlRead) {
    files.push({
      path: ".sovrel/project.yaml",
      bytes: projectYamlRead.bytes,
      digest: digest(projectYamlRead.content),
    });
  }
  if (legacyRead) {
    files.push({
      path: ".sovrel/pm.json",
      bytes: legacyRead.bytes,
      digest: digest(legacyRead.content),
    });
  }

  if (!projectYaml) {
    if (legacy) {
      return {
        source: "legacy-pm-v1",
        definition: {
          schemaVersion: 2,
          projectId: hubProject.id,
          name: legacy.projectName ?? hubProject.name,
          areas: [],
          goals: [],
          scope: null,
          documentPaths: legacy.documentPaths,
        },
        identity: {
          hubProjectId: hubProject.id,
          documentProjectId: hubProject.id,
          matches: true,
        },
        conflicts: [],
        diagnostics: [
          {
            code: "legacy_name_ignored",
            field: "source",
            message: "legacy-pm-v1 is readable but has no v2 semantic fields",
          },
        ],
        files,
      };
    }
    return {
      source: "default",
      definition: {
        schemaVersion: 2,
        projectId: hubProject.id,
        name: hubProject.name,
        areas: [],
        goals: [],
        scope: null,
        documentPaths: defaultDocumentPaths(),
      },
      identity: {
        hubProjectId: hubProject.id,
        documentProjectId: hubProject.id,
        matches: true,
      },
      conflicts: [],
      diagnostics: [],
      files,
    };
  }

  let merged: {
    definition: ProjectDefinitionV2;
    conflicts: ProjectDefinitionSourceSnapshot["conflicts"];
    diagnostics: ProjectDefinitionDiagnostic[];
  };
  try {
    const result = mergeProjectDefinitionSources(projectYaml, legacy);
    merged = {
      definition: result.definition,
      conflicts: result.conflicts,
      diagnostics: result.diagnostics,
    };
  } catch (error) {
    throw mapSyntaxError(error, ".sovrel/project.yaml");
  }

  const identity = {
    hubProjectId: hubProject.id,
    documentProjectId: projectYaml.projectId,
    matches: projectYaml.projectId === hubProject.id,
  };
  if (!identity.matches) {
    merged.conflicts.unshift({
      code: "project_id_mismatch",
      field: "projectId",
      message: "project.yaml.projectId does not match the bound Hub Project",
      projectYamlValue: projectYaml.projectId,
      hubOrLegacyValue: hubProject.id,
    });
  }

  return {
    source: "project-v2",
    definition: merged.definition,
    identity,
    conflicts: merged.conflicts,
    diagnostics: merged.diagnostics,
    files,
  };
}

export function assertProjectDefinitionReadable(
  snapshot: ProjectDefinitionSourceSnapshot,
): ProjectDefinitionSourceSnapshot {
  if (snapshot.conflicts.length > 0) {
    throw new ProjectDefinitionError(
      "project.yaml and its bound Project do not form one unambiguous definition source",
      409,
      "config_source_conflict",
      {
        conflicts: snapshot.conflicts,
        identity: snapshot.identity,
        source: snapshot.source,
      },
    );
  }
  return snapshot;
}

export function projectDefinitionDigest(value: unknown): string {
  return digest(JSON.stringify(value));
}

export function projectFileDigest(content: string): string {
  return digest(content);
}

export function projectDefinitionSourceLabel(
  source: ProjectDefinitionSource | "unknown",
): string {
  if (source === "project-v2") return ".sovrel/project.yaml";
  if (source === "legacy-pm-v1") return ".sovrel/pm.json";
  return "project defaults";
}

function digest(content: string): string {
  return `sha256:${cryptoHash(content)}`;
}

function cryptoHash(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function mapSyntaxError(error: unknown, file: string): ProjectDefinitionError {
  if (error instanceof ProjectDefinitionSyntaxError) {
    return new ProjectDefinitionError(error.message, error.status, error.code, {
      ...error.details,
      file,
    });
  }
  if (error instanceof ProjectDefinitionError) return error;
  return new ProjectDefinitionError(
    "project definition source could not be read",
    500,
    "internal_error",
    { file },
  );
}

export function pathExistsAsDirectory(absPath: string): boolean {
  try {
    const stat = fs.lstatSync(absPath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}
