import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const stylesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/styles');
const cssImportPattern = /@import\s+(?:url\(\s*)?["']([^"']+)["']\s*\)?\s*;/g;

function readCss(filePath: string, stack: string[]): string {
  if (stack.includes(filePath)) {
    throw new Error(`Circular CSS import: ${[...stack, filePath].join(' -> ')}`);
  }
  const css = fs.readFileSync(filePath, 'utf8');
  return css.replace(
    cssImportPattern,
    (_match, specifier) => readCss(path.resolve(path.dirname(filePath), specifier), [...stack, filePath]),
  );
}

export function loadCss(...names: string[]): string {
  return names.map((name) => readCss(path.join(stylesDir, name), [])).join('\n');
}
