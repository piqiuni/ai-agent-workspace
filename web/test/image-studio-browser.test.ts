import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import type { ImageStudioItemPublic } from '../src/lib/api';
import { IMAGE_STUDIO_BROWSER_ARCHIVE_MAX_BYTES } from '../src/views/imageStudio/imageStudioArchivePolicy';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082',
  'hex',
);
const ZIP_FIXTURE = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('fixture-zip')]);

interface HoldGate {
  entered: () => void;
  release: () => void;
  enteredPromise: Promise<void>;
  releasePromise: Promise<void>;
}

function makeGate(): HoldGate {
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const releasePromise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { entered, release, enteredPromise, releasePromise };
}

function item(
  id: string,
  batchId: string,
  category: string,
  prompt: string,
  promptOffset = 0,
): ImageStudioItemPublic {
  return {
    id,
    batchId,
    provider: 'openai-compatible',
    model: 'local-image',
    prompt,
    negativePrompt: 'blur, watermark',
    revisedPrompt: null,
    params: {
      category,
      size: '2048x1365',
      aspectRatio: '3:2',
      quality: 'high',
      style: 'natural',
      n: 4,
      seed: 42,
      responseFormat: 'b64_json',
      steps: 24,
      guidanceScale: 6.5,
      extraParams: {},
    },
    filename: `${id}.png`,
    mime: 'image/png',
    bytes: 4096 + promptOffset,
    width: 2048,
    height: 1365,
    url: `/api/image-studio/items/${id}/file`,
    downloadUrl: `/api/image-studio/items/${id}/file?download=1`,
    createdAt: 1_700_000_000_000 + promptOffset,
  };
}

test('Image Studio templates, batch ZIP, recovery, and responsive workflows stay usable', async (t) => {
  const browser = await chromium.launch({
    channel:
      process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined),
  }).catch(() => null);
  if (!browser) return t.skip('Chromium/Edge unavailable');
  t.after(() => browser.close());

  const server = await createServer({
    configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 23924, hmr: false, open: false },
    logLevel: 'error',
  });
  t.after(() => server.close());
  await server.listen();

  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    acceptDownloads: true,
  });
  await context.addInitScript(() => localStorage.setItem('codex.prefs.locale', 'en-US'));
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  let items: ImageStudioItemPublic[] = [
    item('img-1', 'batch-interior', 'interior', 'Quiet reading room with oak shelves', 0),
    item('img-2', 'batch-interior', 'interior', 'Quiet reading room in morning light', 1),
    item('img-3', 'batch-interior', 'interior', 'Quiet reading room with linen chairs', 2),
    item('img-4', 'batch-interior', 'interior', 'Quiet reading room detail', 3),
    item('img-product-1', 'batch-product', 'product', 'Minimal desk lamp on plaster', 20),
  ];
  let failListOnce = true;
  let failFilterOnce: string | null = null;
  let failFirstGenerate = true;
  let failFirstArchive = true;
  let archiveHold: HoldGate | null = null;
  let generateHold: HoldGate | null = null;
  let listHold: HoldGate | null = null;
  const listQueries: Array<{ search: string | null; category: string | null }> = [];
  const archiveBodies: string[][] = [];
  const generateBodies: Array<Record<string, unknown>> = [];
  const deletedIds: string[] = [];

  const settings = {
    activeProvider: 'openai-compatible',
    providers: {
      'openai-compatible': {
        provider: 'openai-compatible',
        apiBaseUrl: 'http://127.0.0.1:9999/v1',
        model: 'local-image',
        apiKeyConfigured: true,
        apiKeyHint: '••••0000',
      },
      'gemini-imagen': {
        provider: 'gemini-imagen',
        apiBaseUrl: 'http://127.0.0.1:9999/v1beta',
        model: 'imagen-local',
        apiKeyConfigured: true,
        apiKeyHint: '••••1111',
      },
      'gemini-generate': {
        provider: 'gemini-generate',
        apiBaseUrl: 'http://127.0.0.1:9999/v1beta',
        model: 'gemini-local',
        apiKeyConfigured: true,
        apiKeyHint: '••••2222',
      },
    },
    defaults: {
      model: 'local-image',
      size: '1024x1024',
      aspectRatio: '1:1',
      quality: 'high',
      style: '',
      n: 2,
      responseFormat: 'b64_json',
      steps: null,
      guidanceScale: null,
    },
    updatedAt: null,
  };

  await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    if (url.pathname === '/api/auth/csrf') {
      return route.fulfill({ json: { token: 'fixture-csrf' } });
    }
    if (url.pathname === '/api/image-studio/settings' && method === 'GET') {
      return route.fulfill({ json: { settings } });
    }
    if (url.pathname === '/api/image-studio/settings' && method === 'PUT') {
      return route.fulfill({ json: { settings } });
    }
    if (url.pathname === '/api/image-studio/items' && method === 'GET') {
      const search = url.searchParams.get('search');
      const category = url.searchParams.get('category');
      listQueries.push({ search, category });
      const activeHold = listHold;
      listHold = null;
      if (activeHold) {
        activeHold.entered();
        await activeHold.releasePromise;
      }
      if (failListOnce) {
        failListOnce = false;
        return route.fulfill({
          status: 503,
          json: { error: 'Gallery unavailable', code: 'image_studio_error' },
        });
      }
      if (failFilterOnce && (search ?? '') === failFilterOnce) {
        failFilterOnce = null;
        return route.fulfill({
          status: 503,
          json: { error: 'Filtered gallery unavailable', code: 'image_studio_error' },
        });
      }
      const needle = (search ?? '').trim().toLowerCase();
      const searchFiltered = items.filter((entry) => {
        if (!needle) return true;
        return [entry.prompt, entry.model, entry.negativePrompt, entry.params.category]
          .join(' ')
          .toLowerCase()
          .includes(needle);
      });
      const categoryMap = new Map<string, number>();
      for (const entry of searchFiltered) {
        if (!entry.params.category) continue;
        categoryMap.set(entry.params.category, (categoryMap.get(entry.params.category) ?? 0) + 1);
      }
      const categories = Array.from(categoryMap, ([name, count]) => ({
        category: name,
        count,
      }));
      const filtered = searchFiltered.filter(
        (entry) => !category || entry.params.category === category,
      );
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 24);
      return route.fulfill({
        json: {
          items: filtered.slice(offset, offset + limit),
          total: filtered.length,
          searchTotal: searchFiltered.length,
          limit,
          offset,
          categories,
        },
      });
    }
    const fileMatch = url.pathname.match(/^\/api\/image-studio\/items\/([^/]+)\/file$/);
    if (fileMatch && method === 'GET') {
      return route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
    }
    if (url.pathname === '/api/image-studio/generate' && method === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>;
      generateBodies.push(body);
      const activeHold = generateHold;
      generateHold = null;
      if (activeHold) {
        activeHold.entered();
        await activeHold.releasePromise;
      }
      if (failFirstGenerate) {
        failFirstGenerate = false;
        return route.fulfill({
          status: 502,
          json: { error: 'Provider temporarily unavailable', code: 'provider_request_failed' },
        });
      }
      const count = Math.max(1, Number(body.n) || 1);
      const batchId = `batch-generated-${generateBodies.length}`;
      const created = Array.from({ length: count }, (_, index) =>
        item(
          `generated-${generateBodies.length}-${index}`,
          batchId,
          String(body.category ?? ''),
          String(body.prompt ?? 'Generated image'),
          100 + index,
        ),
      );
      items = [...created.slice().reverse(), ...items];
      return route.fulfill({ status: 201, json: { batchId, items: created } });
    }
    if (url.pathname === '/api/image-studio/items/archive' && method === 'POST') {
      const body = request.postDataJSON() as { ids: string[] };
      archiveBodies.push(body.ids);
      const activeHold = archiveHold;
      archiveHold = null;
      if (activeHold) {
        activeHold.entered();
        await activeHold.releasePromise;
      }
      if (failFirstArchive) {
        failFirstArchive = false;
        return route.fulfill({
          status: 404,
          json: {
            error: '1 of 4 image files could not be found',
            code: 'archive_files_missing',
            requestedCount: body.ids.length,
            missingCount: 1,
            missingIds: [body.ids[0]],
          },
        });
      }
      return route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'application/zip',
          'Content-Disposition': 'attachment; filename="image-studio-batch-int.zip"',
          'Content-Length': String(ZIP_FIXTURE.length),
        },
        body: ZIP_FIXTURE,
      });
    }
    const deleteMatch = url.pathname.match(/^\/api\/image-studio\/items\/([^/]+)$/);
    if (deleteMatch && method === 'DELETE') {
      const id = decodeURIComponent(deleteMatch[1]!);
      deletedIds.push(id);
      items = items.filter((entry) => entry.id !== id);
      return route.fulfill({ json: { ok: true } });
    }
    return route.abort();
  });

  const listResponse = (predicate: (url: URL) => boolean) =>
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/image-studio/items' &&
        predicate(new URL(response.url())),
    );

  try {
    await page.goto(`${server.resolvedUrls!.local[0]}test/fixtures/image-studio.html`, {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    });

    await page.getByRole('alert').filter({ hasText: 'Gallery unavailable' }).waitFor();
    await Promise.all([
      listResponse((url) => !url.searchParams.has('search') && !url.searchParams.has('category')),
      page.getByRole('button', { name: 'Retry loading' }).click(),
    ]);
    await page.locator('[data-image-studio-item="img-1"]').waitFor();

    const search = page.getByLabel('Search generation history');
    const downloadButton = page.locator('[data-image-studio-download-selected="true"]');
    listHold = makeGate();
    const heldList = listHold;
    await search.fill('reading room');
    await heldList.enteredPromise;
    const oldFilterResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/image-studio/items' &&
        new URL(response.url()).searchParams.get('search') === 'reading room',
    );
    await search.fill('oak');
    await page.waitForTimeout(10);
    assert.equal(await page.locator('[data-image-studio-item]').count(), 0);
    assert.equal(await downloadButton.count(), 0);
    heldList.release();
    await oldFilterResponse;
    await page.waitForTimeout(20);
    assert.equal(await page.locator('[data-image-studio-item]').count(), 0);
    await Promise.all([
      listResponse((url) => !url.searchParams.has('search') && !url.searchParams.has('category')),
      page.getByRole('button', { name: 'Clear search' }).click(),
    ]);
    await page.locator('[data-image-studio-item="img-1"]').waitFor();

    const originalBytes = items[0]!.bytes;
    items[0]!.bytes = IMAGE_STUDIO_BROWSER_ARCHIVE_MAX_BYTES + 1;
    await Promise.all([
      listResponse((url) => !url.searchParams.has('search') && !url.searchParams.has('category')),
      page.getByRole('button', { name: 'Refresh' }).click(),
    ]);
    await page.locator('[data-image-studio-item="img-1"]').waitFor();
    await page.locator('[data-image-studio-item="img-1"] input[type="checkbox"]').check();
    assert.equal(await downloadButton.isEnabled(), true);
    await downloadButton.click();
    const clientLimitError = page.locator('[data-image-studio-archive-state="error"]');
    await clientLimitError.waitFor();
    assert.match(await clientLimitError.innerText(), /browser download limit of 64 MiB/);
    assert.equal(archiveBodies.length, 0);
    await page.getByRole('button', { name: 'Clear selection' }).click();
    items[0]!.bytes = originalBytes;
    await Promise.all([
      listResponse((url) => !url.searchParams.has('search') && !url.searchParams.has('category')),
      page.getByRole('button', { name: 'Refresh' }).click(),
    ]);
    await page.locator('[data-image-studio-item="img-1"]').waitFor();

    const templateCards = page.locator('[data-image-studio-template]');
    assert.equal(await templateCards.count(), 5);
    for (let index = 0; index < 5; index += 1) {
      assert.equal(await templateCards.nth(index).evaluate((node) => node.tagName), 'BUTTON');
      assert.equal(await templateCards.nth(index).getAttribute('tabindex'), null);
    }

    assert.equal(await downloadButton.isDisabled(), true);
    const reasonId = await downloadButton.getAttribute('aria-describedby');
    assert.equal(reasonId, 'image-studio-download-reason');
    assert.match(await page.locator(`#${reasonId}`).innerText(), /Select at least one image/);

    const architecture = page.locator('[data-image-studio-template="architecture"]');
    await page.getByLabel('Aspect Ratio').selectOption('16:9');
    await page.getByLabel('Size').selectOption('1792x1024');
    await architecture.focus();
    assert.equal(
      await architecture.evaluate((node) => document.activeElement === node),
      true,
    );
    await Promise.all([
      listResponse((url) => url.searchParams.get('category') === 'architecture'),
      page.keyboard.press('Enter'),
    ]);
    await page.locator('[data-image-studio-template-detail="architecture"]').waitFor();
    assert.equal(await architecture.getAttribute('aria-pressed'), 'true');
    assert.match(
      await page.locator('[data-image-studio-prompt="true"]').inputValue(),
      /architectural photograph/,
    );
    assert.equal(
      await page.getByLabel('Aspect Ratio').inputValue(),
      '16:9',
      'built-in template must preserve user aspect ratio',
    );
    assert.equal(
      await page.getByLabel('Size').inputValue(),
      '1792x1024',
      'built-in template must preserve user size',
    );

    await page.locator('[data-image-studio-save-template="true"]').click();
    const templateModal = page.locator('[data-image-studio-template-modal="true"]');
    await templateModal.waitFor();
    await page.locator('[data-image-studio-template-name-input="true"]').fill('My Studio Preset');
    await page.locator('[data-image-studio-template-prompt-input="true"]').fill('custom studio scene');
    await page.locator('[data-image-studio-template-save="true"]').click();
    await templateModal.waitFor({ state: 'detached' });

    const customCard = page.locator('[data-image-studio-custom-template]').first();
    await customCard.waitFor();
    assert.match(await customCard.innerText(), /My Studio Preset/);

    await page.locator('[data-image-studio-edit-template]').first().click();
    await templateModal.waitFor();
    await page.locator('[data-image-studio-template-name-input="true"]').fill('My Studio Preset v2');
    await page.locator('[data-image-studio-template-save="true"]').click();
    await templateModal.waitFor({ state: 'detached' });
    assert.match(await customCard.innerText(), /My Studio Preset v2/);
    await page.getByText('Updated custom template “My Studio Preset v2”.').waitFor();

    await page.locator('[data-image-studio-new-template="true"]').click();
    await templateModal.waitFor();
    await page.locator('[data-image-studio-template-name-input="true"]').fill('Blank Ratio Preset');
    await page.locator('[data-image-studio-template-prompt-input="true"]').fill('blank ratio test');
    await page.locator('[data-image-studio-template-include-ratio="true"]').check();
    assert.equal(await page.locator('[data-image-studio-template-aspect-select="true"]').inputValue(), '16:9');
    assert.equal(await page.locator('[data-image-studio-template-size-select="true"]').inputValue(), '1792x1024');
    await page.locator('[data-image-studio-template-save="true"]').click();
    await templateModal.waitFor({ state: 'detached' });
    const blankRatioCard = page.locator('[data-image-studio-custom-template]').filter({ hasText: 'Blank Ratio Preset' });
    await blankRatioCard.waitFor();
    assert.match(await blankRatioCard.innerText(), /16:9 · 1792x1024/);
    page.once('dialog', (dialog) => void dialog.accept());
    await page.locator('[data-image-studio-custom-card]').filter({ hasText: 'Blank Ratio Preset' }).locator('[data-image-studio-delete-template]').click();
    await blankRatioCard.waitFor({ state: 'detached' });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('[data-image-studio-item="img-1"]').waitFor();
    const persistedCard = page.locator('[data-image-studio-custom-template]').first();
    await persistedCard.waitFor();
    assert.match(await persistedCard.innerText(), /My Studio Preset v2/);

    page.once('dialog', (dialog) => void dialog.accept());
    await page.locator('[data-image-studio-delete-template]').first().click();
    await page.locator('[data-image-studio-custom-empty="true"]').waitFor();

    const interior = page.locator('[data-image-studio-template="interior"]');
    await interior.focus();
    await Promise.all([
      listResponse((url) => url.searchParams.get('category') === 'interior'),
      page.keyboard.press('Space'),
    ]);
    assert.equal(await interior.getAttribute('aria-pressed'), 'true');
    assert.match(
      await page.locator('[data-image-studio-prompt="true"]').inputValue(),
      /interior rendering/,
    );

    const product = page.locator('[data-image-studio-template="product"]');
    await Promise.all([
      listResponse((url) => url.searchParams.get('category') === 'product'),
      product.click(),
    ]);
    await Promise.all([
      listResponse((url) => url.searchParams.get('category') === 'interior'),
      interior.click(),
    ]);
    await page.locator('[data-image-studio-item]').nth(3).waitFor();
    assert.equal(await page.locator('[data-image-studio-item]').count(), 4);
    assert.equal(
      (await page.locator('[data-image-studio-category=""] span').innerText()).trim(),
      '5',
    );
    assert.equal(await downloadButton.isDisabled(), true);
    const activeInteriorChip = page.locator(
      'button.image-studio-chip[data-image-studio-category="interior"]',
    );
    const queriesBeforeActiveInterior = listQueries.length;
    await activeInteriorChip.click();
    await page.waitForTimeout(200);
    assert.equal(listQueries.length, queriesBeforeActiveInterior);
    assert.equal(await page.locator('[data-image-studio-item]').count(), 4);

    await Promise.all([
      listResponse(
        (url) =>
          url.searchParams.get('search') === 'reading room' &&
          url.searchParams.get('category') === 'interior',
      ),
      search.fill('reading room'),
    ]);
    await page.waitForFunction(
      () => document.querySelectorAll('[data-image-studio-item]').length === 4,
    );
    await Promise.all([
      listResponse(
        (url) => !url.searchParams.has('search') && url.searchParams.get('category') === 'interior',
      ),
      page.getByRole('button', { name: 'Clear search' }).click(),
    ]);
    await page.waitForFunction(
      () => document.querySelectorAll('[data-image-studio-item]').length === 4,
    );

    failFilterOnce = 'broken-filter';
    await Promise.all([
      listResponse(
        (url) =>
          url.searchParams.get('search') === 'broken-filter' &&
          url.searchParams.get('category') === 'interior',
      ),
      search.fill('broken-filter'),
    ]);
    await page.getByRole('alert').filter({ hasText: 'Filtered gallery unavailable' }).waitFor();
    assert.equal(await page.locator('[data-image-studio-item]').count(), 0);
    await Promise.all([
      listResponse(
        (url) => !url.searchParams.has('search') && url.searchParams.get('category') === 'interior',
      ),
      page.getByRole('button', { name: 'Clear search' }).click(),
    ]);
    await page.waitForFunction(
      () => document.querySelectorAll('[data-image-studio-item]').length === 4,
    );

    const firstCard = page.locator('[data-image-studio-item="img-1"]');
    await firstCard.getByRole('button', { name: 'Reuse params' }).click();
    assert.equal(
      await page.locator('[data-image-studio-prompt="true"]').inputValue(),
      'Quiet reading room with oak shelves',
    );
    assert.equal(await page.getByLabel('Count (n)').inputValue(), '4');

    await firstCard.getByRole('button', { name: 'Preview' }).click();
    const lightbox = page.locator('.media-lightbox');
    await lightbox.waitFor();
    await page.keyboard.press('Escape');
    await lightbox.waitFor({ state: 'detached' });

    const batchChip = page.locator('[data-image-studio-batch-group="batch-interior"]');
    await batchChip.click();
    assert.equal(await batchChip.getAttribute('aria-pressed'), 'true');
    assert.equal(
      await page.locator('[data-image-studio-item][data-image-studio-selected="true"]').count(),
      4,
    );
    assert.equal(await downloadButton.isEnabled(), true);

    await downloadButton.click();
    await page.locator('[data-image-studio-archive-state="error"]').waitFor();
    assert.match(
      await page.locator('[data-image-studio-archive-state="error"]').innerText(),
      /1 of 4 image files/,
    );
    assert.deepEqual(archiveBodies[0], ['img-1', 'img-2', 'img-3', 'img-4']);

    archiveHold = makeGate();
    const heldArchive = archiveHold;
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Retry download' }).click();
    await heldArchive.enteredPromise;
    await page.locator('[data-image-studio-archive-state="preparing"]').waitFor();
    heldArchive.release();
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), 'image-studio-batch-int.zip');
    await page.locator('[data-image-studio-archive-state="success"]').waitFor();
    assert.deepEqual(archiveBodies[1], ['img-1', 'img-2', 'img-3', 'img-4']);

    await Promise.all([
      listResponse(
        (url) =>
          url.searchParams.get('search') === 'no-such-image' &&
          url.searchParams.get('category') === 'interior',
      ),
      search.fill('no-such-image'),
    ]);
    await page.getByText('No matching results', { exact: true }).waitFor();
    await Promise.all([
      listResponse((url) => !url.searchParams.has('search')),
      page.getByRole('button', { name: 'Clear filters' }).click(),
    ]);
    await page.waitForFunction(
      () => document.querySelectorAll('[data-image-studio-item]').length === 5,
    );
    const allCategoriesChip = page.locator(
      'button.image-studio-chip[data-image-studio-category=""]',
    );
    const queriesBeforeActiveAll = listQueries.length;
    await allCategoriesChip.click();
    await page.waitForTimeout(200);
    assert.equal(listQueries.length, queriesBeforeActiveAll);
    assert.equal(await page.locator('[data-image-studio-item]').count(), 5);

    await page.locator('[data-image-studio-open-settings="true"]').click();
    const settingsDialog = page.getByRole('dialog', { name: 'Image API Configuration' });
    await settingsDialog.waitFor();
    assert.equal(
      await settingsDialog
        .locator('.image-studio-drawer-head button')
        .evaluate((node) => document.activeElement === node),
      true,
    );
    await page.keyboard.press('Escape');
    await settingsDialog.waitFor({ state: 'detached' });

    await Promise.all([
      listResponse((url) => url.searchParams.get('category') === 'product'),
      product.click(),
    ]);
    assert.equal(await page.getByLabel('Count (n)').inputValue(), '4');
    generateHold = makeGate();
    const heldGenerate = generateHold;
    await page.locator('[data-image-studio-generate="true"]').click();
    await heldGenerate.enteredPromise;
    await page.getByText('Requesting the model and saving images…').waitFor();
    assert.equal(await page.locator('[data-image-studio-generate="true"]').isDisabled(), true);
    heldGenerate.release();
    await page.getByRole('alert').filter({ hasText: 'Provider temporarily unavailable' }).waitFor();
    const generatedResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/image-studio/generate' &&
        response.status() === 201,
    );
    const productList = listResponse((url) => url.searchParams.get('category') === 'product');
    await page.getByRole('button', { name: 'Retry generation' }).click();
    await generatedResponse;
    await productList;
    assert.equal(generateBodies.length, 2);
    assert.equal(generateBodies[1]!.category, 'product');
    assert.equal(generateBodies[1]!.n, 4);
    await page.waitForFunction(
      () =>
        document.querySelectorAll(
          '[data-image-studio-item][data-image-studio-category="product"]',
        ).length === 5,
    );
    assert.equal(
      await page
        .locator('[data-image-studio-item][data-image-studio-selected="true"]')
        .count(),
      4,
    );
    assert.equal(await downloadButton.isEnabled(), true);

    await page.getByLabel('Count (n)').selectOption('1');
    generateHold = makeGate();
    const raceGenerate = generateHold;
    await page.locator('[data-image-studio-generate="true"]').click();
    await raceGenerate.enteredPromise;
    await Promise.all([
      listResponse((url) => url.searchParams.get('category') === 'interior'),
      interior.click(),
    ]);
    assert.equal(
      await page.locator('[data-image-studio-item][data-image-studio-category="product"]').count(),
      0,
    );
    const raceGeneratedResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/image-studio/generate' &&
        response.status() === 201,
    );
    const postGenerateInteriorList = listResponse(
      (url) => url.searchParams.get('category') === 'interior',
    );
    raceGenerate.release();
    await raceGeneratedResponse;
    await postGenerateInteriorList;
    await page.waitForFunction(
      () => document.querySelectorAll('[data-image-studio-item]').length === 4,
    );
    assert.equal(
      await page.locator('[data-image-studio-item][data-image-studio-category="product"]').count(),
      0,
    );
    assert.equal(listQueries.at(-1)?.category, 'interior');

    await Promise.all([
      listResponse((url) => url.searchParams.get('category') === 'product'),
      product.click(),
    ]);
    await page.waitForFunction(
      () =>
        document.querySelectorAll(
          '[data-image-studio-item][data-image-studio-category="product"]',
        ).length === 6,
    );

    page.once('dialog', (dialog) => void dialog.accept());
    await page
      .locator('[data-image-studio-item][data-image-studio-category="product"]')
      .first()
      .getByRole('button', { name: 'Delete' })
      .click();
    await page.waitForFunction(
      () =>
        document.querySelectorAll(
          '[data-image-studio-item][data-image-studio-category="product"]',
        ).length === 5,
    );
    assert.equal(deletedIds.length, 1);

    await Promise.all([
      listResponse((url) => !url.searchParams.has('category')),
      page.locator('[data-image-studio-category=""]').click(),
    ]);

    const snapshotDir = path.resolve('smoke-artifacts/image-studio');
    await mkdir(snapshotDir, { recursive: true });
    for (const [width, height, name] of [
      [1920, 1080, 'image-studio-1920x1080.png'],
      [1280, 720, 'image-studio-1280x720.png'],
      [390, 844, 'image-studio-390x844.png'],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(120);
      await page.locator('.image-studio').evaluate((root) => {
        const body = root.querySelector<HTMLElement>('.image-studio-body');
        const gallery = root.querySelector<HTMLElement>('.image-studio-gallery');
        if (body) body.scrollTop = 0;
        if (gallery) gallery.scrollTop = 0;
      });
      const metrics = await page.evaluate(() => ({
        viewport: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
      }));
      assert.ok(
        metrics.documentWidth <= metrics.viewport,
        `${width}px viewport overflowed: ${metrics.documentWidth} > ${metrics.viewport}`,
      );
      await page.screenshot({ path: path.join(snapshotDir, name) });
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await Promise.all([
      listResponse((url) => url.searchParams.get('category') === 'interior'),
      interior.click(),
    ]);
    const narrowBatch = page.locator('[data-image-studio-batch-group="batch-interior"]');
    await narrowBatch.scrollIntoViewIfNeeded();
    await narrowBatch.click();
    const narrowDownloadPromise = page.waitForEvent('download');
    await downloadButton.click();
    const narrowDownload = await narrowDownloadPromise;
    assert.equal(narrowDownload.suggestedFilename(), 'image-studio-batch-int.zip');
    await page.locator('[data-image-studio-archive-state="success"]').waitFor();

    await Promise.all([
      listResponse((url) => url.searchParams.get('category') === 'product'),
      product.click(),
    ]);
    await page.getByLabel('Count (n)').selectOption('4');
    generateHold = makeGate();
    const narrowGenerate = generateHold;
    await page.locator('[data-image-studio-generate="true"]').scrollIntoViewIfNeeded();
    await page.locator('[data-image-studio-generate="true"]').click();
    await narrowGenerate.enteredPromise;
    await page.getByText('Requesting the model and saving images…').waitFor();
    narrowGenerate.release();
    await page.waitForFunction(
      () =>
        document.querySelectorAll(
          '[data-image-studio-item][data-image-studio-category="product"]',
        ).length >= 8,
    );

    const narrowMetrics = await page.evaluate(() => ({
      viewport: window.innerWidth,
      documentWidth: document.documentElement.scrollWidth,
    }));
    assert.ok(narrowMetrics.documentWidth <= narrowMetrics.viewport);
    await page.locator('.image-studio-template-grid').scrollIntoViewIfNeeded();
    await page.screenshot({
      path: path.join(snapshotDir, 'image-studio-390x844-gallery.png'),
    });

    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});
