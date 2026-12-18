import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type { ImageStudioItemPublic } from '../src/lib/api';

Object.assign(globalThis, { React });

const {
  DEFAULT_COMPOSER_DRAFT,
  buildGeneratePayload,
  draftFromHistoryItem,
  ImageStudioComposer,
} = await import('../src/views/imageStudio/ImageStudioComposer');
const { ImageStudioGallery, toLightboxMediaRefs } = await import(
  '../src/views/imageStudio/ImageStudioGallery'
);

const sampleItem: ImageStudioItemPublic = {
  id: 'img-1',
  batchId: 'batch-1',
  provider: 'openai-compatible',
  model: 'gpt-image-1',
  prompt: 'clean architectural studio desk in blue twilight',
  negativePrompt: 'blurry, text',
  revisedPrompt: null,
  params: {
    size: '1536x1024',
    aspectRatio: '3:2',
    quality: 'high',
    style: 'vivid',
    n: 2,
    seed: 12345,
    responseFormat: 'b64_json',
    steps: 28,
    guidanceScale: 6.5,
    extraParams: { background: 'transparent' },
  },
  filename: 'img-1.png',
  mime: 'image/png',
  bytes: 4096,
  url: '/api/image-studio/items/img-1/file',
  downloadUrl: '/api/image-studio/items/img-1/file?download=1',
  createdAt: Date.now(),
};

test('buildGeneratePayload validates prompt, numeric fields, and extraParams JSON', () => {
  const empty = buildGeneratePayload(DEFAULT_COMPOSER_DRAFT);
  assert.equal(empty.ok, false);
  if (!empty.ok) {
    assert.equal(empty.errorKey, 'imageStudio.composer.validation.promptRequired');
  }

  const badSeed = buildGeneratePayload({
    ...DEFAULT_COMPOSER_DRAFT,
    prompt: 'forest',
    seed: '-5',
  });
  assert.equal(badSeed.ok, false);

  const badJson = buildGeneratePayload({
    ...DEFAULT_COMPOSER_DRAFT,
    prompt: 'forest',
    extraParamsJson: '[1,2,3]',
  });
  assert.equal(badJson.ok, false);

  const ok = buildGeneratePayload({
    ...DEFAULT_COMPOSER_DRAFT,
    prompt: 'minimalist lamp',
    negativePrompt: 'watermark',
    n: 3,
    seed: '99',
    steps: '30',
    guidanceScale: '7.5',
    extraParamsJson: '{"output_format":"png"}',
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.payload.prompt, 'minimalist lamp');
    assert.equal(ok.payload.negativePrompt, 'watermark');
    assert.equal(ok.payload.n, 3);
    assert.equal(ok.payload.seed, 99);
    assert.equal(ok.payload.steps, 30);
    assert.equal(ok.payload.guidanceScale, 7.5);
    assert.deepEqual(ok.payload.extraParams, { output_format: 'png' });
  }
});

test('draftFromHistoryItem hydrates composer params and toLightboxMediaRefs maps items', () => {
  const hydrated = draftFromHistoryItem(sampleItem);
  assert.equal(hydrated.provider, 'openai-compatible');
  assert.equal(hydrated.model, 'gpt-image-1');
  assert.equal(hydrated.prompt, sampleItem.prompt);
  assert.equal(hydrated.negativePrompt, 'blurry, text');
  assert.equal(hydrated.size, '1536x1024');
  assert.equal(hydrated.quality, 'high');
  assert.equal(hydrated.seed, '12345');
  assert.equal(hydrated.steps, '28');
  assert.equal(hydrated.guidanceScale, '6.5');
  assert.deepEqual(JSON.parse(hydrated.extraParamsJson), { background: 'transparent' });

  const refs = toLightboxMediaRefs([sampleItem]);
  assert.deepEqual(refs, [
    {
      kind: 'image',
      url: '/api/image-studio/items/img-1/file',
      name: 'img-1.png',
      mime: 'image/png',
    },
  ]);
});

test('ImageStudioComposer and ImageStudioGallery render localized states cleanly', () => {
  setLocale('en-US');
  const composerHtml = renderToStaticMarkup(
    createElement(ImageStudioComposer, {
      draft: DEFAULT_COMPOSER_DRAFT,
      settings: null,
      generating: false,
      error: '',
      onChange: () => {},
      onGenerate: () => {},
    }),
  );
  assert.match(composerHtml, /Generation Parameters/);
  assert.match(composerHtml, /data-image-studio-generate="true"/);

  const emptyHtml = renderToStaticMarkup(
    createElement(ImageStudioGallery, {
      items: [],
      total: 0,
      loading: false,
      search: '',
      onSearchChange: () => {},
      onRefresh: () => {},
      onLoadMore: () => {},
      onPreview: () => {},
      onCopyPrompt: () => {},
      onReuseParams: () => {},
      onDelete: () => {},
    }),
  );
  assert.match(emptyHtml, /No generated images yet/);

  setLocale('zh-CN');
  const populatedHtml = renderToStaticMarkup(
    createElement(ImageStudioGallery, {
      items: [sampleItem],
      total: 1,
      loading: false,
      search: '',
      onSearchChange: () => {},
      onRefresh: () => {},
      onLoadMore: () => {},
      onPreview: () => {},
      onCopyPrompt: () => {},
      onReuseParams: () => {},
      onDelete: () => {},
    }),
  );
  assert.match(populatedHtml, /本地图库/);
  assert.match(populatedHtml, /data-image-studio-item="img-1"/);
  assert.match(populatedHtml, /download="img-1.png"/);
});
