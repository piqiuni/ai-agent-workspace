import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import {
  api,
  ApiError,
  configureHubClient,
  createHubClient,
  type ImageStudioItemPublic,
} from '../src/lib/api';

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
const {
  IMAGE_STUDIO_TEMPLATES,
  applyTemplateToDraft,
  groupStudioItemsByBatch,
  imageResolutionLabel,
} = await import('../src/views/imageStudio/imageStudioTemplates');
const {
  IMAGE_STUDIO_BROWSER_ARCHIVE_MAX_BYTES,
  visibleImageStudioArchiveSelection,
} = await import('../src/views/imageStudio/imageStudioArchivePolicy');

const sampleItem: ImageStudioItemPublic = {
  id: 'img-1',
  batchId: 'batch-1',
  provider: 'openai-compatible',
  model: 'gpt-image-1',
  prompt: 'clean architectural studio desk in blue twilight',
  negativePrompt: 'blurry, text',
  revisedPrompt: null,
  params: {
    category: 'interior',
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
  width: 1536,
  height: 1024,
  url: '/api/image-studio/items/img-1/file',
  downloadUrl: '/api/image-studio/items/img-1/file?download=1',
  createdAt: Date.now(),
};

const idleArchive = {
  status: 'idle' as const,
  loadedBytes: 0,
  totalBytes: 0,
  message: '',
};

const galleryCallbacks = {
  onSearchChange: () => {},
  onCategoryChange: () => {},
  onSelectTemplate: () => {},
  onRefresh: () => {},
  onLoadMore: () => {},
  onPreview: () => {},
  onCopyPrompt: () => {},
  onReuseParams: () => {},
  onDelete: () => {},
  onToggleSelect: () => {},
  onSelectAll: () => {},
  onToggleBatch: () => {},
  onClearSelection: () => {},
  onDownloadSelected: () => {},
  onClearFilters: () => {},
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
    category: 'product',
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
    assert.equal(ok.payload.category, 'product');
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
  assert.equal(hydrated.category, 'interior');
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

test('built-in templates are general, clickable data, and helpers use real item metadata', () => {
  assert.ok(IMAGE_STUDIO_TEMPLATES.length >= 5);
  assert.equal(
    IMAGE_STUDIO_TEMPLATES.some((template) => template.titleKey.includes('屋顶内景总览')),
    false,
  );
  assert.ok(IMAGE_STUDIO_TEMPLATES.every((template) => template.promptKey && template.category));

  const applied = applyTemplateToDraft(DEFAULT_COMPOSER_DRAFT, IMAGE_STUDIO_TEMPLATES[0]!, (key) => key);
  assert.equal(applied.category, 'architecture');
  assert.equal(applied.prompt, 'imageStudio.templates.architecture.prompt');
  assert.equal(applied.size, '1536x1024');

  assert.equal(imageResolutionLabel(sampleItem), '1536 × 1024');
  assert.equal(
    imageResolutionLabel({ ...sampleItem, width: null, height: null }),
    '1536 × 1024',
  );
  assert.equal(
    imageResolutionLabel({
      ...sampleItem,
      width: null,
      height: null,
      params: { ...sampleItem.params, size: 'auto' },
    }),
    '',
  );
  const groups = groupStudioItemsByBatch([
    sampleItem,
    { ...sampleItem, id: 'img-2', filename: 'img-2.png' },
    { ...sampleItem, id: 'img-3', batchId: 'batch-2' },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0]!.multi, true);
  assert.equal(groups[0]!.items.length, 2);
});

test('browser archive selection enforces a conservative aggregate client limit', () => {
  const large = {
    ...sampleItem,
    id: 'img-large',
    filename: 'img-large.png',
    bytes: IMAGE_STUDIO_BROWSER_ARCHIVE_MAX_BYTES + 1,
  };
  assert.deepEqual(visibleImageStudioArchiveSelection([sampleItem, large], ['img-large']), {
    ids: ['img-large'],
    bytes: IMAGE_STUDIO_BROWSER_ARCHIVE_MAX_BYTES + 1,
    exceedsBrowserLimit: true,
  });
  assert.deepEqual(
    visibleImageStudioArchiveSelection([sampleItem, large], ['img-1', 'filtered-out']),
    {
      ids: ['img-1'],
      bytes: sampleItem.bytes,
      exceedsBrowserLimit: false,
    },
  );
});

test('archive download client streams progress and turns a stalled request into a 504', async () => {
  let mode: 'success' | 'timeout' = 'success';
  const seenBodies: string[] = [];
  const fetcher = ((input: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(input), '/api/image-studio/items/archive');
    seenBodies.push(String(init?.body ?? ''));
    if (mode === 'timeout') {
      return new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(new DOMException('Aborted', 'AbortError'));
        if (init?.signal?.aborted) abort();
        else init?.signal?.addEventListener('abort', abort, { once: true });
      });
    }
    return Promise.resolve(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: {
          'Content-Type': 'application/zip',
          'Content-Length': '3',
          'Content-Disposition': 'attachment; filename="image-studio-batch-a.zip"',
        },
      }),
    );
  }) as typeof fetch;
  configureHubClient(createHubClient({ baseUrl: '/api', fetcher }));
  try {
    const progress: Array<[number, number]> = [];
    const download = await api.downloadGeneratedImagesArchive(['img-1', 'img-2'], {
      onProgress: (loaded, total) => progress.push([loaded, total]),
    });
    assert.equal(download.filename, 'image-studio-batch-a.zip');
    assert.equal(download.bytes, 3);
    assert.equal(download.blob.size, 3);
    assert.deepEqual(progress, [
      [0, 3],
      [3, 3],
    ]);
    assert.deepEqual(JSON.parse(seenBodies[0]!), { ids: ['img-1', 'img-2'] });

    mode = 'timeout';
    await assert.rejects(
      api.downloadGeneratedImagesArchive(['img-1'], { timeoutMs: 25 }),
      (cause) => {
        assert.ok(cause instanceof ApiError);
        assert.equal(cause.status, 504);
        assert.match(cause.message, /timed out/);
        return true;
      },
    );
  } finally {
    configureHubClient(createHubClient());
  }
});

test('ImageStudioComposer and ImageStudioGallery render localized states cleanly', () => {
  setLocale('en-US');
  const composerHtml = renderToStaticMarkup(
    createElement(ImageStudioComposer, {
      draft: DEFAULT_COMPOSER_DRAFT,
      settings: null,
      generating: false,
      error: 'Generation failed',
      template: IMAGE_STUDIO_TEMPLATES[0],
      onChange: () => {},
      onGenerate: () => {},
      onRetryGenerate: () => {},
      onClearTemplate: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(composerHtml, /Generation Parameters/);
  assert.match(composerHtml, /data-image-studio-template-detail="architecture"/);
  assert.match(composerHtml, /Retry generation/);
  assert.match(composerHtml, /data-image-studio-generate="true"/);

  const emptyHtml = renderToStaticMarkup(
    createElement(ImageStudioGallery, {
      items: [],
      total: 0,
      searchTotal: 0,
      loading: false,
      loadError: '',
      search: '',
      categoryFilter: '',
      categories: [],
      selectedIds: [],
      selectedTemplateId: null,
      archive: idleArchive,
      ...galleryCallbacks,
    }),
  );
  assert.match(emptyHtml, /No generated images yet/);
  assert.match(emptyHtml, /Apply first template/);
  assert.match(emptyHtml, /data-image-studio-template="architecture"/);
  assert.match(emptyHtml, /type="button"[^>]*data-image-studio-template="architecture"/);

  setLocale('zh-CN');
  const populatedHtml = renderToStaticMarkup(
    createElement(ImageStudioGallery, {
      items: [sampleItem],
      total: 1,
      searchTotal: 1,
      loading: false,
      loadError: '',
      search: '',
      categoryFilter: '',
      categories: [{ category: 'interior', count: 1 }],
      selectedIds: ['img-1'],
      selectedTemplateId: null,
      archive: idleArchive,
      ...galleryCallbacks,
    }),
  );
  assert.match(populatedHtml, /本地图库/);
  assert.match(populatedHtml, /data-image-studio-item="img-1"/);
  assert.match(populatedHtml, /download="img-1.png"/);
  assert.match(populatedHtml, /data-image-studio-resolution="1536x1024"/);
  assert.match(populatedHtml, /data-image-studio-selected="true"/);
  assert.match(populatedHtml, /data-image-studio-download-selected="true"/);

  const errorHtml = renderToStaticMarkup(
    createElement(ImageStudioGallery, {
      items: [],
      total: 0,
      searchTotal: 0,
      loading: false,
      loadError: 'Network down',
      search: '',
      categoryFilter: '',
      categories: [],
      selectedIds: [],
      selectedTemplateId: null,
      archive: {
        status: 'error',
        loadedBytes: 0,
        totalBytes: 0,
        message: '部分文件缺失',
      },
      ...galleryCallbacks,
    }),
  );
  assert.match(errorHtml, /role="alert"/);
  assert.match(errorHtml, /重试加载/);
  assert.match(errorHtml, /data-image-studio-archive-state="error"/);
});
