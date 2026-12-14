import type {
  ProjectArea,
  ProjectDefinitionConflict,
  ProjectDocumentPaths,
  ProjectDocumentPathsPatch,
  ProjectGoal,
} from "./projectDefinitionTypes.js";

export interface ParsedProjectYaml {
  schemaVersion: 2;
  projectId: string;
  name: string;
  areas: ProjectArea[];
  goals: ProjectGoal[];
  scope: string | null;
  documentPaths: ProjectDocumentPathsPatch;
  unknownKeys: string[];
}

export interface ParsedLegacyPmJson {
  schemaVersion: 1;
  projectName: string | null;
  projectId: string | null;
  documentPaths: ProjectDocumentPaths;
}

export interface MergedProjectDefinition {
  definition: {
    schemaVersion: 2;
    projectId: string;
    name: string;
    areas: ProjectArea[];
    goals: ProjectGoal[];
    scope: string | null;
    documentPaths: ProjectDocumentPaths;
  };
  conflicts: ProjectDefinitionConflict[];
  diagnostics: Array<
    | { code: "unknown_yaml_key"; field: string; message: string }
    | { code: "legacy_name_ignored"; field: "name"; message: string }
  >;
}

export class ProjectDefinitionSyntaxError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    code: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ProjectDefinitionSyntaxError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|[\\/]{1,2}|\/\/)/;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;
const DOCUMENT_KEYS = [
  "project",
  "roadmap",
  "issues",
  "okr",
  "reviews",
  "milestones",
  "adr",
  "agents",
  "changelog",
] as const;

export function defaultDocumentPaths(
  overrides: ProjectDocumentPathsPatch = {},
): ProjectDocumentPaths {
  const defaults: ProjectDocumentPaths = {
    project: "docs/PROJECT.md",
    roadmap: "docs/roadmap.md",
    issues: ".sovrel/issues",
    okr: "docs/okr",
    reviews: "docs/reviews",
    milestones: "docs/milestones",
    adr: "docs/adr",
    agents: "AGENTS.md",
    changelog: "CHANGELOG.md",
  };
  for (const key of DOCUMENT_KEYS) {
    const value = overrides[key];
    if (value !== undefined) defaults[key] = normalizeProjectRelativePath(value, key);
  }
  return defaults;
}

export function normalizeProjectRelativePath(raw: unknown, label: string): string {
  if (typeof raw !== "string") {
    throw new ProjectDefinitionSyntaxError(
      `${label} must be a relative path string`,
      400,
      "validation_failed",
      { field: label },
    );
  }
  let value = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  while (value.startsWith("./")) value = value.slice(2);
  if (
    !value ||
    value.length > 500 ||
    CONTROL_CHAR.test(value) ||
    ABSOLUTE_PATH.test(value) ||
    value.split("/").some((part) => !part || part === "." || part === "..") ||
    value === ".git" ||
    value.startsWith(".git/")
  ) {
    throw new ProjectDefinitionSyntaxError(
      `${label} must be a safe repository-relative path`,
      403,
      "path_forbidden",
      { field: label, value: value },
    );
  }
  return value;
}

export function parseProjectYaml(raw: string): ParsedProjectYaml {
  const source = raw.replace(/^\uFEFF/, "");
  const lines = source.split(/\r?\n/);
  const top: Record<string, unknown> = {};
  const unknownKeys: string[] = [];

  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim() || line.trimStart().startsWith("#")) {
      index += 1;
      continue;
    }
    if (/^\s/.test(line)) {
      throw syntaxError("top-level project.yaml entries must not be indented");
    }
    const pair = splitKeyValue(line);
    if (!pair) throw syntaxError(`invalid project.yaml line ${index + 1}`);
    if (pair.value !== "") {
      top[pair.key] = parseScalar(pair.value);
      index += 1;
      continue;
    }

    const blockStart = index + 1;
    let blockEnd = blockStart;
    while (blockEnd < lines.length) {
      const candidate = lines[blockEnd]!;
      if (!candidate.trim()) {
        blockEnd += 1;
        continue;
      }
      const indent = indentation(candidate);
      if (indent === 0) break;
      blockEnd += 1;
    }
    const block = lines.slice(blockStart, blockEnd);
    if (pair.key === "areas" || pair.key === "goals") {
      top[pair.key] = parseScalarList(block, pair.key);
    } else if (pair.key === "documentPaths") {
      top[pair.key] = parseScalarMap(block);
    } else {
      unknownKeys.push(pair.key);
    }
    index = blockEnd;
  }

  if (top.schemaVersion !== 2) {
    throw new ProjectDefinitionSyntaxError(
      "project.yaml schemaVersion must be 2",
      400,
      "unsupported_schema_version",
      { source: ".sovrel/project.yaml", schemaVersion: top.schemaVersion ?? null },
    );
  }
  const projectId = requiredString(top.projectId, "projectId");
  const name = requiredString(top.name, "name");
  if (name.length > 200) throw syntaxError("project.yaml name is too long");
  const scope =
    top.scope === undefined || top.scope === null
      ? null
      : requiredString(top.scope, "scope");
  const areas = parseAreas(top.areas);
  const goals = parseGoals(top.goals);
  const documentPaths = parseDocumentPaths(top.documentPaths);

  return {
    schemaVersion: 2,
    projectId,
    name,
    areas,
    goals,
    scope,
    documentPaths,
    unknownKeys,
  };
}

export function parseLegacyPmJson(raw: string): ParsedLegacyPmJson {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw syntaxError("pm.json is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object") throw syntaxError("pm.json must be an object");
  if (parsed.schemaVersion !== 1) {
    throw new ProjectDefinitionSyntaxError(
      "pm.json schemaVersion must be 1",
      400,
      "unsupported_schema_version",
      { source: ".sovrel/pm.json", schemaVersion: parsed.schemaVersion ?? null },
    );
  }
  const mdRoot =
    parsed.mdRoot === undefined
      ? ".sovrel"
      : normalizeProjectRelativePath(parsed.mdRoot, "pm.json.mdRoot");
  const issuesDir =
    parsed.issuesDir === undefined
      ? "issues"
      : normalizeProjectRelativePath(parsed.issuesDir, "pm.json.issuesDir");
  const issues =
    issuesDir.startsWith(`${mdRoot}/`) || issuesDir === mdRoot
      ? issuesDir
      : normalizeProjectRelativePath(`${mdRoot}/${issuesDir}`, "pm.json.issues");
  const roadmap =
    parsed.roadmapPath === undefined
      ? "docs/roadmap.md"
      : normalizeProjectRelativePath(parsed.roadmapPath, "pm.json.roadmapPath");
  const projectName =
    typeof parsed.projectName === "string" && parsed.projectName.trim()
      ? parsed.projectName.trim()
      : null;
  const projectId =
    typeof parsed.projectId === "string" && parsed.projectId.trim()
      ? parsed.projectId.trim()
      : null;

  return {
    schemaVersion: 1,
    projectName,
    projectId,
    documentPaths: defaultDocumentPaths({ issues, roadmap }),
  };
}

export function mergeProjectDefinitionSources(
  projectYaml: ParsedProjectYaml,
  legacy: ParsedLegacyPmJson | null,
): MergedProjectDefinition {
  const conflicts: ProjectDefinitionConflict[] = [];
  const diagnostics: MergedProjectDefinition["diagnostics"] = projectYaml.unknownKeys.map(
    (key) => ({
      code: "unknown_yaml_key",
      field: key,
      message: `project.yaml field ${key} is not part of the v2 project definition`,
    }),
  );
  if (legacy?.projectId && legacy.projectId !== projectYaml.projectId) {
    conflicts.push({
      code: "legacy_project_id_conflict",
      field: "projectId",
      message: "project.yaml and pm.json declare different Project IDs",
      projectYamlValue: projectYaml.projectId,
      hubOrLegacyValue: legacy.projectId,
    });
  }
  if (
    legacy?.projectName &&
    legacy.projectName !== projectYaml.name
  ) {
    diagnostics.push({
      code: "legacy_name_ignored",
      field: "name",
      message: "project.yaml owns the project name; pm.json.projectName is compatibility-only",
    });
  }

  const declared = { ...projectYaml.documentPaths };
  if (legacy) {
    if (declared.roadmap !== undefined && declared.roadmap !== legacy.documentPaths.roadmap) {
      conflicts.push({
        code: "legacy_path_conflict",
        field: "documentPaths.roadmap",
        message: "project.yaml and pm.json declare different roadmap paths",
        projectYamlValue: declared.roadmap,
        hubOrLegacyValue: legacy.documentPaths.roadmap,
      });
    }
    if (declared.issues !== undefined && declared.issues !== legacy.documentPaths.issues) {
      conflicts.push({
        code: "legacy_path_conflict",
        field: "documentPaths.issues",
        message: "project.yaml and pm.json declare different issue paths",
        projectYamlValue: declared.issues,
        hubOrLegacyValue: legacy.documentPaths.issues,
      });
    }
  }

  const recovered: ProjectDocumentPathsPatch = { ...declared };
  if (legacy) {
    if (recovered.roadmap === undefined) recovered.roadmap = legacy.documentPaths.roadmap;
    if (recovered.issues === undefined) recovered.issues = legacy.documentPaths.issues;
  }

  return {
    definition: {
      schemaVersion: 2,
      projectId: projectYaml.projectId,
      name: projectYaml.name,
      areas: projectYaml.areas,
      goals: projectYaml.goals,
      scope: projectYaml.scope,
      documentPaths: defaultDocumentPaths(recovered),
    },
    conflicts,
    diagnostics,
  };
}

export function serializeProjectYaml(definition: {
  schemaVersion: 2;
  projectId: string;
  name: string;
  areas: ProjectArea[];
  goals: ProjectGoal[];
  scope: string | null;
  documentPaths: ProjectDocumentPaths;
}): string {
  const lines = [
    "schemaVersion: 2",
    `projectId: ${yamlString(definition.projectId)}`,
    `name: ${yamlString(definition.name)}`,
  ];
  if (definition.areas.length === 0) {
    lines.push("areas: []");
  } else {
    lines.push("areas:");
    for (const area of definition.areas) {
      lines.push(`  - name: ${yamlString(area.name)}`);
      if (area.owner !== null) lines.push(`    owner: ${yamlString(area.owner)}`);
    }
  }
  if (definition.goals.length === 0) {
    lines.push("goals: []");
  } else {
    lines.push("goals:");
    for (const goal of definition.goals) {
      if (typeof goal === "string") {
        lines.push(`  - ${yamlString(goal)}`);
      } else {
        if (goal.id !== null) lines.push(`  - id: ${yamlString(goal.id)}`);
        else lines.push("  -");
        lines.push(`    title: ${yamlString(goal.title)}`);
      }
    }
  }
  lines.push(`scope: ${definition.scope === null ? "null" : yamlString(definition.scope)}`);
  lines.push("documentPaths:");
  for (const key of DOCUMENT_KEYS) {
    lines.push(`  ${key}: ${yamlString(definition.documentPaths[key])}`);
  }
  return `${lines.join("\n")}\n`;
}

export function validateInitializationInput(
  input: {
    areas?: ProjectArea[];
    goals?: ProjectGoal[];
    scope?: string | null;
    documentPaths?: ProjectDocumentPathsPatch;
  },
): {
  areas: ProjectArea[];
  goals: ProjectGoal[];
  scope: string | null;
  documentPaths: ProjectDocumentPathsPatch;
} {
  return {
    areas: parseAreas(input.areas ?? []),
    goals: parseGoals(input.goals ?? []),
    scope:
      input.scope === undefined || input.scope === null
        ? null
        : validateShortString(input.scope, "scope", 2_000),
    documentPaths: parseDocumentPaths(input.documentPaths ?? {}),
  };
}

function parseAreas(value: unknown): ProjectArea[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw syntaxError("areas must be an array");
  return value.map((entry) => {
    if (typeof entry === "string") {
      return { name: validateShortString(entry, "areas.name", 200), owner: null };
    }
    if (!entry || typeof entry !== "object") throw syntaxError("areas entries must be objects");
    const row = entry as Record<string, unknown>;
    const name = validateShortString(row.name, "areas.name", 200);
    const owner =
      row.owner === undefined || row.owner === null
        ? null
        : validateShortString(row.owner, "areas.owner", 200);
    return { name, owner };
  });
}

function parseGoals(value: unknown): ProjectGoal[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw syntaxError("goals must be an array");
  return value.map((entry) => {
    if (typeof entry === "string") {
      return validateShortString(entry, "goals", 2_000);
    }
    if (!entry || typeof entry !== "object") throw syntaxError("goals entries must be objects");
    const row = entry as Record<string, unknown>;
    const id =
      row.id === undefined || row.id === null
        ? null
        : validateShortString(row.id, "goals.id", 200);
    const title = validateShortString(row.title ?? row.name, "goals.title", 2_000);
    return { id, title };
  });
}

function parseDocumentPaths(value: unknown): ProjectDocumentPathsPatch {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw syntaxError("documentPaths must be an object");
  }
  const row = value as Record<string, unknown>;
  const result: ProjectDocumentPathsPatch = {};
  for (const key of DOCUMENT_KEYS) {
    if (row[key] === undefined || row[key] === null) continue;
    result[key] = normalizeProjectRelativePath(row[key], `documentPaths.${key}`);
  }
  return result;
}

function parseScalarList(block: string[], key: string): unknown[] {
  const inline = block.find((line) => line.trim());
  if (!inline) return [];
  if (inline.trim() === "[]") return [];
  const itemIndent = indentation(inline);
  const result: unknown[] = [];
  let current: Record<string, unknown> | null = null;
  for (const line of block) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = indentation(line);
    const text = line.trim();
    if (indent === itemIndent && text.startsWith("-")) {
      const rest = text.slice(1).trim();
      current = null;
      if (!rest) {
        current = {};
        result.push(current);
      } else {
        const pair = splitKeyValue(rest);
        if (pair) {
          current = { [pair.key]: parseScalar(pair.value) };
          result.push(current);
        } else {
          result.push(parseScalar(rest));
        }
      }
      continue;
    }
    if (!current || indent <= itemIndent) {
      throw syntaxError(`${key} entries must be scalar values or flat objects`);
    }
    const pair = splitKeyValue(text);
    if (!pair) throw syntaxError(`invalid ${key} entry`);
    current[pair.key] = parseScalar(pair.value);
  }
  return result;
}

function parseScalarMap(block: string[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  let expectedIndent: number | null = null;
  for (const line of block) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = indentation(line);
    if (expectedIndent === null) expectedIndent = indent;
    if (indent !== expectedIndent) {
      throw syntaxError("documentPaths entries must be a flat mapping");
    }
    const pair = splitKeyValue(line.trim());
    if (!pair) throw syntaxError("invalid documentPaths entry");
    if (result[pair.key] !== undefined) {
      throw syntaxError(`duplicate documentPaths key ${pair.key}`);
    }
    result[pair.key] = parseScalar(pair.value);
  }
  return result;
}

function parseScalar(raw: string): unknown {
  const value = splitYamlComment(raw).trim();
  if (!value) return null;
  if (value === "null" || value === "~") return null;
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+$/.test(value)) return Number(value);
  if (value.startsWith("[") && value.endsWith("]")) {
    return splitFlowSequence(value.slice(1, -1)).map(parseScalar);
  }
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      throw syntaxError("invalid double-quoted YAML scalar");
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

function splitYamlComment(raw: string): string {
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (quote) {
      if (char === quote && (quote === "'" || raw[index - 1] !== "\\")) quote = null;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if (char === "#" && (index === 0 || /\s/.test(raw[index - 1]!))) {
      return raw.slice(0, index);
    }
  }
  return raw;
}

function splitFlowSequence(raw: string): string[] {
  const result: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (quote) {
      current += char;
      if (char === quote && (quote === "'" || raw[index - 1] !== "\\")) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
    } else if (char === ",") {
      result.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  if (current.trim()) result.push(current.trim());
  return result;
}

function splitKeyValue(raw: string): { key: string; value: string } | null {
  const quote: "'" | '"' | null = null;
  let depth = 0;
  let valueQuote: "'" | '"' | null = null;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (valueQuote) {
      if (char === valueQuote && raw[index - 1] !== "\\") valueQuote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      valueQuote = char;
      continue;
    }
    if (char === "[") depth += 1;
    else if (char === "]") depth -= 1;
    else if (char === ":" && depth === 0) {
      const key = raw.slice(0, index).trim();
      if (!key || !/^[A-Za-z0-9_-]+$/.test(key)) return null;
      return { key, value: raw.slice(index + 1).trim() };
    }
  }
  return quote ? null : null;
}

function requiredString(value: unknown, field: string): string {
  return validateShortString(value, field, field === "name" ? 200 : 500);
}

function validateShortString(value: unknown, field: string, maximum: number): string {
  if (typeof value !== "string") throw syntaxError(`${field} must be a string`);
  const text = value.trim();
  if (!text || text.length > maximum || CONTROL_CHAR.test(text)) {
    throw new ProjectDefinitionSyntaxError(`${field} is invalid`, 400, "validation_failed", {
      field,
    });
  }
  return text;
}

function syntaxError(message: string): ProjectDefinitionSyntaxError {
  return new ProjectDefinitionSyntaxError(message, 400, "validation_failed");
}

function indentation(line: string): number {
  const match = /^(\s*)/.exec(line);
  const spaces = match?.[1] ?? "";
  if (spaces.includes("\t")) throw syntaxError("project.yaml must use spaces for indentation");
  return spaces.length;
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}
