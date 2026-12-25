import type { AcpConfigOption } from './api';

const THINKING_OPTION_ID_RE = /^(?:thought_level|thinking_level|thinking|reasoning_effort|reasoning)$/i;

export function isAcpModelConfigOption(option: Pick<AcpConfigOption, 'id' | 'category'>): boolean {
  return option.category === 'model' || option.id.toLowerCase() === 'model';
}

export function isAcpThinkingConfigOption(option: Pick<AcpConfigOption, 'id' | 'category'>): boolean {
  return (
    option.category === 'thought_level' ||
    option.category === 'thinking_level' ||
    THINKING_OPTION_ID_RE.test(option.id)
  );
}

/**
 * Reconciles ACP config options after a model change so stale thinking-level
 * metadata from the previous model is immediately reset or dropped.
 */
export function reconcileAcpConfigAfterModelSwitch(
  previous: readonly AcpConfigOption[],
  next: readonly AcpConfigOption[],
  changedConfigId: string,
  nextValue: string | boolean,
): { configOptions: AcpConfigOption[]; thinkingReset: boolean } {
  const changedPrev = previous.find((option) => option.id === changedConfigId);
  const switchedModel = Boolean(
    changedPrev &&
      isAcpModelConfigOption(changedPrev) &&
      changedPrev.currentValue !== nextValue,
  );
  if (!switchedModel) {
    return { configOptions: [...next], thinkingReset: false };
  }

  let thinkingReset = false;
  const sanitized: AcpConfigOption[] = [];
  for (const option of next) {
    if (!isAcpThinkingConfigOption(option)) {
      sanitized.push(option);
      continue;
    }
    const choices = option.options ?? [];
    if (option.type !== 'select' || choices.length === 0) {
      thinkingReset = true;
      continue;
    }
    const current = typeof option.currentValue === 'string' ? option.currentValue : '';
    const isValid = choices.some((choice) => choice.value === current);
    if (!isValid) {
      thinkingReset = true;
      sanitized.push({ ...option, currentValue: '' });
    } else {
      sanitized.push(option);
    }
  }
  return { configOptions: sanitized, thinkingReset };
}

export function hasValidAcpThinkingOption(options: readonly AcpConfigOption[]): boolean {
  const opt = options.find(isAcpThinkingConfigOption);
  if (!opt || opt.type !== 'select' || !opt.options?.length) return false;
  return opt.options.some((entry) => entry.value === opt.currentValue);
}
