import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { setLocale } from '../src/i18n/store';
import { loadCss } from './cssStyles';
import type { Host, HostProviderAuthGroup, HostTelemetry, Workspace } from '../src/lib/api';
import {
  dedupeWorkspaces,
  disambiguatedWorkspaceNames,
} from '../src/lib/workspaceIdentity';

setLocale('en-US');
Object.assign(globalThis, { React });

const { MediaGallery } = await import('../src/components/transcript/MediaGallery');
const { MediaLightbox } = await import('../src/components/MediaLightbox');
const { HostResourceCard } = await import('../src/views/nodes/HostResourceCard');
const { ProjectWorkspaceSettings } = await import('../src/views/ProjectWorkspaceSettings');
const { renderMarkdown } = await import('../src/lib/markdown');

const here = path.dirname(fileURLToPath(import.meta.url));
const artifactDir = path.resolve(here, '../../smoke-artifacts/issue-357-361');
const styles = loadCss(
  'theme.css',
  'components.css',
  'components/31-activity-shell.css',
);

function workspace(id: string, cwd: string, projectId: string): Workspace {
  return {
    id,
    projectId,
    hostId: 'host-a',
    cwd,
    branch: null,
    kind: 'checkout',
    parentWorkspaceId: null,
  };
}

function host(id: string, name: string): Host {
  return {
    id,
    name,
    kind: 'ssh',
    status: 'online',
    hostReachable: true,
    cliStatus: 'ready',
    lastSeenAt: Date.now(),
    error: null,
    serverVersion: '0.1.70',
    enabled: true,
  };
}

function telemetry(now: number): HostTelemetry {
  return {
    status: 'fresh',
    sampledAt: now,
    expiresAt: now + 60_000,
    cpuPercent: 42,
    load1: 1.42,
    cpuCount: 32,
    cpuModel: 'AMD Ryzen Threadripper PRO 5995WX 64-Cores',
    memory: { usedBytes: 64 * 1024 ** 3, totalBytes: 128 * 1024 ** 3, percent: 50 },
    disk: { mount: '/', usedBytes: 512 * 1024 ** 3, totalBytes: 2 * 1024 ** 4, percent: 25 },
    gpu: null,
    gpus: [
      {
        status: 'available',
        index: 0,
        name: 'NVIDIA RTX PRO 6000 Blackwell Workstation Edition',
        percent: 12,
        memoryUsedBytes: 3 * 1024 ** 3,
        memoryTotalBytes: 96 * 1024 ** 3,
        temperatureC: 44,
        powerWatts: 72,
        powerLimitWatts: 600,
        source: 'nvidia-smi',
      },
      {
        status: 'available',
        index: 1,
        name: 'NVIDIA RTX PRO 6000 Blackwell Workstation Edition',
        percent: 8,
        memoryUsedBytes: 2 * 1024 ** 3,
        memoryTotalBytes: 96 * 1024 ** 3,
        temperatureC: 41,
        powerWatts: 61,
        powerLimitWatts: 600,
        source: 'nvidia-smi',
      },
    ],
    network: {
      interfaceName: 'Ethernet 2 (10 Gbps)',
      rxBytesPerSec: 912_345_678,
      txBytesPerSec: 712_345_678,
      linkSpeedMbps: 10_000,
    },
    swap: { usedBytes: 2 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, percent: 12.5 },
    uptimeSec: 864_000,
    error: null,
  };
}

function cliGroup(hostId: string, name: string): HostProviderAuthGroup {
  const now = Date.now();
  return {
    hostId,
    name,
    kind: 'ssh',
    providers: [
      {
        provider: 'codex',
        availability: 'available',
        version: '0.172.0',
        loginStatus: 'authenticated',
        cachedAt: now,
        expiresAt: now + 60_000,
        stale: false,
        errorKind: null,
      },
      {
        provider: 'claude-code',
        availability: 'available',
        version: '2.1.138',
        loginStatus: 'unauthenticated',
        cachedAt: now,
        expiresAt: now + 60_000,
        stale: false,
        errorKind: null,
      },
    ],
  };
}

test('Issue #361: project rows keep a stable Host + canonical path identity', () => {
  const rows = [
    workspace('ws-a', 'C:\\Projects\\3DPrint\\plate-a', 'project-3d'),
    workspace('ws-b', 'C:\\Projects\\3DPrint\\plate-b', 'project-3d'),
    workspace('ws-c', 'C:\\Projects\\3DPrint\\plate-c', 'project-3d'),
    workspace('ws-d', 'C:\\Projects\\3DPrint\\plate-d', 'project-3d'),
    workspace('ws-a', 'C:\\Projects\\3DPrint\\plate-a', 'project-3d'),
  ];
  const unique = dedupeWorkspaces(rows);
  assert.equal(unique.length, 4, 'exact duplicate entity is removed');
  assert.deepEqual(
    unique.map((entry) => entry.id),
    ['ws-a', 'ws-b', 'ws-c', 'ws-d'],
  );

  const names = disambiguatedWorkspaceNames(unique, [
    { id: 'project-3d', name: '3DPrint', roots: [], workspaces: unique },
  ]);
  const labels = unique.map((entry) => names.get(entry.id) ?? '');
  assert.equal(new Set(labels).size, 4, 'four different directories get distinct labels');
  assert.match(labels[0]!, /^3DPrint · /);
  assert.match(labels[1]!, /3DPrint · /);
  assert.notEqual(labels[0], labels[1]);

  const project = { id: 'project-3d', name: '3DPrint', roots: [], workspaces: unique };
  const settingsHtml = renderToStaticMarkup(
    createElement(ProjectWorkspaceSettings, {
      hosts: [host('host-a', 'Studio alpha')],
      projects: [project],
      initialWorkspaces: unique,
      onProjectsChange: () => {},
    }),
  );
  const renderedRows =
    settingsHtml.match(/class="project-workspace-row__name">([^<]+)</g) ?? [];
  assert.equal(renderedRows.length, 4);
  assert.equal(new Set(renderedRows).size, 4, 'settings rows do not repeat one ambiguous name');
  assert.match(settingsHtml, /data-managed-workspace="ws-a"/);
  assert.match(settingsHtml, /data-managed-workspace="ws-d"/);

  const crossHost = workspace('ws-e', 'C:\\Projects\\3DPrint\\plate-a', 'project-3d');
  crossHost.hostId = 'host-b';
  assert.equal(
    dedupeWorkspaces([rows[0]!, crossHost]).length,
    2,
    'same path on another Host is a different entity',
  );
});

test('Issue #357: transcript media exposes a fullscreen target and auxiliary panel target', () => {
  const media = [
    { kind: 'image', url: '/media/one.png', name: 'one.png' },
    { kind: 'video', url: '/media/two.mp4', name: 'two.mp4' },
  ];
  const gallery = renderToStaticMarkup(
    createElement(MediaGallery, { media, onOpen: () => {} }),
  );
  assert.match(gallery, /data-media-action="lightbox"/);
  assert.match(gallery, /class="media-card__panel"/);
  assert.match(gallery, /Preview in panel/);

  const lightbox = renderToStaticMarkup(
    createElement(MediaLightbox, {
      media,
      initialIndex: 1,
      onClose: () => {},
    }),
  );
  assert.match(lightbox, /role="dialog"/);
  assert.match(lightbox, /aria-modal="true"/);
  assert.match(lightbox, /class="media-lightbox__backdrop"/);
  assert.match(lightbox, /data-media-lightbox-kind="video"/);
  assert.match(lightbox, /Previous image/);
  assert.match(lightbox, /Next image/);
  assert.match(lightbox, /Original size/);
  assert.match(lightbox, /2 \/ 2/);

  const markdown = renderMarkdown(
    'Before ![diagram](https://example.test/diagram.png) after',
  );
  const markdownHtml = renderToStaticMarkup(createElement('div', null, markdown));
  assert.match(markdownHtml, /class="md-image"/);
  assert.match(markdownHtml, /src="https:\/\/example\.test\/diagram\.png"/);
  assert.match(markdownHtml, /alt="diagram"/);
});

test('Issue #357: Markdown tables remain readable and contained at 1440/820/390', async (context) => {
  const table = renderMarkdown(
    [
      '| Host | Model | Context | Last error | Notes |',
      '| --- | --- | --- | --- | --- |',
      '| zgca | gpt-6.3-astra | 197K / 272K | none | A long table cell that must stay inside the transcript column. |',
      '| studio | claude-sonnet-4.5 | 115K / 200K | timeout | Another long value with `inline_code` in it. |',
    ].join('\n'),
  );
  const html = renderToStaticMarkup(createElement('div', null, table));
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge',
  }).catch(() => null);
  if (!browser) {
    context.skip('Chromium/Edge is unavailable for layout fixtures');
    return;
  }
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(
      `<style>${styles}</style><main class="transcript-body"><div class="md" data-fixture="table">${html}</div></main>`,
    );
    for (const width of [1440, 820, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const tableStyle = await page.locator('.md-table').evaluate((element) => {
        const cell = element.querySelector('td');
        return {
          fontSize: getComputedStyle(element).fontSize,
          cellFontSize: cell ? getComputedStyle(cell).fontSize : '',
          wrapOverflowX: getComputedStyle(element.parentElement!).overflowX,
        };
      });
      assert.ok(parseFloat(tableStyle.fontSize) >= 13, `${width}px table text is readable`);
      assert.ok(parseFloat(tableStyle.cellFontSize) >= 13, `${width}px table cells are readable`);
      assert.equal(tableStyle.wrapOverflowX, 'auto');
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        `${width}px table must not overflow the page`,
      );
    }
    fs.mkdirSync(artifactDir, { recursive: true });
    for (const locale of ['zh-CN', 'en-US'] as const) {
      setLocale(locale);
      const localizedTable = renderMarkdown(
        [
          '| Host | Model | Context | Last error | Notes |',
          '| --- | --- | --- | --- | --- |',
          '| zgca | gpt-6.3-astra | 197K / 272K | none | A long table cell that must stay inside the transcript column. |',
          '| studio | claude-sonnet-4.5 | 115K / 200K | timeout | Another long value with `inline_code` in it. |',
        ].join('\n'),
      );
      const localizedHtml = renderToStaticMarkup(
        createElement('div', null, localizedTable),
      );
      for (const theme of ['light', 'dark']) {
        await page.setContent(
          `<style>${styles}</style><main class="transcript-body"><div class="md" data-fixture="table">${localizedHtml}</div></main>`,
        );
        await page.evaluate((nextTheme) => {
          document.documentElement.dataset.theme = nextTheme;
        }, theme);
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: 900 });
          await page.screenshot({
            path: path.join(
              artifactDir,
              `markdown-table-${locale}-${theme}-${width}.png`,
            ),
            fullPage: true,
          });
        }
      }
    }
  } finally {
    await browser.close();
  }
});

test('Issue #357: fullscreen media viewer fits desktop and narrow viewports', async (context) => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="760" viewBox="0 0 1200 760">' +
    '<rect width="1200" height="760" fill="#12202b"/>' +
    '<rect x="70" y="70" width="1060" height="620" rx="24" fill="#1d3342"/>' +
    '<circle cx="300" cy="330" r="130" fill="#4fd1c5"/>' +
    '<path d="M420 520 L760 250 L980 560 Z" fill="#f0b35a"/>' +
    '</svg>';
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  const markup = renderToStaticMarkup(
    createElement(MediaLightbox, {
      media: [
        { kind: 'image', url, name: 'layout-evidence.svg' },
        { kind: 'image', url, name: 'second.svg' },
      ],
      onClose: () => {},
    }),
  );
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge',
  }).catch(() => null);
  if (!browser) {
    context.skip('Chromium/Edge is unavailable for layout fixtures');
    return;
  }
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(`<style>${styles}</style>${markup}`);
    fs.mkdirSync(artifactDir, { recursive: true });
    for (const theme of ['light', 'dark']) {
      await page.evaluate((nextTheme) => {
        document.documentElement.dataset.theme = nextTheme;
      }, theme);
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        const geometry = await page.locator('.media-lightbox__shell').evaluate((element) => {
          const box = element.getBoundingClientRect();
          const stage = element.querySelector('.media-lightbox__stage')?.getBoundingClientRect();
          const image = element.querySelector('.media-lightbox__image')?.getBoundingClientRect();
          return {
            left: box.left,
            right: box.right,
            height: box.height,
            stageWidth: stage?.width ?? 0,
            imageWidth: image?.width ?? 0,
            imageHeight: image?.height ?? 0,
          };
        });
        assert.ok(geometry.left >= 0);
        assert.ok(geometry.right <= width + 0.5);
        assert.ok(geometry.imageWidth <= geometry.stageWidth + 0.5);
        assert.ok(geometry.imageHeight <= geometry.height);
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
        );
        await page.screenshot({
          path: path.join(
            artifactDir,
            `media-lightbox-${theme}-${width}.png`,
          ),
        });
      }
    }
  } finally {
    await browser.close();
  }
});

test('Issue #361: Host telemetry cards hold slots at 1440/820/390', async (context) => {
  const now = Date.now();
  const cards = ['alpha', 'beta', 'gamma'].map((name, index) => {
    const hostRow = host(`host-${name}`, `Studio ${name}`);
    return renderToStaticMarkup(
      createElement(HostResourceCard, {
        host: hostRow,
        sample: telemetry(now - index * 1_000),
        probe: null,
        cliGroup: cliGroup(hostRow.id, hostRow.name),
        sampling: false,
        telemetryGraceMs: 30_000,
        paused: false,
        probeBusy: false,
        cliBusy: false,
        anyCliBusy: false,
        toggleBusy: false,
        onProbe: () => {},
        onRefreshCli: () => {},
        onToggleHost: () => {},
        onEditHost: () => {},
      }),
    );
  });
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge',
  }).catch(() => null);
  if (!browser) {
    context.skip('Chromium/Edge is unavailable for layout fixtures');
    return;
  }
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(
      `<style>${styles}</style><main class="activity-canvas-body"><div class="nodes-host-grid">${cards.join('')}</div></main>`,
    );
    for (const width of [1440, 820, 390]) {
      await page.setViewportSize({ width, height: 1200 });
      const heights = await page
        .locator('.nodes-host-card')
        .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
      assert.equal(new Set(heights.map((height) => Math.round(height))).size, 1);

      const metricGeometry = await page
        .locator('.nodes-host-card')
        .first()
        .locator('.nodes-clean-metric')
        .evaluateAll((elements) => elements.map((element) => {
          const box = element.getBoundingClientRect();
          return { height: box.height, top: box.top, left: box.left };
        }));
      assert.equal(
        new Set(metricGeometry.map((row) => Math.round(row.height))).size,
        1,
        `${width}px metric cards share a stable height`,
      );
      assert.ok(
        metricGeometry.every((row) => Math.round(row.height) === (width <= 640 ? 104 : 112)),
        `${width}px metric cards keep their fixed row height`,
      );

      const clippedRates = await page.locator('.nodes-clean-net-lines').evaluateAll((groups) =>
        groups.filter((group) => group.scrollHeight > group.clientHeight + 1 ||
          group.scrollWidth > group.clientWidth + 1).map((group) => group.textContent),
      );
      assert.deepEqual(clippedRates, [], `${width}px both transfer rates must be fully visible`);
      const collisions = await page.locator('.nodes-clean-gpu-thermals').evaluateAll((rows) =>
        rows.filter(row => row.previousElementSibling!.getBoundingClientRect().bottom >
          row.getBoundingClientRect().top + 0.5).length,
      );
      assert.equal(collisions, 0, `${width}px GPU detail and temperature must not overlap`);
      const network = await page
        .locator('.nodes-host-card')
        .first()
        .locator('[data-metric-tile="network"] .nodes-clean-net-value')
        .first()
        .evaluate((element) => {
          const style = getComputedStyle(element);
          const box = element.getBoundingClientRect();
          return {
            height: box.height,
            lineHeight: parseFloat(style.lineHeight) || 0,
            whiteSpace: style.whiteSpace,
            wordBreak: style.wordBreak,
          };
        });
      assert.equal(network.whiteSpace, 'nowrap', `${width}px network value stays on one line`);
      assert.equal(network.wordBreak, 'normal');
      assert.ok(
        network.height <= Math.max(24, network.lineHeight * 2),
        `${width}px network value must not wrap character by character`,
      );

      const footer = await page
        .locator('.nodes-host-card')
        .first()
        .evaluate((card) => {
          const cardBox = card.getBoundingClientRect();
          const actions = card.querySelector('.nodes-clean-foot__actions')?.getBoundingClientRect();
          const head = card.querySelector('.nodes-host-card__head')?.getBoundingClientRect();
          const status = card.querySelector('.nodes-host-card__status-row')?.getBoundingClientRect();
          return {
            cardBottom: cardBox.bottom,
            cardRight: cardBox.right,
            cardLeft: cardBox.left,
            actionLeft: actions?.left ?? 0,
            actionRight: actions?.right ?? 0,
            headBottom: head?.bottom ?? 0,
            statusTop: status?.top ?? 0,
            statusRight: status?.right ?? 0,
            footBottom:
              card.querySelector('.nodes-clean-foot')?.getBoundingClientRect().bottom ?? 0,
          };
        });
      assert.ok(footer.actionLeft >= footer.cardLeft);
      assert.ok(footer.actionRight <= footer.cardRight + 0.5);
      assert.ok(
        footer.cardBottom - footer.footBottom <= 18,
        `${width}px Host footer should close the card rather than float above empty space`,
      );
      if (width > 900) {
        assert.ok(
          footer.statusTop < footer.headBottom,
          'desktop title and status/actions share the header row',
        );
      } else {
        assert.ok(
          footer.statusTop >= footer.headBottom - 0.5,
          'narrow title and status/actions occupy explicit rows',
        );
      }
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        `${width}px Host telemetry must not overflow horizontally`,
      );
      const hostName = await page
        .locator('.nodes-host-card')
        .first()
        .locator('.nodes-host-card__name')
        .evaluate((element) => ({
          text: element.textContent ?? '',
          clientWidth: element.clientWidth,
          scrollWidth: element.scrollWidth,
        }));
      assert.ok(
        hostName.scrollWidth <= hostName.clientWidth + 1,
        `${width}px short Host names must not be clipped: ${hostName.text}`,
      );
    }

    fs.mkdirSync(artifactDir, { recursive: true });
    for (const locale of ['zh-CN', 'en-US'] as const) {
      setLocale(locale);
      const localizedCards = ['alpha', 'beta', 'gamma'].map((name, index) => {
        const hostRow = host(`host-${name}`, `Studio ${name}`);
        return renderToStaticMarkup(
          createElement(HostResourceCard, {
            host: hostRow,
            sample: telemetry(now - index * 1_000),
            probe: null,
            cliGroup: cliGroup(hostRow.id, hostRow.name),
            sampling: false,
            telemetryGraceMs: 30_000,
            paused: false,
            probeBusy: false,
            cliBusy: false,
            anyCliBusy: false,
            toggleBusy: false,
            onProbe: () => {},
            onRefreshCli: () => {},
            onToggleHost: () => {},
            onEditHost: () => {},
          }),
        );
      });
      for (const theme of ['light', 'dark']) {
        await page.setContent(
          `<style>${styles}</style><main class="activity-canvas-body">` +
            `<div class="nodes-host-grid">${localizedCards.join('')}</div></main>`,
        );
        await page.evaluate((nextTheme) => {
          document.documentElement.dataset.theme = nextTheme;
        }, theme);
        await page.setViewportSize({ width: 1440, height: 1200 });
        await page.locator('.nodes-host-grid').screenshot({
          path: path.join(artifactDir, `host-telemetry-${locale}-${theme}-1440.png`),
        });
        await page.setViewportSize({ width: 390, height: 2400 });
        await page.locator('.nodes-host-card').first().screenshot({
          path: path.join(artifactDir, `host-telemetry-${locale}-${theme}-390.png`),
        });
      }
    }
  } finally {
    await browser.close();
  }
});
