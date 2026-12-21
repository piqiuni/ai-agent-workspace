import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'darwin') {
  throw new Error('Sovrel native core can only be built for iOS on macOS with Xcode');
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = path.join(root, 'core', 'Cargo.toml');
const output = path.join(root, 'ios', 'build');
const platform = process.argv[2] ?? process.env.PLATFORM_NAME;
const archs = String(process.argv[3] ?? process.env.ARCHS ?? '')
  .split(/\s+/u)
  .filter(Boolean);

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
    throw new Error(`command failed: ${command}`);
  }
}

mkdirSync(output, { recursive: true });
if (!platform) {
  throw new Error('PLATFORM_NAME must be iphoneos or iphonesimulator');
}

const targets = platform === 'iphoneos'
  ? ['aarch64-apple-ios']
  : archs.includes('x86_64')
    ? archs.includes('arm64')
      ? ['aarch64-apple-ios-sim', 'x86_64-apple-ios']
      : ['x86_64-apple-ios']
    : ['aarch64-apple-ios-sim'];
for (const target of targets) {
  run('cargo', ['build', '--manifest-path', manifest, '--release', '--target', target]);
}
const archives = targets.map((target) =>
  path.join(root, 'core', 'target', target, 'release', 'libsovrel_mobile_security_core.a'));
const finalLibrary = path.join(output, 'libsovrel_mobile_security_core.a');
if (archives.length === 1) {
  copyFileSync(archives[0], finalLibrary);
} else {
  run('lipo', ['-create', ...archives, '-output', finalLibrary]);
}
if (!existsSync(finalLibrary)) {
  throw new Error('missing iOS Rust archive');
}
