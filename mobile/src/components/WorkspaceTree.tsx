import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import {
  ChevronDown,
  ChevronRight,
  FolderGit2,
  GitBranch,
  MessageSquare,
} from 'lucide-react-native';
import { useAppShell } from '../state/AppShellContext';
import { sessionStatusLabels } from '../domain/scenarios';
import type { HostGroup, SessionStatus, WorkspaceSummary } from '../domain/types';
import { layout, radius, spacing, typeScale } from '../theme/tokens';
import { ProviderBadge, StatusPill } from './common';

const sessionTone: Readonly<
  Record<SessionStatus, 'neutral' | 'accent' | 'success' | 'warning' | 'danger'>
> = {
  running: 'accent',
  waiting: 'warning',
  completed: 'success',
  failed: 'danger',
  idle: 'neutral',
  'outcome-unknown': 'danger',
};

export function WorkspaceTree({
  hosts,
  onOpenSession,
}: {
  hosts: readonly HostGroup[];
  onOpenSession: (sessionId: string) => void;
}) {
  const [collapsedHosts, setCollapsedHosts] = useState<ReadonlySet<string>>(new Set());
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<ReadonlySet<string>>(new Set());

  const toggle = (
    id: string,
    setter: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>,
  ) => {
    setter((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <View style={styles.stack}>
      {hosts.map((host) => {
        const hostCollapsed = collapsedHosts.has(host.id);
        return (
          <View key={host.id} style={styles.hostGroup}>
            <HostHeader
              host={host}
              collapsed={hostCollapsed}
              onToggle={() => toggle(host.id, setCollapsedHosts)}
            />
            {hostCollapsed ? null : (
              <View style={styles.workspaceStack}>
                {host.workspaces.map((workspace) => {
                  const workspaceCollapsed = collapsedWorkspaces.has(workspace.id);
                  return (
                    <WorkspaceBlock
                      key={workspace.id}
                      workspace={workspace}
                      collapsed={workspaceCollapsed}
                      onToggle={() => toggle(workspace.id, setCollapsedWorkspaces)}
                      onOpenSession={onOpenSession}
                    />
                  );
                })}
              </View>
            )}
          </View>
        );
      })}
    </View>
  );
}

function HostHeader({
  host,
  collapsed,
  onToggle,
}: {
  host: HostGroup;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const { palette, copy } = useAppShell();
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  const healthLabel =
    host.health === 'online'
      ? copy.common.online
      : host.health === 'offline'
        ? copy.common.offline
        : copy.common.degraded;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${host.name}, ${healthLabel}`}
      accessibilityState={{ expanded: !collapsed }}
      onPress={onToggle}
      style={({ pressed }) => [
        styles.hostRow,
        {
          backgroundColor: pressed ? palette.surfacePressed : palette.canvas,
          borderColor: palette.border,
        },
      ]}
      testID={`host-${host.id}`}
    >
      <Chevron color={palette.muted} size={19} strokeWidth={2} />
      <Text style={[styles.hostName, { color: palette.text }]} maxFontSizeMultiplier={1.8}>
        {host.name}
      </Text>
      <StatusPill
        label={healthLabel}
        tone={host.health === 'online' ? 'success' : host.health === 'offline' ? 'warning' : 'danger'}
      />
    </Pressable>
  );
}

function WorkspaceBlock({
  workspace,
  collapsed,
  onToggle,
  onOpenSession,
}: {
  workspace: WorkspaceSummary;
  collapsed: boolean;
  onToggle: () => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const { palette } = useAppShell();
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  return (
    <View style={styles.workspace}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${workspace.name}, ${workspace.runningCount} running, ${workspace.pendingCount} pending`}
        accessibilityState={{ expanded: !collapsed }}
        onPress={onToggle}
        style={({ pressed }) => [
          styles.workspaceRow,
          {
            backgroundColor: pressed ? palette.surfacePressed : 'transparent',
          },
        ]}
        testID={`workspace-${workspace.id}`}
      >
        <Chevron color={palette.faint} size={17} strokeWidth={2} />
        <FolderGit2 color={palette.accentText} size={18} strokeWidth={1.9} />
        <View style={styles.workspaceCopy}>
          <Text style={[styles.workspaceName, { color: palette.text }]} maxFontSizeMultiplier={1.8}>
            {workspace.name}
          </Text>
          <View style={styles.branchRow}>
            {workspace.kind === 'worktree' ? (
              <GitBranch color={palette.faint} size={12} strokeWidth={2} />
            ) : null}
            <Text style={[styles.branch, { color: palette.muted }]} maxFontSizeMultiplier={1.6}>
              {workspace.branchLabel ?? 'workspace'}
            </Text>
          </View>
        </View>
        <View style={styles.countStack}>
          {workspace.runningCount > 0 ? (
            <Text style={[styles.runningCount, { color: palette.accentText }]} maxFontSizeMultiplier={1.5}>
              {workspace.runningCount} running
            </Text>
          ) : null}
          {workspace.pendingCount > 0 ? (
            <Text style={[styles.pendingCount, { color: palette.warning }]} maxFontSizeMultiplier={1.5}>
              {workspace.pendingCount} pending
            </Text>
          ) : null}
        </View>
      </Pressable>

      {collapsed ? null : (
        <View style={styles.sessionStack}>
          {workspace.sessions.map((session) => (
            <Pressable
              key={session.id}
              accessibilityRole="button"
              accessibilityLabel={`${session.title}, ${session.providerLabel}, ${sessionStatusLabels[session.status]}`}
              onPress={() => onOpenSession(session.id)}
              style={({ pressed }) => [
                styles.sessionRow,
                {
                  backgroundColor: pressed ? palette.surfacePressed : palette.surface,
                  borderColor: session.unread ? palette.borderStrong : palette.border,
                },
              ]}
              testID={`session-${session.id}`}
            >
              <MessageSquare
                color={session.status === 'running' ? palette.accentText : palette.faint}
                size={18}
                strokeWidth={1.9}
              />
              <View style={styles.sessionCopy}>
                <View style={styles.sessionTitleRow}>
                  <Text
                    style={[styles.sessionTitle, { color: palette.text }]}
                    maxFontSizeMultiplier={1.8}
                    numberOfLines={2}
                  >
                    {session.title}
                  </Text>
                  {session.unread ? (
                    <View
                      accessibilityLabel="Unread"
                      style={[styles.unreadDot, { backgroundColor: palette.cyan }]}
                    />
                  ) : null}
                </View>
                <View style={styles.sessionMeta}>
                  <ProviderBadge provider={session.provider} label={session.providerLabel} />
                  <Text
                    style={[styles.modelLabel, { color: palette.muted }]}
                    maxFontSizeMultiplier={1.6}
                    numberOfLines={1}
                  >
                    {session.modelLabel}
                  </Text>
                  <Text style={[styles.time, { color: palette.faint }]} maxFontSizeMultiplier={1.5}>
                    {session.updatedLabel}
                  </Text>
                </View>
              </View>
              <StatusPill
                label={sessionStatusLabels[session.status]}
                tone={sessionTone[session.status]}
              />
            </Pressable>
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: {
    marginHorizontal: spacing.lg,
    gap: spacing.lg,
  },
  hostGroup: {
    gap: spacing.sm,
  },
  hostRow: {
    minHeight: 52,
    paddingHorizontal: spacing.sm,
    borderBottomWidth: layout.hairline,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  hostName: {
    flex: 1,
    minWidth: 0,
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
    fontWeight: '700',
  },
  workspaceStack: {
    gap: spacing.lg,
  },
  workspace: {
    overflow: 'hidden',
  },
  workspaceRow: {
    minHeight: 54,
    paddingHorizontal: spacing.xs,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderRadius: radius.control,
  },
  workspaceCopy: {
    flex: 1,
    minWidth: 0,
  },
  workspaceName: {
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
    fontWeight: '600',
  },
  branchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  branch: {
    fontSize: 11,
    lineHeight: 16,
    flexShrink: 1,
  },
  countStack: {
    alignItems: 'flex-end',
    flexShrink: 0,
  },
  runningCount: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: '600',
  },
  pendingCount: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: '600',
  },
  sessionStack: {
    paddingLeft: spacing.xl,
    gap: spacing.sm,
  },
  sessionRow: {
    minHeight: 76,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
  },
  sessionCopy: {
    flex: 1,
    minWidth: 0,
    gap: 6,
  },
  sessionTitleRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
  },
  sessionTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
    fontWeight: '600',
  },
  unreadDot: {
    width: 8,
    height: 8,
    borderRadius: radius.pill,
    marginTop: 6,
    flexShrink: 0,
  },
  sessionMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  modelLabel: {
    flexShrink: 1,
    fontSize: 11,
    lineHeight: 16,
  },
  time: {
    fontSize: 11,
    lineHeight: 16,
  },
});
