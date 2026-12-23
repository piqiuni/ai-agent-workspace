import { useState, type ReactElement } from 'react';
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  ChevronDown,
  ChevronRight,
  CircleAlert,
  FileCode2,
  Folder,
  FolderOpen,
} from 'lucide-react-native';
import {
  InlineNotice,
  StateView,
  StatusPill,
} from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, minimumTouchTarget, radius, spacing, typeScale } from '../../theme/tokens';
import type { ArtifactController } from './artifactController';
import {
  artifactStateErrorTitle,
  diffNoticeText,
  diffStatusText,
  formatTemplate,
} from './artifactPresentation';
import type { ArtifactState, DiffFile, DiffTreeNode } from './types';

function statusTone(status: DiffFile['status']): 'success' | 'danger' | 'accent' | 'neutral' {
  if (status === 'added' || status === 'untracked') return 'success';
  if (status === 'deleted') return 'danger';
  if (status === 'modified' || status === 'renamed') return 'accent';
  return 'neutral';
}

function lineNumber(value: number | null): string {
  return value === null ? '' : String(value);
}

export function ArtifactChangesPanel({
  state,
  controller,
}: {
  readonly state: ArtifactState;
  readonly controller: ArtifactController | null;
}) {
  const { palette, copy } = useAppShell();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const snapshot = state.snapshot;

  if (!snapshot) {
    if (
      state.phase === 'error' ||
      state.phase === 'offline' ||
      state.phase === 'disposed'
    ) {
      return (
        <StateView
          kind={state.phase === 'offline' ? 'offline' : 'error'}
          title={artifactStateErrorTitle(state.errorCode, copy.artifacts)}
          body={
            state.phase === 'offline'
              ? copy.artifacts.offline
              : copy.artifacts.errorBody
          }
        />
      );
    }
    return (
      <StateView
        kind="loading"
        title={copy.artifacts.loading}
        body={copy.artifacts.loadingBody}
      />
    );
  }

  if (snapshot.diff.files.length === 0) {
    if (snapshot.truncated) {
      return (
        <View style={styles.container} testID="artifact-changes-panel">
          <InlineNotice text={copy.artifacts.truncated} tone="warning" />
        </View>
      );
    }
    return (
      <StateView
        kind="empty"
        title={copy.artifacts.noChanges}
        body={copy.artifacts.emptyBody}
      />
    );
  }

  const selected =
    snapshot.diff.files.find((file) => file.id === state.selectedFileId) ??
    snapshot.diff.files[0] ??
    null;

  const toggleDirectory = (id: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderNodes = (
    nodes: readonly DiffTreeNode[],
    depth: number,
  ): ReactElement[] => {
    const inset = spacing.sm + Math.min(depth, 5) * 14;
    return nodes.flatMap((node) => {
      if (node.kind === 'directory') {
        const isCollapsed = collapsed.has(node.id);
        const Chevron = isCollapsed ? ChevronRight : ChevronDown;
        const FolderIcon = isCollapsed ? Folder : FolderOpen;
        const stats = formatTemplate(copy.artifacts.fileStats, {
          additions: node.additions,
          deletions: node.deletions,
        });
        return [
          <Pressable
            key={node.id}
            accessibilityRole="button"
            accessibilityState={{ expanded: !isCollapsed }}
            accessibilityLabel={`${node.name}. ${stats}`}
            onPress={() => toggleDirectory(node.id)}
            style={[styles.treeRow, { paddingLeft: inset }]}
          >
            <Chevron color={palette.muted} size={16} strokeWidth={2} />
            <FolderIcon color={palette.accentText} size={17} strokeWidth={2} />
            <Text
              style={[styles.treeNodeName, { color: palette.text }]}
              maxFontSizeMultiplier={1.7}
              numberOfLines={1}
            >
              {node.name}
            </Text>
            <Text style={[styles.treeStats, { color: palette.muted }]} maxFontSizeMultiplier={1.5}>
              {stats}
            </Text>
          </Pressable>,
          ...(isCollapsed ? [] : renderNodes(node.children, depth + 1)),
        ];
      }

      const isSelected = node.fileId === selected?.id;
      const FileIcon = node.failed ? CircleAlert : FileCode2;
      return [
        <Pressable
          key={node.id}
          accessibilityRole="button"
          accessibilityState={{ selected: isSelected }}
          accessibilityLabel={`${node.displayPath}. ${diffStatusText(node.status, copy.artifacts)}`}
          onPress={() => controller?.selectFile(node.fileId)}
          style={[
            styles.treeRow,
            {
              paddingLeft: inset + 16,
              backgroundColor: isSelected ? palette.surfaceSelected : 'transparent',
            },
          ]}
        >
          <FileIcon
            color={node.failed ? palette.danger : palette.muted}
            size={16}
            strokeWidth={2}
          />
          <View style={styles.fileTreeCopy}>
            <Text
              style={[styles.treeNodeName, { color: palette.text }]}
              maxFontSizeMultiplier={1.7}
              numberOfLines={2}
            >
              {node.name}
            </Text>
            <Text
              style={[styles.fileTreePath, { color: palette.muted }]}
              maxFontSizeMultiplier={1.5}
              numberOfLines={1}
            >
              {node.displayPath}
            </Text>
          </View>
          <Text style={[styles.treeStats, { color: palette.success }]} maxFontSizeMultiplier={1.5}>
            +{node.additions}
          </Text>
          <Text style={[styles.treeStats, { color: palette.danger }]} maxFontSizeMultiplier={1.5}>
            -{node.deletions}
          </Text>
        </Pressable>,
      ];
    });
  };

  return (
    <View style={styles.container} testID="artifact-changes-panel">
      {state.phase === 'offline' ? (
        <InlineNotice text={copy.artifacts.offline} tone="warning" />
      ) : null}
      {snapshot.truncated ? (
        <InlineNotice text={copy.artifacts.truncated} tone="warning" />
      ) : null}
      <Text style={[styles.sectionLabel, { color: palette.muted }]} maxFontSizeMultiplier={1.6}>
        {copy.artifacts.files}
      </Text>
      <View style={[styles.tree, { borderColor: palette.border, backgroundColor: palette.surface }]}>
        {renderNodes(snapshot.diff.tree, 0)}
      </View>

      {selected ? (
        <View style={styles.diffBlock} testID={`artifact-diff-${selected.id}`}>
          <View style={styles.diffHeader}>
            <View style={styles.diffTitleCopy}>
              <Text
                style={[styles.diffPath, { color: palette.text }]}
                maxFontSizeMultiplier={1.7}
                selectable
              >
                {selected.displayPath}
              </Text>
              <Text style={[styles.diffStats, { color: palette.muted }]} maxFontSizeMultiplier={1.5}>
                {formatTemplate(copy.artifacts.fileStats, {
                  additions: selected.additions,
                  deletions: selected.deletions,
                })}
              </Text>
            </View>
            <StatusPill
              label={diffStatusText(selected.status, copy.artifacts)}
              tone={statusTone(selected.status)}
            />
          </View>

          {selected.truncated ? (
            <InlineNotice text={copy.artifacts.truncated} tone="warning" />
          ) : null}
          {selected.failure ? (
            <InlineNotice text={copy.artifacts.unavailableDiff} tone="danger" />
          ) : (
            <ScrollView
              horizontal
              nestedScrollEnabled
              showsHorizontalScrollIndicator
              contentContainerStyle={styles.diffScroll}
              style={[
                styles.diffSurface,
                { backgroundColor: palette.codeSurface, borderColor: palette.border },
              ]}
            >
              <View style={styles.diffLines}>
                {selected.lines.map((line, index) => {
                  if (line.kind === 'notice') {
                    return (
                      <View
                        key={`notice-${index}`}
                        style={[styles.diffLine, { backgroundColor: palette.warningSoft }]}
                      >
                        <Text
                          style={[styles.noticeText, { color: palette.warning }]}
                          maxFontSizeMultiplier={1.7}
                        >
                          {diffNoticeText(line.code, copy.artifacts)}
                        </Text>
                      </View>
                    );
                  }
                  const background =
                    line.kind === 'add'
                      ? palette.successSoft
                      : line.kind === 'delete'
                        ? palette.dangerSoft
                        : line.kind === 'hunk'
                          ? palette.accentSoft
                          : 'transparent';
                  const foreground =
                    line.kind === 'hunk'
                      ? palette.accentText
                      : line.kind === 'meta'
                        ? palette.muted
                        : palette.codeText;
                  return (
                    <View
                      key={`line-${index}`}
                      style={[styles.diffLine, { backgroundColor: background }]}
                    >
                      <Text style={[styles.lineNumber, { color: palette.faint }]}>
                        {lineNumber(line.oldLine)}
                      </Text>
                      <Text style={[styles.lineNumber, { color: palette.faint }]}>
                        {lineNumber(line.newLine)}
                      </Text>
                      <Text
                        selectable
                        style={[styles.codeText, { color: foreground }]}
                        maxFontSizeMultiplier={1.5}
                      >
                        {line.text.length > 0 ? line.text : ' '}
                      </Text>
                    </View>
                  );
                })}
              </View>
            </ScrollView>
          )}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: spacing.sm,
  },
  sectionLabel: {
    fontSize: typeScale.caption,
    lineHeight: 18,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  tree: {
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    overflow: 'hidden',
  },
  treeRow: {
    minHeight: minimumTouchTarget,
    paddingRight: spacing.sm,
    paddingVertical: spacing.xs,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  fileTreeCopy: {
    flex: 1,
    minWidth: 0,
  },
  treeNodeName: {
    flexShrink: 1,
    fontSize: typeScale.label,
    lineHeight: 18,
    fontWeight: '600',
  },
  fileTreePath: {
    fontSize: 11,
    lineHeight: 15,
  },
  treeStats: {
    fontSize: 11,
    lineHeight: 15,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  diffBlock: {
    gap: spacing.sm,
    paddingTop: spacing.xs,
  },
  diffHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
  },
  diffTitleCopy: {
    flex: 1,
    minWidth: 0,
  },
  diffPath: {
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
    fontWeight: '700',
  },
  diffStats: {
    marginTop: 2,
    fontSize: typeScale.caption,
    lineHeight: 17,
  },
  diffSurface: {
    borderWidth: layout.hairline,
    borderRadius: radius.card,
  },
  diffScroll: {
    flexGrow: 0,
    alignItems: 'flex-start',
  },
  diffLines: {
    minWidth: 360,
  },
  diffLine: {
    minHeight: 24,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
  },
  lineNumber: {
    width: 28,
    textAlign: 'right',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 11,
    lineHeight: 19,
    fontVariant: ['tabular-nums'],
  },
  codeText: {
    flexShrink: 0,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: typeScale.mono,
    lineHeight: 19,
  },
  noticeText: {
    fontSize: typeScale.caption,
    lineHeight: 18,
    fontWeight: '600',
  },
});
