import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { setLocale } from '../src/i18n/store';
import { InputReusePopover, InputReuseTrigger } from '../src/components/composer/InputReusePopover';

test('personal input trigger and popover expose local history controls without sending', () => {
  setLocale('en-US');
  const trigger = renderToStaticMarkup(
    createElement(InputReuseTrigger, {
      open: false,
      onToggle: () => {},
    }),
  );
  assert.match(trigger, /data-testid="composer-input-reuse-trigger"/);
  assert.match(trigger, /Open recent and saved inputs/);

  const html = renderToStaticMarkup(
    createElement(InputReusePopover, {
      userId: 'user-a',
      currentText: '',
      open: true,
      onClose: () => {},
      onInsertDraft: () => {},
    }),
  );
  assert.match(html, /data-testid="composer-input-reuse-popover"/);
  assert.match(html, /Personal inputs/);
  assert.match(html, /type="search"/);
  assert.match(html, /Recent/);
  assert.match(html, /Saved/);
  assert.match(html, /Remember successful sends/);
  assert.match(html, /Recent history is off/);
  assert.match(html, /Plain text stays on this device/);
  assert.match(html, /Selection fills the editable draft only/);
  assert.match(html, /Save current draft/);
  assert.doesNotMatch(html, /data-input-reuse-id=/);

  const anonymous = renderToStaticMarkup(
    createElement(InputReusePopover, {
      userId: null,
      currentText: 'draft',
      open: true,
      onClose: () => {},
      onInsertDraft: () => {},
    }),
  );
  assert.match(anonymous, /Sign in to use personal inputs/);
  assert.match(anonymous, /Save current draft/);
});

