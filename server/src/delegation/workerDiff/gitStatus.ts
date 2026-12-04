import {
  WORKER_DIFF_FILES_TEXT_MAX,
  WORKER_DIFF_MAX_FILES,
  WORKER_DIFF_MAX_UNTRACKED_FILES,
  redactDiffText,
  type GitStatusSummary,
} from "./types.js";

function decodeGitQuotedPath(value: string): string {
  if (!(value.startsWith('"') && value.endsWith('"')) || value.length < 2) return value;
  const inner = value.slice(1, -1);
  let result = "";
  for (let index = 0; index < inner.length; index += 1) {
    const character = inner[index];
    if (character !== "\\") {
      result += character;
      continue;
    }
    const escaped = inner[index + 1];
    if (escaped === undefined) break;
    index += 1;
    switch (escaped) {
      case "n":
        result += "\n";
        break;
      case "r":
        result += "\r";
        break;
      case "t":
        result += "\t";
        break;
      case "b":
        result += "\b";
        break;
      case "f":
        result += "\f";
        break;
      case "v":
        result += "\v";
        break;
      default:
        result += escaped;
        break;
    }
  }
  return result;
}

function safeRepoRelativePath(value: string): boolean {
  if (!value || value.length > 1_024) return false;
  if (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return false;
  }
  return !value.split(/[\\/]/).some((segment) => segment === ".." || segment === "");
}

export function parseGitStatus(statusText: string): GitStatusSummary {
  const nulTerminated = statusText.includes("\0");
  const records = nulTerminated
    ? statusText.split("\0")
    : statusText.split(/\r?\n/);
  const changedFiles: string[] = [];
  const untrackedFiles: string[] = [];
  let filesTextLength = 0;
  let untrackedOmitted = false;
  let changedFilesFull = false;
  for (const record of records) {
    if (record.length < 4) continue;
    const status = record.slice(0, 2);
    if (!/^[ MADRCU?!]{2}$/.test(status) || record[2] !== " ") continue;
    let raw = record.slice(3);
    if (!nulTerminated) {
      raw = raw.replace(/\r$/, "");
      if (raw.startsWith('"') && raw.endsWith('"')) raw = decodeGitQuotedPath(raw);
    }
    if (status[0] === "R" || status[0] === "C") {
      const separator = raw.lastIndexOf(" -> ");
      if (separator >= 0) raw = raw.slice(separator + 4);
    }
    if (!safeRepoRelativePath(raw)) continue;
    if (status === "??") {
      if (untrackedFiles.length < WORKER_DIFF_MAX_UNTRACKED_FILES) {
        untrackedFiles.push(raw);
      } else {
        untrackedOmitted = true;
      }
    }
    if (!changedFilesFull) {
      const redacted = redactDiffText(raw);
      if (
        redacted &&
        redacted.length <= 1_024 &&
        filesTextLength + redacted.length <= WORKER_DIFF_FILES_TEXT_MAX
      ) {
        changedFiles.push(redacted);
        filesTextLength += redacted.length;
        if (changedFiles.length >= WORKER_DIFF_MAX_FILES) changedFilesFull = true;
      }
    }
  }
  return {
    changedFiles: [...new Set(changedFiles)],
    untrackedFiles: [...new Set(untrackedFiles)],
    untrackedOmitted,
    truncated: untrackedOmitted,
  };
}
