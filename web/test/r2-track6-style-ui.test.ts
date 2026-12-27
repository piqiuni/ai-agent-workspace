import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import { imageStudio as enImageStudio } from '../src/i18n/locales/en-US/imageStudio';
import { imageStudio as zhImageStudio } from '../src/i18n/locales/zh-CN/imageStudio';
import type { KeyValueStore } from '../src/lib/desktop';
import {
  api,
  configureHubClient,
  createHubClient,
  type ImageStudioStyleAnalysisResult,
} from '../src/lib/api';

Object.assign(globalThis, { React });

const { DEFAULT_COMPOSER_DRAFT, buildGeneratePayload, ImageStudioComposer } = await import(
  '../src/views/imageStudio/ImageStudioComposer'
);
const { ImageStudioRefImagesBar } = await import(
  '../src/views/imageStudio/ImageStudioRefImagesBar'
);
const {
  ImageStudioStyleAnalyzer,
  estimateDataUrlBytes,
  fitWithinMaxDimension,
} = await import('../src/views/imageStudio/ImageStudioStyleAnalyzer');
const {
  IMAGE_STUDIO_MAX_THUMBNAIL_CHARS,
  applyCustomTemplateToDraft,
  createCustomImageTemplate,
  customTemplateInputFromDraft,
  customTemplateInputFromTemplate,
  isValidTemplateThumbnailDataUrl,
  loadCustomImageTemplates,
  saveCustomImageTemplates,
} = await import('../src/views/imageStudio/imageStudioCustomTemplates');
const { ImageStudioTemplateModal } = await import(
  '../src/views/imageStudio/ImageStudioTemplateModal'
);
const { ImageStudioTemplates } = await import('../src/views/imageStudio/ImageStudioTemplateGrid');

const TINY_WEBP_DATA_URL = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
const SAMPLE_ANALYSIS: ImageStudioStyleAnalysisResult = {
  styleName: 'Soft Gouache',
  summary: 'Muted matte gouache finish with diffused daylight.',
  medium: 'Matte gouache',
  palette: 'Ochre and slate blue',
  lighting: 'Diffused side daylight',
  composition: 'Asymmetric negative space',
  texture: 'Cold-press paper grain',
  stylePrompt: 'matte gouache, muted ochre and slate blue, diffused side daylight',
  negativePrompt: 'neon gloss, watermark',
  suggestedStylePreset: 'natural',
  source: { kind: 'direct-model', provider: 'openai-compatible-chat', model: 'gpt-4o' },
};

test('i18n catalogs mirror every key identically and CSS uses semantic tokens only', () => {
  assert.deepEqual(Object.keys(enImageStudio).sort(), Object.keys(zhImageStudio).sort());

  const cssDir = path.resolve(import.meta.dirname, '../src/styles/components');
  for (const name of ['76-image-studio.css', '77-image-studio-gallery.css']) {
    const css = fs.readFileSync(path.join(cssDir, name), 'utf8');
    const lines = css.split(/\r?\n/).length;
    assert.ok(lines <= 800, `${name} exceeds 800 lines (${lines})`);
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, `${name} must not contain raw hex colors`);
    assert.doesNotMatch(css, /\brgba?\s*\(/i, `${name} must not contain rgb/rgba`);
    assert.doesNotMatch(css, /\bhsla?\s*\(/i, `${name} must not contain hsl/hsla`);
    assert.doesNotMatch(css, /backdrop-filter/i, `${name} must not use backdrop-filter`);
    assert.doesNotMatch(css, /\/\*[^*]*#\d+/, `${name} must not use #123 issue comments`);
  }
});

test('analyzeImageStyle API client posts to /api/image-studio/analyze-style', async () => {
  let seenUrl = '';
  let seenMethod = '';
  let seenBody = '';
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    seenUrl = String(input);
    seenMethod = String(init?.method ?? 'GET');
    seenBody = String(init?.body ?? '');
    return new Response(JSON.stringify(SAMPLE_ANALYSIS), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  configureHubClient(createHubClient({ baseUrl: '/api', fetcher }));
  try {
    const res = await api.analyzeImageStyle({
      image: { dataUrl: TINY_WEBP_DATA_URL, name: 'ref.webp' },
      provider: 'openai-compatible',
    });
    assert.equal(seenUrl, '/api/image-studio/analyze-style');
    assert.equal(seenMethod, 'POST');
    assert.deepEqual(JSON.parse(seenBody).image.name, 'ref.webp');
    assert.equal(res.stylePrompt, SAMPLE_ANALYSIS.stylePrompt);
  } finally {
    configureHubClient(createHubClient());
  }
});

test('buildGeneratePayload combines subject prompt with Visual style cleanly and helpers bound dimensions', () => {
  assert.deepEqual(fitWithinMaxDimension(2560, 1280, 1280), { width: 1280, height: 640 });
  assert.deepEqual(fitWithinMaxDimension(800, 600, 1280), { width: 800, height: 600 });
  assert.ok(estimateDataUrlBytes(TINY_WEBP_DATA_URL) > 0);

  const plain = buildGeneratePayload({
    ...DEFAULT_COMPOSER_DRAFT,
    prompt: 'a ceramic owl figurine',
    stylePrompt: '   ',
  });
  assert.equal(plain.ok, true);
  if (plain.ok) assert.equal(plain.payload.prompt, 'a ceramic owl figurine');

  const styled = buildGeneratePayload({
    ...DEFAULT_COMPOSER_DRAFT,
    prompt: 'a ceramic owl figurine',
    stylePrompt: 'matte gouache, warm ochre palette',
  });
  assert.equal(styled.ok, true);
  if (styled.ok) {
    assert.equal(
      styled.payload.prompt,
      'a ceramic owl figurine\n\nVisual style: matte gouache, warm ochre palette',
    );
  }
});

test('pure style templates preserve subject prompt, validate thumbnails, and stay backward compatible', () => {
  assert.equal(isValidTemplateThumbnailDataUrl(TINY_WEBP_DATA_URL), true);
  assert.equal(isValidTemplateThumbnailDataUrl('data:image/svg+xml;base64,PHN2Zz4='), false);
  assert.equal(isValidTemplateThumbnailDataUrl('https://evil.example/a.png'), false);
  assert.equal(
    isValidTemplateThumbnailDataUrl(
      `data:image/webp;base64,${'A'.repeat(IMAGE_STUDIO_MAX_THUMBNAIL_CHARS)}`,
    ),
    false,
  );

  const backing = new Map<string, string>();
  const storage: KeyValueStore = {
    getItem: (key) => backing.get(key) ?? null,
    setItem: (key, value) => backing.set(key, value),
    removeItem: (key) => backing.delete(key),
  };

  const pureStyle = createCustomImageTemplate(
    {
      name: 'Gouache Editorial',
      description: 'Reusable style only',
      category: 'style',
      prompt: '',
      negativePrompt: 'neon gloss',
      stylePrompt: SAMPLE_ANALYSIS.stylePrompt,
      thumbnailDataUrl: TINY_WEBP_DATA_URL,
      style: 'natural',
    },
    1000,
  );
  saveCustomImageTemplates([pureStyle], storage);
  const loaded = loadCustomImageTemplates(storage);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0]!.stylePrompt, SAMPLE_ANALYSIS.stylePrompt);
  assert.equal(loaded[0]!.thumbnailDataUrl, TINY_WEBP_DATA_URL);

  const appliedPure = applyCustomTemplateToDraft(
    { ...DEFAULT_COMPOSER_DRAFT, prompt: 'a quiet lighthouse in fog', negativePrompt: 'text' },
    loaded[0]!,
  );
  assert.equal(appliedPure.prompt, 'a quiet lighthouse in fog');
  assert.equal(appliedPure.stylePrompt, SAMPLE_ANALYSIS.stylePrompt);
  assert.equal(appliedPure.styleThumbnailDataUrl, TINY_WEBP_DATA_URL);
  assert.equal(appliedPure.negativePrompt, 'neon gloss');

  const inputFromDraft = customTemplateInputFromDraft(appliedPure);
  assert.equal(inputFromDraft.stylePrompt, SAMPLE_ANALYSIS.stylePrompt);
  assert.equal(inputFromDraft.thumbnailDataUrl, TINY_WEBP_DATA_URL);

  const inputFromTpl = customTemplateInputFromTemplate(loaded[0]!);
  assert.equal(inputFromTpl.stylePrompt, SAMPLE_ANALYSIS.stylePrompt);
  assert.equal(inputFromTpl.thumbnailDataUrl, TINY_WEBP_DATA_URL);

  const promptTpl = createCustomImageTemplate(
    { name: 'Legacy Prompt', prompt: 'minimal desk', negativePrompt: '' },
    2000,
  );
  const appliedPrompt = applyCustomTemplateToDraft(appliedPure, promptTpl);
  assert.equal(appliedPrompt.prompt, 'minimal desk');
  assert.equal(appliedPrompt.stylePrompt, '');
});

test('style analysis UI renders analyze button, pills, modal field, and template thumbnail in both locales', () => {
  setLocale('zh-CN');
  const refsHtml = renderToStaticMarkup(
    createElement(ImageStudioRefImagesBar, {
      items: [{ dataUrl: TINY_WEBP_DATA_URL, name: 'ref.webp' }],
      onAddFiles: () => {},
      onRemove: () => {},
      onAnalyzeStyle: () => {},
    }),
  );
  assert.match(refsHtml, /data-image-studio-ref-analyze="0"/);
  assert.match(refsHtml, /分析风格/);

  const analyzerZh = renderToStaticMarkup(
    createElement(ImageStudioStyleAnalyzer, {
      provider: 'openai-compatible',
      stylePrompt: SAMPLE_ANALYSIS.stylePrompt,
      thumbnailDataUrl: TINY_WEBP_DATA_URL,
      referenceImages: [],
      initialAnalysis: SAMPLE_ANALYSIS,
      onStylePromptChange: () => {},
      onThumbnailChange: () => {},
      onSaveAsStyleTemplate: () => {},
    }),
  );
  assert.match(analyzerZh, /data-image-studio-style-pills="true"/);
  assert.match(analyzerZh, /媒介/);
  assert.match(analyzerZh, /色调/);
  assert.match(analyzerZh, /光影/);
  assert.match(analyzerZh, /构图/);
  assert.match(analyzerZh, /质感/);
  assert.match(analyzerZh, /保存为风格模板/);
  assert.doesNotMatch(analyzerZh, /⟦imageStudio\./);

  setLocale('en-US');
  const composerHtml = renderToStaticMarkup(
    createElement(ImageStudioComposer, {
      draft: { ...DEFAULT_COMPOSER_DRAFT, stylePrompt: SAMPLE_ANALYSIS.stylePrompt },
      settings: null,
      generating: false,
      error: '',
      onChange: () => {},
      onGenerate: () => {},
      onSaveAsTemplate: () => {},
    }),
  );
  assert.match(composerHtml, /data-image-studio-style-analyzer="true"/);
  assert.match(composerHtml, /Save as style template/);

  const modalHtml = renderToStaticMarkup(
    createElement(ImageStudioTemplateModal, {
      open: true,
      mode: 'create',
      initialValue: {
        name: 'Gouache Style',
        prompt: '',
        stylePrompt: SAMPLE_ANALYSIS.stylePrompt,
        thumbnailDataUrl: TINY_WEBP_DATA_URL,
      },
      onClose: () => {},
      onSave: () => {},
    }),
  );
  assert.match(modalHtml, /data-image-studio-template-style-prompt-input="true"/);
  assert.match(modalHtml, /Style thumbnail/);

  const pureTpl = createCustomImageTemplate(
    {
      name: 'Gouache Style',
      prompt: '',
      stylePrompt: SAMPLE_ANALYSIS.stylePrompt,
      thumbnailDataUrl: TINY_WEBP_DATA_URL,
    },
    1000,
  );
  const gridHtml = renderToStaticMarkup(
    createElement(ImageStudioTemplates, {
      categories: [],
      items: [],
      searchTotal: 0,
      activeCategory: '',
      selectedTemplateId: null,
      customTemplates: [pureTpl],
      onSelectTemplate: () => {},
      onCategoryChange: () => {},
    }),
  );
  assert.match(gridHtml, new RegExp(`data-image-studio-template-thumb="${pureTpl.id}"`));
  assert.match(gridHtml, /image-studio-template-card--custom/);
  assert.doesNotMatch(gridHtml, /⟦imageStudio\./);
});
