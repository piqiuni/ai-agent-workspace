import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });
const { LazyErrorBoundary, LazyErrorState, LazyStatus } = await import(
  '../src/components/LazyPanel'
);

test('lazy panel renders localized status fallback while a chunk loads', () => {
  setLocale('zh-CN');
  const zhMarkup = renderToStaticMarkup(
    createElement(LazyStatus, {
      label: '主机设置',
      onClose: () => {},
    }),
  );
  assert.match(zhMarkup, /role="status"/);
  assert.match(zhMarkup, /正在加载 主机设置\.\.\./);

  setLocale('en-US');
  const markup = renderToStaticMarkup(
    createElement(LazyStatus, {
      label: 'Host settings',
      onClose: () => {},
    }),
  );
  assert.match(markup, /role="status"/);
  assert.match(markup, /Loading Host settings.../);
});

test('lazy panel error state offers localized Retry and Close', () => {
  setLocale('zh-CN');
  const zhMarkup = renderToStaticMarkup(
    createElement(LazyErrorState, {
      label: '服务预览',
      error: '加载失败',
      onClose: () => {},
      onRetry: () => {},
    }),
  );
  assert.match(zhMarkup, /无法加载 服务预览。/);
  assert.match(zhMarkup, /重试/);
  assert.match(zhMarkup, /关闭/);

  setLocale('en-US');
  const markup = renderToStaticMarkup(
    createElement(LazyErrorState, {
      label: 'Host settings',
      error: 'dialog chunk failed',
      onClose: () => {},
      onRetry: () => {},
    }),
  );
  assert.match(markup, /role="status"/);
  assert.match(markup, /Host settings could not be loaded/);
  assert.match(markup, /dialog chunk failed/);
  assert.match(markup, /Retry/);
  assert.match(markup, /Close/);
});

test('lazy panel boundary maps a thrown chunk error to the error state', () => {
  assert.deepEqual(
    LazyErrorBoundary.getDerivedStateFromError(new Error('dialog chunk failed')),
    { error: 'dialog chunk failed' },
  );
});

