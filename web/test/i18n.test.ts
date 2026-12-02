import assert from 'node:assert/strict';
import test from 'node:test';

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

Object.assign(globalThis, { localStorage: new MemoryStorage() });

const { zhCN } = await import('../src/i18n/locales/zh-CN');
const { enUS } = await import('../src/i18n/locales/en-US');
const {
  getLocale,
  setLocale,
  translate,
} = await import('../src/i18n/store');

test('zh-CN and en-US catalogs have exactly the same keys', () => {
  const zhKeys = Object.keys(zhCN).sort();
  const enKeys = Object.keys(enUS).sort();
  assert.deepEqual(enKeys, zhKeys);
  assert.ok(zhKeys.length > 400, `expected a broad catalog, found ${zhKeys.length}`);
});

test('every catalog value is non-empty and has no missing marker', () => {
  for (const [locale, catalog] of [
    ['zh-CN', zhCN],
    ['en-US', enUS],
  ] as const) {
    for (const [key, value] of Object.entries(catalog)) {
      assert.equal(typeof value, 'string', `${locale} ${key}`);
      assert.ok(value.trim().length > 0, `${locale} ${key} is empty`);
      assert.doesNotMatch(value, /⟦|undefined/, `${locale} ${key}`);
    }
  }
});

test('the default locale is zh-CN', () => {
  assert.equal(getLocale(), 'zh-CN');
  assert.equal(translate('zh-CN', 'common.action.save'), '保存');
});

test('switching locale persists codex.prefs.locale', () => {
  setLocale('en-US');
  assert.equal(getLocale(), 'en-US');
  assert.equal(
    (globalThis as { localStorage: MemoryStorage }).localStorage.getItem(
      'codex.prefs.locale',
    ),
    'en-US',
  );
  assert.equal(translate('en-US', 'common.action.save'), 'Save');
  setLocale('zh-CN');
  assert.equal(
    (globalThis as { localStorage: MemoryStorage }).localStorage.getItem(
      'codex.prefs.locale',
    ),
    'zh-CN',
  );
});

test('sentence placeholders are replaced whole', () => {
  assert.equal(
    translate('zh-CN', 'workspace.onboarding.stats', {
      hosts: 2,
      sessions: 7,
    }),
    '已配置 2 个 Host · 已索引 7 个会话',
  );
  assert.equal(
    translate('en-US', 'workspace.onboarding.stats', {
      hosts: 2,
      sessions: 7,
    }),
    '2 hosts configured · 7 sessions indexed',
  );
});

test('an unknown key is visible as a marker instead of silent English', () => {
  const value = translate('zh-CN', 'does.not.exist' as never);
  assert.match(value, /⟦does\.not\.exist⟧/);
});
