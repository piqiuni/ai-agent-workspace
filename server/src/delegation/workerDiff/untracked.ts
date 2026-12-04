import {
  WORKER_DIFF_MAX_UNTRACKED_FILES,
  type BuiltUntrackedPatch,
  type UntrackedRead,
  type UntrackedStat,
} from "./types.js";

export async function buildUntrackedPatch(
  paths: string[],
  omitted: boolean,
  maximum: number,
  read: (relativePath: string, limit: number) => Promise<UntrackedRead | null>,
): Promise<BuiltUntrackedPatch> {
  let text = "";
  let truncated = omitted;
  const stats: UntrackedStat[] = [];
  for (const relativePath of paths.slice(0, WORKER_DIFF_MAX_UNTRACKED_FILES)) {
    const remaining = maximum - Buffer.byteLength(text, "utf8");
    const baseHeader =
      `diff --git a/${relativePath} b/${relativePath}\nnew file mode 100644\n`;
    const baseHeaderBytes = Buffer.byteLength(baseHeader, "utf8");
    if (remaining <= baseHeaderBytes) {
      truncated = true;
      break;
    }
    const readLimit = Math.max(0, remaining - baseHeaderBytes - 96);
    const file = await read(relativePath, readLimit);
    if (!file) {
      truncated = true;
      continue;
    }
    if (file.binary) {
      const block = `${baseHeader}Binary files /dev/null and b/${relativePath} differ\n`;
      if (Buffer.byteLength(block, "utf8") > remaining) {
        truncated = true;
        break;
      }
      text += block;
      stats.push({
        path: relativePath,
        binary: true,
        lines: 0,
        size: file.size,
      });
      continue;
    }

    if (file.size === 0) {
      text += baseHeader;
      stats.push({
        path: relativePath,
        binary: false,
        lines: 0,
        size: 0,
      });
      continue;
    }

    const headerTail = `--- /dev/null\n+++ b/${relativePath}\n`;
    const headerBytes = baseHeaderBytes + Buffer.byteLength(headerTail, "utf8");
    if (remaining <= headerBytes + 32) {
      truncated = true;
      continue;
    }
    const content = file.data
      .subarray(0, readLimit)
      .toString("utf8")
      .replace(/\r\n/g, "\n");
    const lines = content.endsWith("\n")
      ? content.slice(0, -1).split("\n")
      : content.split("\n");
    const bodyBudget = remaining - headerBytes - 96;
    let body = "";
    let emitted = 0;
    for (const line of lines) {
      const addition = `+${line}\n`;
      if (
        Buffer.byteLength(body, "utf8") + Buffer.byteLength(addition, "utf8") >
        bodyBudget
      ) {
        truncated = true;
        break;
      }
      body += addition;
      emitted += 1;
    }
    if (emitted === 0) {
      text += baseHeader;
      stats.push({
        path: relativePath,
        binary: false,
        lines: 0,
        size: file.size,
      });
      truncated = true;
      continue;
    }
    const contentTruncated =
      file.truncated ||
      file.size > readLimit ||
      emitted < lines.length;
    if (contentTruncated) truncated = true;
    const hunk = `@@ -0,0 +1,${emitted} @@\n`;
    let block = `${baseHeader}${headerTail}${hunk}${body}`;
    if (!contentTruncated && !content.endsWith("\n")) {
      const marker = "\\ No newline at end of file\n";
      if (Buffer.byteLength(block, "utf8") + Buffer.byteLength(marker, "utf8") <= remaining) {
        block += marker;
      } else {
        truncated = true;
      }
    }
    if (Buffer.byteLength(block, "utf8") > remaining) {
      truncated = true;
      break;
    }
    text += block;
    stats.push({
      path: relativePath,
      binary: false,
      lines: emitted,
      size: file.size,
    });
  }
  return {
    text,
    bytes: Buffer.byteLength(text, "utf8"),
    truncated,
    stats,
  };
}

export function renderUntrackedStat(stats: UntrackedStat[], maximum: number): string {
  const lines: string[] = [];
  let bytes = 0;
  let files = 0;
  let insertions = 0;
  for (const stat of stats) {
    const line = stat.binary
      ? ` ${stat.path} | Bin 0 -> ${stat.size} bytes`
      : ` ${stat.path} | ${stat.lines} +`;
    const addition = Buffer.byteLength(`${line}\n`, "utf8");
    if (bytes + addition > maximum - 80) break;
    lines.push(line);
    bytes += addition;
    files += 1;
    insertions += stat.lines;
  }
  if (files === 0) return "";
  const insertionText =
    insertions > 0
      ? `, ${insertions} insertion${insertions === 1 ? "" : "s"}(+)`
      : "";
  const summary = ` ${files} file${files === 1 ? "" : "s"} changed${insertionText}`;
  return `${lines.join("\n")}\n${summary}`;
}
