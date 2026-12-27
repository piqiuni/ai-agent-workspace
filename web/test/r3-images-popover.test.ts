import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

import { setLocale } from '../src/i18n/store';
import { console as zhConsole } from '../src/i18n/locales/zh-CN/console';
import { console as enConsole } from '../src/i18n/locales/en-US/console';
import { composer as zhComposer } from '../src/i18n/locales/zh-CN/composer';
import { composer as enComposer } from '../src/i18n/locales/en-US/composer';
import type { MediaRef, ModelInfo } from '../src/lib/api';
import { Markdown, renderMarkdown } from '../src/lib/markdown';
import { MediaGallery } from '../src/components/transcript/MediaGallery';
import { TranscriptItem } from '../src/components/TranscriptItem';
import { TranscriptStore } from '../src/lib/transcriptStore';
import {
  ComposerModelEffortPopover,
  type ComposerModelProviderGroup,
} from '../src/components/ComposerModelEffortPopover';

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrc = path.resolve(here, '../src');

test('Markdown renders compact inline image reference chips before LocalFilePill across path formats', () => {
  setLocale('zh-CN');
  const media: MediaRef[] = [
    { kind: 'video', url: '/api/hosts/h1/media?token=vid0', name: 'demo.mp4', path: 'C:\\tmp\\demo.mp4' },
    { kind: 'file', url: '/api/hosts/h1/media?token=doc0', name: 'notes.pdf', path: 'C:\\tmp\\notes.pdf' },
    { kind: 'image', url: '/api/hosts/h1/media?token=img0', name: 'shot one.png', path: 'C:\\tmp\\shot one.png' },
    { kind: 'image', url: '/api/hosts/h1/media?token=img1', name: 'dup.png', path: 'C:\\dir-a\\dup.png' },
    { kind: 'image', url: '/api/hosts/h1/media?token=img2', name: 'dup.png', path: 'C:\\dir-b\\dup.png' },
    { kind: 'image', url: '/api/hosts/h1/media?token=img3', name: 'unique_chart.png', path: '/tmp/reports/unique_chart.png' },
  ];

  // Video sits at viewable[0], so image entries map to viewable indices 1, 2, 3, 4 (display #1..#4)
  const source = [
    'See ![首图](sandbox:///C:/tmp/shot%20one.png) and [B版](file:///C:/dir-b/dup.png#L1).',
    'Unique [图表](sandbox:/reports/unique_chart.png), exact ![A](</api/hosts/h1/media?token=img1>).',
    'Ambiguous [dup](dup.png), non-image [notes.md](C:\\tmp\\notes.md), unmatched ![x](C:\\tmp\\other.png).',
  ].join('\n\n');

  const html = renderToStaticMarkup(createElement(Markdown, { source, media }));

  assert.match(html, /class="md-media-ref-chip" data-media-index="1"[^>]*>.*>#1<\/span><span class="md-media-ref-chip__label">首图<\/span>/);
  assert.match(html, /class="md-media-ref-chip" data-media-index="3"[^>]*>.*>#3<\/span><span class="md-media-ref-chip__label">B版<\/span>/);
  assert.match(html, /class="md-media-ref-chip" data-media-index="4"[^>]*>.*>#4<\/span><span class="md-media-ref-chip__label">图表<\/span>/);
  assert.match(html, /class="md-media-ref-chip" data-media-index="2"[^>]*>.*>#2<\/span><span class="md-media-ref-chip__label">A<\/span>/);

  // Ambiguous bare basename must not mis-bind to a media chip
  assert.equal((html.match(/class="md-media-ref-chip"/g) ?? []).length, 4);
  // Non-image and unmatched local paths still render LocalFilePill
  assert.match(html, /data-local-path="C:\\tmp\\notes\.md"/);
  assert.match(html, /data-local-path="C:\\tmp\\other\.png"/);
  // Matched image refs must not fall through to LocalFilePill
  assert.doesNotMatch(html, /data-local-path="C:\/tmp\/shot one\.png"/);
  assert.doesNotMatch(html, /data-local-path="C:\/dir-b\/dup\.png"/);

  // Remote image with no matching media entry still renders MarkdownImage
  const remoteHtml = renderToStaticMarkup(
    createElement('div', null, renderMarkdown('Before ![logo](https://example.test/logo.png) after')),
  );
  assert.match(remoteHtml, /class="md-image"/);
});

test('renderMarkdown groups consecutive image-only paragraphs and list items into .md-media-ref-strip', () => {
  setLocale('en-US');
  const media: MediaRef[] = [
    { kind: 'image', url: '/api/m?t=1', name: 'a.png', path: '/tmp/a.png' },
    { kind: 'image', url: '/api/m?t=2', name: 'b.png', path: '/tmp/b.png' },
    { kind: 'image', url: '/api/m?t=3', name: 'c.png', path: '/tmp/c.png' },
  ];

  const groupedMd = [
    'Intro paragraph',
    '',
    '![a](/tmp/a.png)',
    '',
    '![b](/tmp/b.png)',
    '',
    '- [c](/tmp/c.png)',
    '- ![a](/tmp/a.png)',
    '',
    'Outro paragraph',
    '',
    '1. ![b](/tmp/b.png)',
    '2. ![c](/tmp/c.png)',
  ].join('\n');

  const html = renderToStaticMarkup(
    createElement('div', null, renderMarkdown(groupedMd, 't', undefined, { media })),
  );
  // First 4 refs collapse into one strip; outro splits; ordered list becomes second strip
  assert.equal((html.match(/class="md-media-ref-strip"/g) ?? []).length, 2);
  assert.doesNotMatch(html, /<ul\b/);
  assert.doesNotMatch(html, /<ol\b/);
  assert.match(html, /<p>Intro paragraph<\/p>/);
  assert.match(html, /<p>Outro paragraph<\/p>/);

  // Mixed list containing prose keeps <ul> while still rendering inline chip
  const mixedListHtml = renderToStaticMarkup(
    createElement('div', null, renderMarkdown('- Note text\n- ![a](/tmp/a.png)', 'm', undefined, { media })),
  );
  assert.match(mixedListHtml, /<ul\b/);
  assert.match(mixedListHtml, /<li>Note text<\/li>/);
  assert.match(mixedListHtml, /<li><button[^>]*class="md-media-ref-chip" data-media-index="0"/);
  assert.doesNotMatch(mixedListHtml, /md-media-ref-strip/);
});

test('MediaGallery supports controlled viewerIndex and TranscriptItem wires inline chips cleanly', () => {
  setLocale('en-US');
  const media: MediaRef[] = [
    { kind: 'video', url: '/media/v0.mp4', name: 'v0.mp4', path: '/tmp/v0.mp4' },
    { kind: 'image', url: '/media/i1.png', name: 'i1.png', path: '/tmp/i1.png' },
    { kind: 'image', url: '/media/i2.png', name: 'i2.png', path: '/tmp/i2.png' },
  ];

  // Controlled viewerIndex opens MediaLightbox directly at requested viewable index (2 -> "3 / 3")
  const galleryHtml = renderToStaticMarkup(
    createElement(MediaGallery, {
      media,
      viewerIndex: 2,
      onViewerIndexChange: () => {},
    }),
  );
  assert.match(galleryHtml, /role="dialog"/);
  assert.match(galleryHtml, /3 \/ 3/);
  assert.match(galleryHtml, /src="\/media\/i2\.png"/);

  // TranscriptItem renders compact chips linked to bottom MediaGallery for both user and agent messages
  const store = new TranscriptStore();
  store.reset([
    {
      id: 'turn-1',
      status: 'completed',
      startedAt: 1,
      completedAt: 2,
      items: [
        { id: 'u1', type: 'userMessage', text: 'Check ![i1](/tmp/i1.png)', images: [media[1]!] },
        { id: 'a1', type: 'agentMessage', text: 'Results:\n\n![i1](/tmp/i1.png)\n\n![i2](/tmp/i2.png)', media },
      ],
    },
  ]);
  const userHtml = renderToStaticMarkup(createElement(TranscriptItem, { id: 'u1', store }));
  assert.match(userHtml, /class="md-media-ref-chip" data-media-index="0"/);
  assert.match(userHtml, /class="media-gallery media-gallery--compact"/);

  const agentHtml = renderToStaticMarkup(createElement(TranscriptItem, { id: 'a1', store }));
  assert.match(agentHtml, /class="md-media-ref-strip"/);
  assert.match(agentHtml, /data-media-index="1"/);
  assert.match(agentHtml, /data-media-index="2"/);
  assert.match(agentHtml, /class="media-gallery media-gallery--compact"/);
});

test('2-column model picker keeps persistent search bar and fixed-height zero-jitter layout rules', () => {
  setLocale('zh-CN');
  const shortModels: ModelInfo[] = [
    { id: 'claude-sonnet-4-6', displayName: 'claude-sonnet-4-6', isDefault: true, supportedReasoningEfforts: ['low', 'medium', 'high'] },
  ];
  const groups: ComposerModelProviderGroup[] = [
    { provider: 'codex', label: 'Codex', enabled: true, models: shortModels },
    { provider: 'claude-code', label: 'Claude Code', enabled: true, models: shortModels },
    { provider: 'agy', label: 'AGY', enabled: false, reason: 'CLI 不可用', models: [] },
  ];

  for (const activeProvider of ['codex', 'claude-code', 'agy'] as const) {
    const html = renderToStaticMarkup(
      createElement(ComposerModelEffortPopover, {
        open: true,
        models: shortModels,
        providerGroups: groups,
        activeProvider,
        modelOverride: '',
        effortOverride: '',
        effortOptions: ['low', 'medium', 'high'],
        onSelectModel: () => {},
        onSelectProviderModel: () => {},
        onResetModel: () => {},
        onChangeEffort: () => {},
        onResetEffort: () => {},
        onClose: () => {},
      }),
    );
    assert.match(html, /composer-model-effort-popover has-cli-rail/);
    assert.match(html, /data-testid="composer-model-filter"/);
  }

  const popoverTsx = fs.readFileSync(path.join(webSrc, 'components/ComposerModelEffortPopover.tsx'), 'utf8');
  assert.match(popoverTsx, /setProperty\('--composer-popover-avail'/);
  assert.match(popoverTsx, /const showSearch = hasRail \|\| displayedModels\.length > 5;/);

  const popoverCss = fs.readFileSync(path.join(webSrc, 'styles/components/54-composer-popover.css'), 'utf8');
  assert.match(popoverCss, /\.composer-model-effort-popover\.has-cli-rail\s*\{[^}]*height:\s*min\(320px,\s*var\(--composer-popover-avail,\s*56dvh\)\)/);
  assert.match(popoverCss, /\.composer-model-effort-popover\.has-cli-rail\s*\{[^}]*min-height:\s*min\(240px,\s*var\(--composer-popover-avail,\s*56dvh\)\)/);
  assert.match(popoverCss, /\.composer-model-effort__layout\s*\{[^}]*height:\s*100%/);
  assert.match(popoverCss, /\.composer-model-effort__detail\s*\{[^}]*height:\s*100%/);
  assert.match(popoverCss, /\.has-cli-rail \.composer-model-effort__list\s*\{[^}]*flex:\s*1 1 0;[^}]*max-height:\s*none;[^}]*overflow-y:\s*auto/);
  assert.match(popoverCss, /\.composer-model-effort__head\s*\{[^}]*min-height:\s*28px/);
  assert.match(popoverCss, /\.composer-model-effort__effort-head\s*\{[^}]*min-height:\s*22px/);

  const chatCss = fs.readFileSync(path.join(webSrc, 'styles/components/43-sidebar-chat-layout.css'), 'utf8');
  assert.match(chatCss, /\.md-file-link\.md-file-pill\s*\{[^}]*border:\s*1px solid var\(--line\);[^}]*background:\s*var\(--surface-raised\);[^}]*color:\s*var\(--text-soft\);[^}]*font-size:\s*12px/);
  assert.match(chatCss, /\.md-file-link\.md-file-pill\s*\{[^}]*padding:\s*1px 6px/);
  assert.match(chatCss, /\.md-media-ref-strip\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;[^}]*gap:\s*6px;[^}]*margin:\s*6px 0/);

  for (const rel of [
    'styles/components/43-sidebar-chat-layout.css',
    'styles/components/54-composer-popover.css',
  ]) {
    const raw = fs.readFileSync(path.join(webSrc, rel), 'utf8');
    const lines = raw.split(/\r?\n/).length;
    assert.ok(lines <= 650, `${rel} must stay <= 650 lines (got ${lines})`);
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(raw), false, `${rel}: no hex colors`);
    assert.equal(/\b(?:rgb|hsl)a?\s*\(/i.test(raw), false, `${rel}: no rgb/hsl`);
    assert.equal(/backdrop-filter/i.test(raw), false, `${rel}: no backdrop-filter`);
    assert.equal(/\/\*[^*]*#\d+/.test(raw), false, `${rel}: no #issue comments`);
  }

  assert.deepEqual(Object.keys(zhConsole).sort(), Object.keys(enConsole).sort());
  assert.deepEqual(Object.keys(zhComposer).sort(), Object.keys(enComposer).sort());
});
