export const SOVREL_AI_ANALYZE_ERROR_EVENT = 'sovrel:ai-analyze-error';

export interface AiErrorAnalyzeDetail {
  errorMessage: string;
  errorCode?: string | null;
  source?: string | null;
  hostId?: string | null;
  sessionId?: string | null;
  cwd?: string | null;
  details?: string | null;
}

export function buildAiErrorAnalyzePrompt(detail: AiErrorAnalyzeDetail, locale = 'zh-CN'): string {
  const isZh = locale.toLowerCase().startsWith('zh');
  const lines = [
    isZh
      ? '请分析以下报错并在当前工作区定位修复（侧边读写修复模式）：'
      : 'Please diagnose the following error and fix it in the current workspace (read-write fix mode):',
    '',
  ];
  if (detail.source) lines.push(`- ${isZh ? '来源' : 'Source'}: ${detail.source}`);
  if (detail.errorCode) lines.push(`- ${isZh ? '错误码' : 'Code'}: ${detail.errorCode}`);
  if (detail.hostId) lines.push(`- Host: ${detail.hostId}`);
  if (detail.sessionId) lines.push(`- Session: ${detail.sessionId}`);
  if (detail.cwd) lines.push(`- CWD: ${detail.cwd}`);
  lines.push('', '```', detail.errorMessage.trim().slice(0, 4000), '```');
  if (detail.details?.trim()) {
    lines.push(
      '',
      isZh ? '附加上下文：' : 'Additional context:',
      '```',
      detail.details.trim().slice(0, 4000),
      '```',
    );
  }
  return lines.join('\n');
}

export function dispatchAiErrorAnalyze(detail: AiErrorAnalyzeDetail): void {
  if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') return;
  const trimmed = detail.errorMessage.trim();
  if (!trimmed) return;
  window.dispatchEvent(
    new CustomEvent<AiErrorAnalyzeDetail>(SOVREL_AI_ANALYZE_ERROR_EVENT, {
      detail: { ...detail, errorMessage: trimmed },
    }),
  );
}
