import assert from 'node:assert/strict';
import test from 'node:test';
import {
  pickLastRemovableChip,
  truncatePathTail,
} from '../src/components/composer/ComposerMentionChipBar';

test('truncatePathTail keeps the tail of long paths', () => {
  assert.equal(truncatePathTail('src/main.c'), 'src/main.c');
  assert.equal(truncatePathTail('firmware/Core/Drivers/HAL/Src/main.c', 14), '…/Src/main.c');
  assert.equal(truncatePathTail('a\\b\\c\\d\\e\\f\\very_long_file_name_here.c', 16).startsWith('…'), true);
});

test('pickLastRemovableChip prefers the last citation then last workspace mention', () => {
  assert.equal(pickLastRemovableChip({}), null);
  const ws = [{ path: 'a', kind: 'file' as const, name: 'a' }, { path: 'b', kind: 'dir' as const, name: 'b' }];
  assert.deepEqual(pickLastRemovableChip({ workspaceMentions: ws }), { type: 'workspace', path: 'b', kind: 'dir' });
});
