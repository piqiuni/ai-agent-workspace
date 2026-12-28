import * as React from 'react';
import { AlertTriangle, CheckCircle2, FlaskConical } from 'lucide-react';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import './registerCatalogs';
import type {
  ImageStudioDiscoveredModel,
  ImageStudioProtocolRecommendation,
  ImageStudioProtocolTestErrorCode,
  ImageStudioProtocolTestResponse,
  ImageStudioProviderId,
} from '../../lib/api';

const IMAGEN_MODEL_RE = /\bimagen(?:[-._]|$)|^imagen/i;
const GEMINI_IMAGE_MODEL_RE = /gemini.*(?:image|flash-exp-image-generation|flash-image)/i;
const OPENAI_IMAGE_MODEL_RE =
  /(?:gpt-image|dall-e|flux|sdxl|stable-diffusion|ideogram|recraft|kolors|cogview|seedream|wanx|qwen-image|midjourney|aurora|kontext|playground-v|kandinsky)/i;

/**
 * Pure client-side protocol recommendation mirroring server logic so switching
 * discovered models recalculates instantaneously with zero extra network calls.
 */
export function recommendImageStudioProtocolClient(
  models: readonly ImageStudioDiscoveredModel[],
  selectedModel?: string,
): ImageStudioProtocolRecommendation {
  const cleanSelected = (selectedModel ?? '').trim().replace(/^models\//i, '');
  if (cleanSelected) {
    const matched = models.find((m) => m.id.toLowerCase() === cleanSelected.toLowerCase());
    const methods = matched?.supportedGenerationMethods ?? [];
    if (IMAGEN_MODEL_RE.test(cleanSelected)) {
      return {
        protocol: 'gemini-imagen',
        confidence: methods.includes('predict') ? 'high' : 'medium',
        reason: methods.includes('predict')
          ? 'Selected Imagen model declares Gemini :predict support'
          : 'Selected model name matches Gemini Imagen',
      };
    }
    if (GEMINI_IMAGE_MODEL_RE.test(cleanSelected) || (methods.includes('generateContent') && /gemini/i.test(cleanSelected))) {
      return {
        protocol: 'gemini-generate',
        confidence: methods.includes('generateContent') ? 'high' : 'medium',
        reason: methods.includes('generateContent')
          ? 'Selected Gemini model declares generateContent support'
          : 'Selected model name matches Gemini image generation',
      };
    }
    if (OPENAI_IMAGE_MODEL_RE.test(cleanSelected)) {
      return {
        protocol: 'openai-compatible',
        confidence: 'high',
        reason: 'Selected model matches OpenAI-compatible image generation',
      };
    }
  }

  const hasGeminiMethods = models.some((m) => (m.supportedGenerationMethods?.length ?? 0) > 0);
  const openAiImg = models.find((m) => OPENAI_IMAGE_MODEL_RE.test(m.id));
  const geminiImgPredict = models.find(
    (m) => IMAGEN_MODEL_RE.test(m.id) && m.supportedGenerationMethods?.includes('predict'),
  );
  const geminiImgGen = models.find(
    (m) => GEMINI_IMAGE_MODEL_RE.test(m.id) && m.supportedGenerationMethods?.includes('generateContent'),
  );
  if (geminiImgGen) {
    return { protocol: 'gemini-generate', confidence: 'high', reason: 'Discovered Gemini image model supporting generateContent' };
  }
  if (geminiImgPredict) {
    return { protocol: 'gemini-imagen', confidence: 'high', reason: 'Discovered Imagen model supporting :predict' };
  }
  if (openAiImg) {
    return { protocol: 'openai-compatible', confidence: hasGeminiMethods ? 'medium' : 'high', reason: 'Discovered OpenAI-compatible image model' };
  }
  if (models.some((m) => GEMINI_IMAGE_MODEL_RE.test(m.id))) {
    return { protocol: 'gemini-generate', confidence: 'medium', reason: 'Discovered model name matching Gemini image generation' };
  }
  if (models.some((m) => IMAGEN_MODEL_RE.test(m.id))) {
    return { protocol: 'gemini-imagen', confidence: 'medium', reason: 'Discovered model name matching Gemini Imagen' };
  }
  if (models.some((m) => m.supportedGenerationMethods?.includes('generateContent'))) {
    return { protocol: 'gemini-generate', confidence: 'low', reason: 'Gemini /models metadata detected; no dedicated image model matched' };
  }
  return { protocol: 'openai-compatible', confidence: 'low', reason: 'Defaulting to OpenAI-compatible protocol' };
}

export function adaptImageStudioBaseUrl(
  baseUrl: string,
  protocol: ImageStudioProviderId,
): string {
  const root = baseUrl.trim().replace(/\/+$/, '').replace(/\/(?:v1beta|v1)$/i, '').replace(/\/+$/, '');
  if (!root) return '';
  return protocol === 'openai-compatible' ? `${root}/v1` : `${root}/v1beta`;
}

function protocolShortLabel(
  t: ReturnType<typeof useT>['t'],
  protocol: ImageStudioProviderId,
): string {
  if (protocol === 'gemini-imagen') return t('imageStudio.provider.geminiImagenShort');
  if (protocol === 'gemini-generate') return t('imageStudio.provider.geminiGenerateShort');
  return t('imageStudio.provider.openaiCompatibleShort');
}

function testErrorTitle(
  t: ReturnType<typeof useT>['t'],
  code: ImageStudioProtocolTestErrorCode,
): string {
  switch (code) {
    case 'ok': return t('imageStudio.settings.testCode.ok');
    case 'empty_image_response': return t('imageStudio.settings.testCode.empty_image_response');
    case 'auth_failed': return t('imageStudio.settings.testCode.auth_failed');
    case 'quota_exceeded': return t('imageStudio.settings.testCode.quota_exceeded');
    case 'rate_limited': return t('imageStudio.settings.testCode.rate_limited');
    case 'model_not_found': return t('imageStudio.settings.testCode.model_not_found');
    case 'protocol_mismatch': return t('imageStudio.settings.testCode.protocol_mismatch');
    case 'invalid_parameters': return t('imageStudio.settings.testCode.invalid_parameters');
    case 'timeout': return t('imageStudio.settings.testCode.timeout');
    case 'network_unreachable': return t('imageStudio.settings.testCode.network_unreachable');
    case 'unsafe_base_url': return t('imageStudio.settings.testCode.unsafe_base_url');
    case 'loopback_required': return t('imageStudio.settings.testCode.loopback_required');
    case 'scope_not_permitted': return t('imageStudio.settings.testCode.scope_not_permitted');
    case 'provider_account_not_found': return t('imageStudio.settings.testCode.provider_account_not_found');
    case 'missing_api_key': return t('imageStudio.settings.testCode.missing_api_key');
    default: return t('imageStudio.settings.testCode.upstream_error');
  }
}

export interface ImageStudioProtocolTestBoxProps {
  protocol: ImageStudioProviderId;
  testing: boolean;
  result: ImageStudioProtocolTestResponse | null;
  onRunTest: () => void;
  onSwitchProtocol: (next: ImageStudioProviderId) => void;
}

export function ImageStudioProtocolTestBox({
  protocol,
  testing,
  result,
  onRunTest,
  onSwitchProtocol,
}: ImageStudioProtocolTestBoxProps) {
  const { t } = useT();

  return (
    <div className="image-studio-test-box" data-image-studio-test-box="true">
      <p className="image-studio-test-notice" role="note" data-image-studio-test-notice="true">
        {t('imageStudio.settings.testNotice')}
      </p>

      <div>
        <button
          type="button"
          className="button button--ghost button--small"
          disabled={testing}
          data-image-studio-test-protocol="true"
          onClick={onRunTest}
        >
          {testing ? <Spinner size={12} /> : <FlaskConical size={12} aria-hidden="true" />}
          <span>{testing ? t('imageStudio.settings.testing') : t('imageStudio.settings.testBtn')}</span>
        </button>
      </div>

      {result ? (
        <div
          className={
            result.ok
              ? 'image-studio-test-result image-studio-test-result--ok'
              : 'image-studio-test-result image-studio-test-result--error'
          }
          role={result.ok ? 'status' : 'alert'}
          data-image-studio-test-result={result.errorCode}
        >
          <div className="image-studio-test-result__head">
            <span className="image-studio-test-result__title">
              {result.ok ? (
                <CheckCircle2 size={13} aria-hidden="true" />
              ) : (
                <AlertTriangle size={13} aria-hidden="true" />
              )}
              <span>{testErrorTitle(t, result.errorCode)}</span>
            </span>
            <span className="image-studio-test-result__meta">
              <span>{protocolShortLabel(t, result.protocol)}</span>
              {result.httpStatus !== null ? (
                <span>{t('imageStudio.settings.testHttpStatus', { status: result.httpStatus })}</span>
              ) : null}
              <span>{t('imageStudio.settings.testLatency', { ms: result.latencyMs })}</span>
            </span>
          </div>

          <span>{result.message}</span>

          {result.suggestedProtocol && result.suggestedProtocol !== protocol ? (
            <div>
              <button
                type="button"
                className="button button--accent button--small"
                data-image-studio-switch-suggested="true"
                onClick={() => onSwitchProtocol(result.suggestedProtocol!)}
              >
                {t('imageStudio.settings.testSwitchSuggested', {
                  protocol: protocolShortLabel(t, result.suggestedProtocol),
                })}
              </button>
            </div>
          ) : null}

          {result.detail ? (
            <pre className="image-studio-test-result__detail">{result.detail}</pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
