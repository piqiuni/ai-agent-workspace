import {
  Film,
  FileText,
  Image as ImageIcon,
  Volume2,
} from 'lucide-react-native';
import {
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { SovrelPalette } from '../../theme/tokens';
import { layout, radius, spacing, typeScale } from '../../theme/tokens';
import type { SessionStageCopy } from './sessionCopy';
import type { SessionRichBlock } from './types';

function mediaIconFor(kind: 'image' | 'file' | 'audio' | 'video') {
  if (kind === 'image') return ImageIcon;
  if (kind === 'audio') return Volume2;
  if (kind === 'video') return Film;
  return FileText;
}

export function RichContentBlocks({
  blocks,
  palette,
  copy,
}: {
  readonly blocks: readonly SessionRichBlock[];
  readonly palette: SovrelPalette;
  readonly copy: SessionStageCopy;
}) {
  return (
    <View style={styles.stack}>
      {blocks.map((block, index) => {
        const key = `${index}:${block.kind}`;
        if (block.kind === 'text') {
          return (
            <Text
              key={key}
              selectable
              style={[styles.text, { color: palette.textSecondary }]}
              maxFontSizeMultiplier={2}
            >
              {block.text}
            </Text>
          );
        }
        if (block.kind === 'code') {
          return (
            <View
              key={key}
              style={[
                styles.container,
                { backgroundColor: palette.codeSurface, borderColor: palette.border },
              ]}
            >
              <Text
                style={[styles.blockLabel, { color: palette.cyan }]}
                maxFontSizeMultiplier={1.6}
              >
                {block.language}
              </Text>
              <ScrollView
                horizontal
                nestedScrollEnabled
                showsHorizontalScrollIndicator
                style={styles.horizontal}
                contentContainerStyle={styles.codeContent}
              >
                <Text
                  selectable
                  style={[styles.mono, { color: palette.codeText }]}
                  maxFontSizeMultiplier={1.8}
                >
                  {block.code}
                </Text>
              </ScrollView>
            </View>
          );
        }
        if (block.kind === 'diff') {
          return (
            <View
              key={key}
              style={[
                styles.container,
                { backgroundColor: palette.codeSurface, borderColor: palette.border },
              ]}
            >
              <Text
                style={[styles.blockLabel, { color: palette.muted }]}
                maxFontSizeMultiplier={1.6}
              >
                {block.label}
              </Text>
              <ScrollView
                horizontal
                nestedScrollEnabled
                showsHorizontalScrollIndicator
                style={styles.horizontal}
                contentContainerStyle={styles.codeContent}
              >
                <View>
                  {block.lines.map((line, lineIndex) => {
                    const color =
                      line.kind === 'added'
                        ? palette.success
                        : line.kind === 'removed'
                          ? palette.danger
                          : palette.codeText;
                    const marker =
                      line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' ';
                    return (
                      <Text
                        key={`${lineIndex}:${line.kind}`}
                        selectable
                        style={[styles.mono, { color }]}
                        maxFontSizeMultiplier={1.8}
                      >
                        {marker} {line.text}
                      </Text>
                    );
                  })}
                </View>
              </ScrollView>
            </View>
          );
        }
        const Icon = mediaIconFor(block.mediaKind);
        return (
          <View
            key={key}
            accessible
            accessibilityLabel={`${copy.attachmentLabel}: ${block.label}`}
            style={[
              styles.media,
              { backgroundColor: palette.surfaceRaised, borderColor: palette.border },
            ]}
          >
            <Icon color={palette.accentText} size={18} strokeWidth={1.9} />
            <View style={styles.mediaCopy}>
              <Text
                style={[styles.mediaLabel, { color: palette.text }]}
                maxFontSizeMultiplier={1.8}
              >
                {block.label}
              </Text>
              <Text
                style={[styles.mediaDetail, { color: palette.muted }]}
                maxFontSizeMultiplier={1.8}
              >
                {block.detail}
              </Text>
            </View>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: {
    gap: spacing.sm,
    maxWidth: '100%',
  },
  text: {
    fontSize: typeScale.body,
    lineHeight: 24,
  },
  container: {
    borderWidth: layout.hairline,
    borderRadius: radius.sm,
    overflow: 'hidden',
    maxWidth: '100%',
  },
  blockLabel: {
    paddingHorizontal: spacing.sm,
    paddingTop: spacing.sm,
    fontSize: 11,
    lineHeight: 16,
    fontWeight: '700',
  },
  horizontal: {
    maxWidth: '100%',
  },
  codeContent: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
  },
  mono: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: typeScale.mono,
    lineHeight: 20,
  },
  media: {
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
  },
  mediaCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  mediaLabel: {
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
    fontWeight: '600',
  },
  mediaDetail: {
    fontSize: typeScale.caption,
    lineHeight: 18,
  },
});
