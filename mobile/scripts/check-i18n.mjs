#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src', 'features', 'composer');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(fullPath, out);
    else if (entry.isFile() && entry.name.endsWith('.tsx')) out.push(fullPath);
  }
  return out;
}

function hasHumanText(value) {
  return /[A-Za-z]{2,}/.test(value);
}

function isTechnicalLine(line) {
  return (
    /^\s*(import|export|type|interface|const|let|function|class|return|if|for|while)\b/.test(line) &&
    !/accessibilityLabel=|placeholder=|label=|title=/.test(line)
  );
}

const findings = [];
for (const file of walk(SRC)) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((line, index) => {
    if (isTechnicalLine(line)) return;
    const attributes = [
      ...line.matchAll(/(?:accessibilityLabel|placeholder|label|title)=["']([^"']+)["']/g),
    ];
    for (const match of attributes) {
      if (hasHumanText(match[1])) {
        findings.push({
          file: path.relative(ROOT, file).replace(/\\/g, '/'),
          line: index + 1,
          text: match[0],
        });
      }
    }
    const jsxText = [...line.matchAll(/(?<!=)>\s*([^<>{}]+?)\s*</g)];
    for (const match of jsxText) {
      const text = match[1].trim();
      if (text && hasHumanText(text)) {
        findings.push({
          file: path.relative(ROOT, file).replace(/\\/g, '/'),
          line: index + 1,
          text,
        });
      }
    }
  });
}

const unique = [...new Set(findings.map((entry) => `${entry.file}:${entry.line} ${entry.text}`))];
console.log(`[mobile-i18n-audit] ${unique.length} unmigrated user-facing string(s)`);
for (const entry of unique) console.log(`  ${entry}`);
if (unique.length > 0) process.exit(1);
