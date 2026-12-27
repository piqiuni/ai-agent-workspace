import * as React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, FolderOpen, Search, Sparkles } from 'lucide-react';
import type {
  Host,
  HostStatus,
  LogicalProject,
  ProviderId,
  QuickWindowMode,
  QuickWindowProjectRef,
} from '../../lib/api';
import type {
  QuickWindowRecentDirectory,
  QuickWindowWorkspaceItem,
} from '../../lib/api/quickWindow';
import { HostStatusDot } from '../../components/HostStatusDot';
import { useT } from '../../i18n/store';
import '../../i18n/quickWindowCatalogs';

export interface QuickWindowPickerItem {
  key: string;
  hostId: string;
  hostName: string;
  workspaceId: string | null;
  logicalProjectId: string | null;
  projectName: string | null;
  cwd: string;
  title: string;
  subtitle: string;
  source: 'project' | 'standalone' | 'recent';
}

export interface QuickWindowPickerHostGroup {
  hostId: string;
  hostName: string;
  hostStatus: HostStatus | 'auth_required' | 'degraded' | null;
  items: QuickWindowPickerItem[];
}

export function normalizePickerPath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed.toLowerCase()}/`;
  if (/^[A-Za-z]:\//.test(trimmed) || trimmed.startsWith('//')) {
    return trimmed.toLowerCase();
  }
  return trimmed || (raw.trim().startsWith('/') ? '/' : '');
}

export function folderBasename(raw: string | null | undefined): string {
  if (!raw?.trim()) return '';
  const cleaned = raw.trim().replace(/[\\/]+$/, '');
  if (!cleaned) return raw.trim();
  const segments = cleaned.split(/[/\\]/).filter(Boolean);
  return segments.at(-1) ?? cleaned;
}

export function formatQuickWindowTargetLabel(input: {
  mode: QuickWindowMode;
  temporaryLabel: string;
  projectFallbackLabel: string;
  selectedProject: QuickWindowProjectRef | null;
  hosts: readonly Host[];
  targetHostId: string;
  logicalProjects: readonly LogicalProject[];
}): string {
  if (input.mode === 'temporary') return input.temporaryLabel;
  const enabledHosts = input.hosts.filter((h) => h.enabled !== false);
  const hostId = input.selectedProject?.hostId || input.targetHostId;
  const hostName =
    input.hosts.find((h) => h.id === hostId)?.name?.trim() || hostId;
  const projectName = input.selectedProject?.logicalProjectId
    ? input.logicalProjects.find((p) => p.id === input.selectedProject?.logicalProjectId)
        ?.name
    : undefined;
  const base =
    folderBasename(input.selectedProject?.cwd) ||
    projectName ||
    hostName ||
    input.projectFallbackLabel;
  const multiHost = enabledHosts.length > 1;
  if (multiHost && hostName && base !== hostName) {
    return `${base} · ${hostName}`;
  }
  return base;
}

export function isQuickWindowPickerItemActive(
  mode: QuickWindowMode,
  selectedProject: QuickWindowProjectRef | null,
  item: Pick<QuickWindowPickerItem, 'hostId' | 'workspaceId' | 'cwd'>,
): boolean {
  if (mode !== 'project' || !selectedProject) return false;
  if (selectedProject.hostId !== item.hostId) return false;
  if (selectedProject.workspaceId && item.workspaceId) {
    return selectedProject.workspaceId === item.workspaceId;
  }
  if (selectedProject.cwd && item.cwd) {
    return normalizePickerPath(selectedProject.cwd) === normalizePickerPath(item.cwd);
  }
  return false;
}

export function buildQuickWindowPickerGroups(input: {
  hosts: readonly Host[];
  logicalProjects: readonly LogicalProject[];
  workspaces?: readonly QuickWindowWorkspaceItem[];
  recentDirectories?: readonly QuickWindowRecentDirectory[];
}): { groups: QuickWindowPickerHostGroup[]; totalItems: number } {
  const hosts = input.hosts ?? [];
  const logicalProjects = input.logicalProjects ?? [];
  const hostMap = new Map(hosts.map((host) => [host.id, host]));
  const projectNameById = new Map(logicalProjects.map((p) => [p.id, p.name]));
  const itemsByHost = new Map<string, QuickWindowPickerItem[]>();
  const seenWorkspaceIds = new Set<string>();
  const seenHostPaths = new Set<string>();

  const hostEnabled = (hostId: string) => hostMap.get(hostId)?.enabled !== false;
  const hostLabelOf = (hostId: string) => hostMap.get(hostId)?.name?.trim() || hostId;
  const pushItem = (item: QuickWindowPickerItem) => {
    const bucket = itemsByHost.get(item.hostId) ?? [];
    bucket.push(item);
    itemsByHost.set(item.hostId, bucket);
  };

  for (const project of logicalProjects) {
    for (const ws of project.workspaces ?? []) {
      if (ws.archived || !hostEnabled(ws.hostId) || seenWorkspaceIds.has(ws.id)) continue;
      seenWorkspaceIds.add(ws.id);
      const norm = normalizePickerPath(ws.cwd);
      seenHostPaths.add(`${ws.hostId}\0${norm}`);
      const base = folderBasename(ws.cwd) || project.name;
      pushItem({
        key: `ws:${ws.id}`,
        hostId: ws.hostId,
        hostName: hostLabelOf(ws.hostId),
        workspaceId: ws.id,
        logicalProjectId: project.id,
        projectName: project.name,
        cwd: ws.cwd,
        title: base,
        subtitle: project.name && project.name !== base ? `${project.name} · ${ws.cwd}` : ws.cwd,
        source: 'project',
      });
    }
  }

  for (const ws of input.workspaces ?? []) {
    if (ws.archived || !hostEnabled(ws.hostId) || seenWorkspaceIds.has(ws.id)) continue;
    seenWorkspaceIds.add(ws.id);
    const norm = normalizePickerPath(ws.cwd);
    seenHostPaths.add(`${ws.hostId}\0${norm}`);
    const projectName = ws.projectId ? projectNameById.get(ws.projectId) ?? null : null;
    const base = folderBasename(ws.cwd) || projectName || ws.cwd;
    pushItem({
      key: `ws:${ws.id}`,
      hostId: ws.hostId,
      hostName: ws.hostName?.trim() || hostLabelOf(ws.hostId),
      workspaceId: ws.id,
      logicalProjectId: ws.projectId ?? null,
      projectName,
      cwd: ws.cwd,
      title: base,
      subtitle: projectName && projectName !== base ? `${projectName} · ${ws.cwd}` : ws.cwd,
      source: ws.projectId ? 'project' : 'standalone',
    });
  }

  for (const entry of input.recentDirectories ?? []) {
    const cwd = entry.cwd?.trim();
    if (!cwd || !hostEnabled(entry.hostId)) continue;
    const norm = normalizePickerPath(cwd);
    const dedupeKey = `${entry.hostId}\0${norm}`;
    if (seenHostPaths.has(dedupeKey)) continue;
    seenHostPaths.add(dedupeKey);
    const base = folderBasename(cwd) || cwd;
    pushItem({
      key: `recent:${entry.hostId}:${norm}`,
      hostId: entry.hostId,
      hostName: hostLabelOf(entry.hostId),
      workspaceId: null,
      logicalProjectId: null,
      projectName: null,
      cwd,
      title: base,
      subtitle: cwd,
      source: 'recent',
    });
  }

  const orderedHostIds: string[] = [];
  for (const host of hosts) {
    if (itemsByHost.has(host.id)) orderedHostIds.push(host.id);
  }
  for (const hostId of itemsByHost.keys()) {
    if (!orderedHostIds.includes(hostId)) orderedHostIds.push(hostId);
  }

  let totalItems = 0;
  const groups: QuickWindowPickerHostGroup[] = orderedHostIds.map((hostId) => {
    const items = itemsByHost.get(hostId) ?? [];
    totalItems += items.length;
    const host = hostMap.get(hostId);
    return {
      hostId,
      hostName: host?.name?.trim() || items[0]?.hostName || hostId,
      hostStatus: host?.status ?? null,
      items,
    };
  });

  return { groups, totalItems };
}

export interface QuickWindowProjectPickerTriggerProps {
  mode: QuickWindowMode;
  targetLabel: string;
  providerLabel: string;
  open: boolean;
  onToggle: () => void;
}

export function QuickWindowProjectPickerTrigger({
  mode,
  targetLabel,
  providerLabel,
  open,
  onToggle,
}: QuickWindowProjectPickerTriggerProps) {
  const { t } = useT();
  return (
    <button
      type="button"
      className={`composer-chip quick-window__project-chip${open ? ' is-active' : ''}`}
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-label={t('quickWindow.composer.projectTrigger')}
      title={`${targetLabel} · ${providerLabel}`}
      data-qw-mode-pill="true"
      data-qw-project-trigger="true"
      onClick={onToggle}
    >
      {mode === 'temporary' ? (
        <Sparkles size={12} aria-hidden="true" />
      ) : (
        <FolderOpen size={12} aria-hidden="true" />
      )}
      <span className="quick-window__project-chip-label">{targetLabel}</span>
      <ChevronDown
        size={12}
        aria-hidden="true"
        className={open ? 'quick-window__chevron--open' : undefined}
      />
    </button>
  );
}

export interface QuickWindowProjectPickerPopoverProps {
  open: boolean;
  mode: QuickWindowMode;
  selectedHostId: string;
  selectedProject: QuickWindowProjectRef | null;
  selectedProvider?: 'auto' | ProviderId;
  hosts: readonly Host[];
  logicalProjects: readonly LogicalProject[];
  workspaces?: readonly QuickWindowWorkspaceItem[];
  recentDirectories?: readonly QuickWindowRecentDirectory[];
  onClose: () => void;
  onSelectTemporary: () => void;
  onSelectProject: (ref: QuickWindowProjectRef) => void;
  onSelectProvider?: (provider: 'auto' | ProviderId) => void;
}

export function QuickWindowProjectPickerPopover({
  open,
  mode,
  selectedProject,
  hosts,
  logicalProjects,
  workspaces = [],
  recentDirectories = [],
  onClose,
  onSelectTemporary,
  onSelectProject,
}: QuickWindowProjectPickerPopoverProps) {
  const { t } = useT();
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  const { groups, totalItems } = useMemo(
    () =>
      buildQuickWindowPickerGroups({
        hosts,
        logicalProjects,
        workspaces,
        recentDirectories,
      }),
    [hosts, logicalProjects, workspaces, recentDirectories],
  );

  const showSearch = totalItems > 5;
  const filteredGroups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return groups;
    return groups
      .map((group) => ({
        ...group,
        items: group.items.filter((item) =>
          [item.title, item.cwd, item.projectName ?? '', group.hostName].some((val) =>
            val.toLowerCase().includes(needle),
          ),
        ),
      }))
      .filter((group) => group.items.length > 0);
  }, [groups, query]);

  if (!open) return null;

  return (
    <div
      className="quick-window__picker quick-window__picker--upward"
      role="dialog"
      aria-label={t('quickWindow.picker.mode')}
      data-qw-project-popover="true"
    >
      <button
        type="button"
        className={`quick-window__picker-item${
          mode === 'temporary' ? ' quick-window__picker-item--active' : ''
        }`}
        data-qw-pick-temporary="true"
        onClick={() => {
          onSelectTemporary();
          onClose();
        }}
      >
        <span className="quick-window__picker-item-copy">
          <span>{t('quickWindow.picker.temporaryOption')}</span>
        </span>
        {mode === 'temporary' ? (
          <Check size={13} className="quick-window__picker-check" aria-hidden="true" />
        ) : null}
      </button>

      {showSearch ? (
        <div className="quick-window__picker-search">
          <Search size={12} aria-hidden="true" />
          <input
            type="search"
            value={query}
            placeholder={t('quickWindow.picker.searchPlaceholder')}
            aria-label={t('quickWindow.picker.searchPlaceholder')}
            data-qw-picker-search="true"
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      ) : null}

      {filteredGroups.map((group) => (
        <div
          key={group.hostId}
          className="quick-window__picker-section"
          data-qw-picker-host={group.hostId}
        >
          <div className="quick-window__picker-label quick-window__picker-host-head">
            {group.hostStatus ? (
              <HostStatusDot
                status={group.hostStatus}
                hostName={group.hostName}
                size="sm"
              />
            ) : null}
            <span>{group.hostName}</span>
          </div>
          {group.items.map((item) => {
            const isActive = isQuickWindowPickerItemActive(mode, selectedProject, item);
            return (
              <button
                key={item.key}
                type="button"
                className={`quick-window__picker-item${
                  isActive ? ' quick-window__picker-item--active' : ''
                }`}
                data-qw-pick-project={item.logicalProjectId ?? undefined}
                data-qw-pick-workspace={item.workspaceId ?? undefined}
                data-qw-pick-host={item.hostId}
                data-qw-pick-cwd={item.cwd}
                title={`${item.title} · ${group.hostName} · ${item.cwd}`}
                onClick={() => {
                  onSelectProject({
                    hostId: item.hostId,
                    logicalProjectId: item.logicalProjectId,
                    workspaceId: item.workspaceId,
                    cwd: item.cwd,
                  });
                  onClose();
                }}
              >
                <span className="quick-window__picker-item-copy">
                  <strong>
                    {item.title}
                    {item.source === 'recent' ? (
                      <span className="quick-window__picker-badge">
                        {t('quickWindow.picker.recentBadge')}
                      </span>
                    ) : null}
                  </strong>
                  <span className="quick-window__picker-sub">{item.subtitle}</span>
                </span>
                {isActive ? (
                  <Check size={13} className="quick-window__picker-check" aria-hidden="true" />
                ) : null}
              </button>
            );
          })}
        </div>
      ))}

      {showSearch && filteredGroups.length === 0 ? (
        <div className="quick-window__picker-empty" data-qw-picker-empty="true">
          {t('quickWindow.picker.noMatches')}
        </div>
      ) : null}
    </div>
  );
}
