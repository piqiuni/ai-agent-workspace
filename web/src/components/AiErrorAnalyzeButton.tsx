import { Sparkles } from 'lucide-react';
import { dispatchAiErrorAnalyze, type AiErrorAnalyzeDetail } from '../lib/aiErrorAnalyze';
import { useT } from '../i18n/store';
import '../i18n/uxOverhaulCatalogs';

export interface AiErrorAnalyzeButtonProps extends AiErrorAnalyzeDetail {
  className?: string;
}

export function AiErrorAnalyzeButton({
  errorMessage,
  errorCode,
  source,
  hostId,
  sessionId,
  cwd,
  details,
  className = '',
}: AiErrorAnalyzeButtonProps) {
  const { t } = useT();
  if (!errorMessage?.trim()) return null;

  return (
    <button
      type="button"
      className={`ai-error-analyze-btn${className ? ` ${className}` : ''}`}
      data-testid="ai-error-analyze-btn"
      title={t('aiError.analyzeTitle')}
      aria-label={t('aiError.analyze')}
      onClick={(event) => {
        event.stopPropagation();
        dispatchAiErrorAnalyze({
          errorMessage,
          errorCode,
          source,
          hostId,
          sessionId,
          cwd,
          details,
        });
      }}
    >
      <Sparkles size={11} aria-hidden="true" />
      <span>{t('aiError.analyze')}</span>
    </button>
  );
}
