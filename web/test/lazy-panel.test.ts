import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });
const { LazyErrorBoundary, LazyErrorState, LazyStatus } = await import(
  '../src/components/LazyPanel'
);

test('lazy panel renders a status fallback while a chunk loads', () => {
  const markup = renderToStaticMarkup(
    createElement(LazyStatus, {
      label: 'Host settings',
      onClose: () => {},
    }),
  );
  assert.match(markup, /role="status"/);
  assert.match(markup, /Loading Host settings.../);
});

test('lazy panel error state offers Retry and Close', () => {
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

