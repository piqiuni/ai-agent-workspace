import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.resolve(process.argv[2] ?? path.join(root, 'android', 'build', 'rustJniLibs'));
const coreDir = path.join(root, 'core');
const manifest = path.join(coreDir, 'Cargo.toml');

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
    throw new Error(`command failed: ${command}`);
  }
}

function available(command, args) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8' });
  return result.status === 0;
}

if (!available('cargo', ['--version'])) {
  throw new Error('Sovrel native core requires cargo to build the Android library');
}
if (!available('cargo', ['ndk', '--version'])) {
  throw new Error(
    'Sovrel native core requires cargo-ndk and an installed Android NDK; see docs/mobile/native-runtime-contract.md',
  );
}
if (!process.env.ANDROID_NDK_HOME && !process.env.ANDROID_NDK_ROOT) {
  throw new Error('ANDROID_NDK_HOME or ANDROID_NDK_ROOT must point to the Android NDK');
}

mkdirSync(output, { recursive: true });
run('cargo', [
  'ndk',
  '-t',
  'arm64-v8a',
  '-t',
  'armeabi-v7a',
  '-t',
  'x86_64',
  '-o',
  output,
  'build',
  '--manifest-path',
  manifest,
  '--release',
], coreDir);

const expected = ['arm64-v8a', 'armeabi-v7a', 'x86_64'].map((abi) =>
  path.join(output, abi, 'libsovrel_mobile_security_core.so'));
for (const library of expected) {
  if (!existsSync(library)) throw new Error(`missing Rust Android output: ${library}`);
}
