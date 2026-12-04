#!/usr/bin/env node
// Scans web/src for hard-coded user-facing text that never reached the i18n
// catalogs. Technical vocabulary (CLI names, paths, protocols, codes) is allowed.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..");
const SRC = path.join(ROOT, "web", "src");
const strict = process.argv.includes("--strict");

const TECHNICAL = [
  /\bCodex\b/gi,
  /\bAGY\b/gi,
  /\bClaude(?: Code)?\b/gi,
  /\bCLI\b/gi,
  /\bSSH\b/gi,
  /\bWS\b/gi,
  /\bURL\b/gi,
  /\bCODEX_HOME\b/gi,
  /\bCODEX_HUB_[A-Z_]+\b/g,
  /\bagyBin\b/gi,
  /\bapp-server\b/gi,
  /\bHTTP\b/gi,
  /\bCSRF\b/gi,
  /\bCSP\b/gi,
  /\bHMR\b/gi,
  /\bProvider\b/gi,
  /\bProviders\b/gi,
  /\bHost\b/gi,
  /\bHosts\b/gi,
  /\bWorkspace\b/gi,
  /\bWorkspaces\b/gi,
  /\bAgent\b/gi,
  /\bAgents\b/gi,
  /\bGateway\b/gi,
  /\bTUI\b/gi,
  /\bAPI\b/gi,
  /\bJSON\b/gi,
  /\bID\b/gi,
  /\bUUID\b/gi,
  /\bMarkdown\b/gi,
  /\bPTY\b/gi,
  /\bSSE\b/gi,
  /\bGPU\b/gi,
  /\bCPU\b/gi,
  /\bHttpOnly\b/gi,
  /\bSameSite\b/gi,
  /\bSecure\b/gi,
  /\bAntigravity\b/gi,
  /\bVite\b/gi,
  /\bms\b/gi,
  /\bKB\b|\bMB\b|\bGB\b|\bTB\b/g,
  /\bv\d+(?:\.\d+)*\b/g,
  /\b\d+(?:\.\d+)?%/g,
];

function hasHumanText(value) {
  let text = value;
  for (const pattern of TECHNICAL) text = text.replace(pattern, " ");
  const words = text.match(/[A-Za-z]{2,}/g) ?? [];
  return words.length > 0;
}

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "i18n") continue;
      walk(full, out);
    } else if (/\.(tsx?|mts)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function looksLikeCode(line) {
  if (/Promise|new Set|lazy|\[aria-label=|\[title=|querySelector|\.locator\(|getByRole\(/.test(line)) {
    return true;
  }
  return (
    /^\s*(import|export|type|interface|const|let|function|class|return|if|for|while)\b/.test(line) &&
    !/aria-label|title=|placeholder=|label=/.test(line)
  );
}

const TECHNICAL_PLACEHOLDERS = new Set([
  "optional",
  "Desktop, tencent, dev...",
  "tencent or ubuntu@1.2.3.4",
  "C:\\Projects\\repo or /home/user/repo",
  "## Decision&#10;- source: docs/progress.md&#10;- date: 2026-12-02&#10;- applies-to: topic",
]);

// Filesystem paths rendered in the UI are not copy. Keep each literal exact so
// an edited path still fails the audit until someone reviews it.
const PATH_LITERALS = new Set([
  "CODEX_HUB_DATA/memory/users/&lt;user&gt;/MEMORY.md",
]);

const findings = [];
for (const file of walk(SRC)) {
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  lines.forEach((line, index) => {
    if (looksLikeCode(line)) return;
    const attributes = [
      ...line.matchAll(/(?:aria-label|title|placeholder|label)=["']([^"']+)["']/g),
    ];
    for (const match of attributes) {
      if (TECHNICAL_PLACEHOLDERS.has(match[1])) continue;
      if (hasHumanText(match[1])) {
        findings.push({
          file: path.relative(ROOT, file).replace(/\\/g, "/"),
          line: index + 1,
          text: match[0],
        });
      }
    }
    if (!file.endsWith(".tsx")) return;
    const jsxText = [...line.matchAll(/(?<!=)>\s*([^<>{}]+?)\s*</g)];
    for (const match of jsxText) {
      const text = match[1].trim();
      if (text && !PATH_LITERALS.has(text) && hasHumanText(text)) {
        findings.push({
          file: path.relative(ROOT, file).replace(/\\/g, "/"),
          line: index + 1,
          text,
        });
      }
    }
  });
}

const unique = [...new Set(findings.map((entry) => `${entry.file}:${entry.line} ${entry.text}`))];
console.log(`[i18n-audit] ${unique.length} unmigrated user-facing string(s)`);
for (const entry of unique.slice(0, 200)) console.log(`  ${entry}`);
if (unique.length > 200) console.log(`  ... ${unique.length - 200} more`);

if (strict && unique.length > 0) process.exit(1);
