import type {
  Host,
  LogicalProject,
  ProjectInfo,
  ProjectImportWorkspaceInput,
  SessionSummary,
  Workspace,
} from './api';
import type { DiscoveredWorkspace, DiscoveredWorkspaceSource } from './api/projects';
import '../i18n/dialogCatalogs';
import type { Translator } from '../i18n/store';
import { normalizeWorkspacePath } from './workspaceTabs';

export type ProjectImportCandidateState =
  | 'new'
  | 'registered-unassigned'
  | 'partially-imported'
  | 'imported';

export interface ProjectImportCandidate {
  key: string;
  hostId: string;
  hostName: string;
  cwd: string;
  name: string;
  nativeProjectId: string | null;
  state: ProjectImportCandidateState;
  registeredWorkspaceId: string | null;
  logicalProjectId: string | null;
  sessionCount: number;
  sources?: DiscoveredWorkspaceSource[];
  discoveryNotes?: string[];
}

export interface ProjectImportHostGroup {
  hostId: string;
  hostName: string;
  status: Host['status'];
  candidates: ProjectImportCandidate[];
  warnings: string[];
}

export interface ProjectImportCandidates {
  groups: ProjectImportHostGroup[];
  excluded: Array<{ hostId: string; cwd: string; reason: string }>;
}

export interface ProjectImportSelection {
  workspaces: ProjectImportWorkspaceInput[];
  createCount: number;
  reuseCount: number;
  total: number;
}

export interface ProjectImportCandidateInput {
  hosts: readonly Host[];
  projectsByHost: ReadonlyMap<string, ProjectInfo[]>;
  sessionsByHost: ReadonlyMap<string, SessionSummary[]>;
  discoveredByHost?: ReadonlyMap<string, DiscoveredWorkspace[]>;
  logicalProjects: readonly LogicalProject[];
  workspaces: readonly Workspace[];
  errorsByHost?: ReadonlyMap<string, string>;
}

export function normalizeImportPath(value: string): string {
  return normalizeWorkspacePath(value);
}

export function isAbsoluteImportPath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value);
}

export function isBroadImportRoot(value: string, homePath?: string | null): boolean {
  const normalized = value.replace(/\\/g, '/');
  if (normalized === '/') return true;
  if (/^[A-Za-z]:\/?$/.test(normalized)) return true;
  if (/^\/\/[^/]+\/[^/]+\/?$/.test(normalized)) return true;
  const comparable = normalizeImportPath(normalized);
  if (homePath && comparable === normalizeImportPath(homePath)) return true;
  return /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root|[A-Za-z]:\/Users\/[^/]+)\/?$/i.test(normalized);
}

function containsPath(root: string, candidate: string): boolean {
  const normalizedRoot = normalizeImportPath(root);
  const normalizedCandidate = normalizeImportPath(candidate);
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}/`)
  );
}

function folderName(path: string, fallback: string): string {
  return (
    path.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean).at(-1) ??
    fallback
  );
}

function logicalProjectIds(logicalProjects: readonly LogicalProject[]): Set<string> {
  return new Set(logicalProjects.map((project) => project.id));
}

/**
 * Build the import preview from already-fetched Host metadata. Nothing here
 * contacts a Provider, verifies a path, or mutates the session index.
 */
export function deriveProjectImportCandidates(
  input: ProjectImportCandidateInput,
  t?: Translator['t'],
): ProjectImportCandidates {
  const groups: ProjectImportHostGroup[] = [];
  const excluded: Array<{ hostId: string; cwd: string; reason: string }> = [];
  const knownProjects = logicalProjectIds(input.logicalProjects);

  for (const host of input.hosts) {
    if (host.enabled === false) continue;
    const nativeProjects = input.projectsByHost.get(host.id) ?? [];
    const sessions = input.sessionsByHost.get(host.id) ?? [];
    const hostWorkspaces = input.workspaces.filter((workspace) => workspace.hostId === host.id);
    const homePath =
      hostWorkspaces.map((workspace) => workspace.verification?.homePath).find(Boolean) ?? null;
    const registeredRoots = hostWorkspaces.map((workspace) => workspace.cwd);
    const nativeRoots = nativeProjects.flatMap((project) => project.roots.filter(isAbsoluteImportPath));
    const importedRoots = hostWorkspaces
      .filter((workspace) => workspace.projectId && knownProjects.has(workspace.projectId))
      .map((workspace) => workspace.cwd);
    const byPath = new Map<string, ProjectImportCandidate>();
    const excludedKeys = new Set<string>();
    let broadRootsExcluded = 0;
    const workspaceFallback = t
      ? t('dialog.projectImport.folderFallbackWorkspace')
      : 'Workspace';
    const chatsFallback = t ? t('dialog.projectImport.folderFallbackChats') : 'Chats';

    const add = (
      cwd: string,
      name: string,
      nativeProjectId: string | null,
      extraSources?: readonly DiscoveredWorkspaceSource[],
      extraNotes?: readonly string[],
    ): void => {
      if (!cwd || !isAbsoluteImportPath(cwd)) return;
      if (isBroadImportRoot(cwd, homePath)) {
        const key = `${host.id}:${normalizeImportPath(cwd)}`;
        if (!excludedKeys.has(key)) {
          excludedKeys.add(key);
          broadRootsExcluded += 1;
          excluded.push({ hostId: host.id, cwd, reason: 'broad-root' });
        }
        return;
      }
      const key = `${host.id}:${normalizeImportPath(cwd)}`;
      const existingCandidate = byPath.get(key);
      if (existingCandidate) {
        if (extraSources?.length) {
          existingCandidate.sources = [
            ...new Set([...(existingCandidate.sources ?? []), ...extraSources]),
          ].sort();
        }
        if (extraNotes?.length) {
          existingCandidate.discoveryNotes = [
            ...new Set([...(existingCandidate.discoveryNotes ?? []), ...extraNotes]),
          ].sort();
        }
        return;
      }
      byPath.set(key, {
        key,
        hostId: host.id,
        hostName: host.name,
        cwd,
        name: name || folderName(cwd, workspaceFallback),
        nativeProjectId,
        state: 'new',
        registeredWorkspaceId: null,
        logicalProjectId: null,
        sessionCount: 0,
        ...(extraSources?.length ? { sources: [...new Set(extraSources)].sort() } : {}),
        ...(extraNotes?.length ? { discoveryNotes: [...new Set(extraNotes)].sort() } : {}),
      });
    };

    // An existing ungrouped Workspace is a valid import target even when no
    // session currently points at it.
    for (const workspace of hostWorkspaces) {
      if (workspace.projectId === null) {
        add(workspace.cwd, folderName(workspace.cwd, workspaceFallback), null);
      }
    }
    for (const project of nativeProjects) {
      for (const root of project.roots) add(root, project.name, project.id);
    }
    for (const disc of input.discoveredByHost?.get(host.id) ?? []) {
      add(disc.cwd, disc.name, null, disc.sources, disc.discoveryNotes);
    }
    for (const session of sessions) {
      const cwd = session.cwd;
      if (!cwd) continue;
      const inferredSource: DiscoveredWorkspaceSource[] =
        session.provider === 'codex'
          ? ['codex']
          : session.provider === 'claude-code'
            ? ['claude']
            : session.provider === 'agy'
              ? ['agy']
              : [];
      if (nativeRoots.some((root) => containsPath(root, cwd))) continue;
      if (registeredRoots.some((root) => containsPath(root, cwd))) continue;
      add(
        cwd,
        folderName(cwd, chatsFallback),
        session.nativeProjectId ?? session.projectId ?? null,
        inferredSource,
      );
    }

    for (const candidate of byPath.values()) {
      const exact = hostWorkspaces.find(
        (workspace) => normalizeImportPath(workspace.cwd) === normalizeImportPath(candidate.cwd),
      );
      if (exact?.projectId && knownProjects.has(exact.projectId)) {
        candidate.state = 'imported';
        candidate.logicalProjectId = exact.projectId;
        candidate.registeredWorkspaceId = exact.id;
      } else if (exact) {
        candidate.state = 'registered-unassigned';
        candidate.registeredWorkspaceId = exact.id;
      } else if (
        importedRoots.some((root) =>
          normalizeImportPath(root) !== normalizeImportPath(candidate.cwd) &&
          containsPath(root, candidate.cwd),
        )
      ) {
        candidate.state = 'partially-imported';
      }

      if (candidate.nativeProjectId && candidate.state !== 'imported') {
        const project = nativeProjects.find((entry) => entry.id === candidate.nativeProjectId);
        const roots = project?.roots.filter(isAbsoluteImportPath) ?? [];
        const imported = roots.filter((root) =>
          hostWorkspaces.some(
            (workspace) =>
              workspace.projectId !== null &&
              knownProjects.has(workspace.projectId) &&
              normalizeImportPath(workspace.cwd) === normalizeImportPath(root),
          ),
        );
        if (imported.length > 0 && imported.length < roots.length) {
          candidate.state = 'partially-imported';
        }
      }

      candidate.sessionCount = sessions.filter(
        (session) => session.cwd && containsPath(candidate.cwd, session.cwd),
      ).length;
    }

    const warnings: string[] = [];
    const requestError = input.errorsByHost?.get(host.id);
    if (requestError) warnings.push(requestError);
    if (host.status === 'offline' || host.status === 'auth-required') {
      warnings.push(
        t
          ? t('dialog.projectImport.warning.hostUnavailable', {
              host: host.name,
              status: host.status,
            })
          : `${host.name} is ${host.status}; showing only metadata already cached by the Hub.`,
      );
    }
    if (broadRootsExcluded > 0) {
      warnings.push(
        t
          ? t(
              broadRootsExcluded === 1
                ? 'dialog.projectImport.warning.broadRootOne'
                : 'dialog.projectImport.warning.broadRoots',
              { count: broadRootsExcluded },
            )
          : `${broadRootsExcluded} filesystem root${
              broadRootsExcluded === 1 ? '' : 's'
            } excluded.`,
      );
    }

    groups.push({
      hostId: host.id,
      hostName: host.name,
      status: host.status,
      candidates: [...byPath.values()].sort(
        (left, right) => left.name.localeCompare(right.name) || left.cwd.localeCompare(right.cwd),
      ),
      warnings,
    });
  }

  return { groups, excluded };
}

export function isSelectableImportCandidate(candidate: ProjectImportCandidate): boolean {
  return candidate.state === 'new' || candidate.state === 'registered-unassigned';
}

export function importableCandidates(
  candidates: readonly ProjectImportCandidate[],
): ProjectImportCandidate[] {
  return candidates.filter(isSelectableImportCandidate);
}

export function defaultImportSelection(
  candidateGroups: readonly ProjectImportHostGroup[],
): Set<string> {
  return new Set(
    candidateGroups.flatMap((group) =>
      importableCandidates(group.candidates).map((candidate) => candidate.key),
    ),
  );
}

export function summarizeImportSelection(
  candidateGroups: readonly ProjectImportHostGroup[],
  selectedKeys: ReadonlySet<string>,
): ProjectImportSelection {
  const selected = candidateGroups
    .flatMap((group) => group.candidates)
    .filter((candidate) => selectedKeys.has(candidate.key) && isSelectableImportCandidate(candidate));
  return {
    workspaces: selected.map((candidate) => ({
      hostId: candidate.hostId,
      cwd: candidate.cwd,
      nativeProjectId: candidate.nativeProjectId,
    })),
    createCount: selected.filter((candidate) => candidate.state === 'new').length,
    reuseCount: selected.filter((candidate) => candidate.state === 'registered-unassigned').length,
    total: selected.length,
  };
}

export function filterGroupsBySource(
  groups: readonly ProjectImportHostGroup[],
  source: 'all' | DiscoveredWorkspaceSource,
): ProjectImportHostGroup[] {
  if (source === 'all') return [...groups];
  return groups
    .map((group) => ({
      ...group,
      candidates: group.candidates.filter((c) => (c.sources ?? []).includes(source)),
    }))
    .filter((group) => group.candidates.length > 0);
}

export function importCandidateStateLabel(
  state: ProjectImportCandidateState,
  t?: Translator['t'],
): string {
  if (t) {
    switch (state) {
      case 'registered-unassigned':
        return t('dialog.projectImport.state.registeredUnassigned');
      case 'partially-imported':
        return t('dialog.projectImport.state.partiallyImported');
      case 'imported':
        return t('dialog.projectImport.state.imported');
      default:
        return t('dialog.projectImport.state.new');
    }
  }
  if (state === 'registered-unassigned') return 'Registered';
  if (state === 'partially-imported') return 'Partial';
  if (state === 'imported') return 'Imported';
  return 'New';
}
