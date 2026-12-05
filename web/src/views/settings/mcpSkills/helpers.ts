import type {
  McpServerView,
  McpSource,
  SkillScope,
  SkillSummary,
} from '../../../lib/api';

export const SKILL_MAX_BYTES = 64 * 1024;
export const MCP_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SKILL_ID_REGEX = /^[a-z0-9][a-z0-9-_]{0,63}$/;

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function parseArgsLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function formatArgsLines(args: readonly string[]): string {
  return args.join('\n');
}

export function filterMcpServers(
  servers: readonly McpServerView[],
  sourceFilter: 'all' | McpSource,
  query: string,
): McpServerView[] {
  const q = query.trim().toLowerCase();
  return servers.filter((server) => {
    if (sourceFilter !== 'all' && server.source !== sourceFilter) return false;
    if (!q) return true;
    const haystack = [
      server.name,
      server.sourceLabel,
      server.command ?? '',
      ...server.args,
      server.url ?? '',
      ...server.envKeys.map((entry) => entry.key),
      ...server.headerKeys.map((entry) => entry.key),
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function filterSkills(
  skills: readonly SkillSummary[],
  scopeFilter: 'all' | SkillScope,
  query: string,
): SkillSummary[] {
  const q = query.trim().toLowerCase();
  return skills.filter((skill) => {
    if (scopeFilter !== 'all' && skill.scope !== scopeFilter) return false;
    if (!q) return true;
    const haystack = [
      skill.id,
      skill.name,
      skill.description,
      skill.sourceLabel,
      skill.preview,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function buildSkillScaffold(params: {
  id: string;
  name: string;
  description: string;
  heading: string;
  step1: string;
  step2: string;
}): string {
  const safeName = (params.name.trim() || params.id.trim()).replace(/[\r\n]/g, ' ');
  const safeDesc = params.description.trim().replace(/[\r\n]/g, ' ');
  return [
    '---',
    `name: ${safeName}`,
    `description: ${safeDesc || safeName}`,
    '---',
    '',
    `# ${safeName}`,
    '',
    `## ${params.heading}`,
    '',
    `- ${params.step1}`,
    `- ${params.step2}`,
    '',
  ].join('\n');
}

export function skillKey(skill: Pick<SkillSummary, 'scope' | 'source' | 'id' | 'workspaceId'>): string {
  return `${skill.scope}:${skill.source}:${skill.workspaceId ?? ''}:${skill.id}`;
}
