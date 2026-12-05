import {
  Activity,
  CheckCircle2,
  Cpu,
  Globe,
  HelpCircle,
  Keyboard,
  Monitor,
  Moon,
  Palette,
  Puzzle,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Sun,
  Terminal,
} from 'lucide-react';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import type { FontPreset, ThemeMode } from '../../lib/prefs';
import type { OnboardingCliItem } from './onboardingState';

export function WelcomeStep() {
  const { t } = useT();
  const pillars: ReadonlyArray<{
    id: string;
    icon: typeof Cpu;
    titleKey: MessageKey;
    descKey: MessageKey;
  }> = [
    {
      id: 'multi-cli',
      icon: Cpu,
      titleKey: 'onboarding.step1.pillar1.title',
      descKey: 'onboarding.step1.pillar1.desc',
    },
    {
      id: 'remote-pwa',
      icon: Globe,
      titleKey: 'onboarding.step1.pillar2.title',
      descKey: 'onboarding.step1.pillar2.desc',
    },
    {
      id: 'usage-quota',
      icon: Activity,
      titleKey: 'onboarding.step1.pillar3.title',
      descKey: 'onboarding.step1.pillar3.desc',
    },
    {
      id: 'plugin-v2',
      icon: Puzzle,
      titleKey: 'onboarding.step1.pillar4.title',
      descKey: 'onboarding.step1.pillar4.desc',
    },
  ];

  return (
    <div className="onboarding-step" data-onboarding-step="1">
      <div className="onboarding-hero">
        <div className="onboarding-hero__mark" aria-hidden="true">
          <svg viewBox="0 0 40 40" width="38" height="38" fill="none">
            <rect
              x="2"
              y="2"
              width="36"
              height="36"
              rx="9"
              stroke="currentColor"
              strokeWidth="2"
              opacity="0.45"
            />
            <path
              d="M10 15H24M17 15L23 25M16 25H30"
              stroke="currentColor"
              strokeWidth="3.2"
              strokeLinecap="round"
            />
            <circle cx="29" cy="15" r="2.6" fill="currentColor" />
            <circle cx="11" cy="25" r="2.6" fill="currentColor" />
          </svg>
        </div>
        <div className="onboarding-hero__copy">
          <span className="onboarding-badge">
            <Sparkles size={12} aria-hidden="true" />
            <span>{t('onboarding.step1.badge')}</span>
          </span>
          <h2 className="onboarding-title">{t('onboarding.step1.title')}</h2>
          <p className="onboarding-subtitle">{t('onboarding.step1.subtitle')}</p>
        </div>
      </div>

      <div className="onboarding-pillars">
        {pillars.map((pillar) => {
          const Icon = pillar.icon;
          return (
            <article className="onboarding-pillar-card" key={pillar.id}>
              <div className="onboarding-pillar-card__icon" aria-hidden="true">
                <Icon size={16} />
              </div>
              <h3 className="onboarding-pillar-card__title">{t(pillar.titleKey)}</h3>
              <p className="onboarding-pillar-card__desc">{t(pillar.descKey)}</p>
            </article>
          );
        })}
      </div>
    </div>
  );
}

const CLI_INSTALL_HINT_KEYS: Record<OnboardingCliItem['provider'], MessageKey> = {
  codex: 'onboarding.step2.installHint.codex',
  'claude-code': 'onboarding.step2.installHint.claude',
  agy: 'onboarding.step2.installHint.agy',
};

const CLI_STATUS_KEYS: Record<OnboardingCliItem['availability'], MessageKey> = {
  available: 'onboarding.step2.status.available',
  missing: 'onboarding.step2.status.missing',
  unsupported: 'onboarding.step2.status.unsupported',
  unknown: 'onboarding.step2.status.unknown',
};

export interface CliCheckStepProps {
  items: readonly OnboardingCliItem[];
  hostName: string | null;
  probing: boolean;
  probeError: string;
  onReprobe: () => void;
}

export function CliCheckStep({
  items,
  hostName,
  probing,
  probeError,
  onReprobe,
}: CliCheckStepProps) {
  const { t } = useT();

  return (
    <div className="onboarding-step" data-onboarding-step="2">
      <div className="onboarding-step__header">
        <div>
          <h2 className="onboarding-title">{t('onboarding.step2.title')}</h2>
          <p className="onboarding-subtitle">{t('onboarding.step2.subtitle')}</p>
        </div>
        <button
          type="button"
          className="button button--small"
          disabled={probing}
          data-testid="onboarding-reprobe"
          onClick={onReprobe}
        >
          {probing ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
          <span>
            {probing ? t('onboarding.action.probing') : t('onboarding.action.reprobe')}
          </span>
        </button>
      </div>

      <div className="onboarding-host-banner">
        <Terminal size={13} aria-hidden="true" />
        <span>
          {hostName
            ? t('onboarding.step2.hostLabel', { host: hostName })
            : t('onboarding.step2.noHost')}
        </span>
      </div>

      {probeError ? <div className="field-error">{probeError}</div> : null}

      <div className="onboarding-cli-list" data-testid="onboarding-cli-list">
        {items.map((item) => {
          const isReady = item.availability === 'available';
          const isMissing = item.availability === 'missing';
          const statusClass = isReady
            ? 'onboarding-status-pill--ok'
            : isMissing
              ? 'onboarding-status-pill--warn'
              : 'onboarding-status-pill--muted';
          return (
            <article
              className="onboarding-cli-card"
              key={item.provider}
              data-cli-provider={item.provider}
            >
              <div className="onboarding-cli-card__head">
                <div className="onboarding-cli-card__name">
                  {isReady ? (
                    <CheckCircle2 size={15} className="onboarding-cli-icon--ok" aria-hidden="true" />
                  ) : isMissing ? (
                    <ShieldAlert size={15} className="onboarding-cli-icon--warn" aria-hidden="true" />
                  ) : (
                    <HelpCircle size={15} className="onboarding-cli-icon--muted" aria-hidden="true" />
                  )}
                  <span>{item.label}</span>
                  {item.version ? (
                    <code className="canvas-code">
                      {t('onboarding.step2.versionLabel', { version: item.version })}
                    </code>
                  ) : null}
                </div>
                <span className={`onboarding-status-pill ${statusClass}`}>
                  {t(CLI_STATUS_KEYS[item.availability])}
                </span>
              </div>
              {!isReady ? (
                <p className="onboarding-cli-card__hint">
                  {t(CLI_INSTALL_HINT_KEYS[item.provider])}
                </p>
              ) : null}
              {item.error && !isReady ? (
                <p className="onboarding-cli-card__detail">{item.error}</p>
              ) : null}
            </article>
          );
        })}
      </div>
    </div>
  );
}

export interface AppearanceStepProps {
  themeMode: ThemeMode;
  fontPreset: FontPreset;
  onSelectTheme: (mode: ThemeMode) => void;
  onSelectFont: (preset: FontPreset) => void;
}

export function AppearanceStep({
  themeMode,
  fontPreset,
  onSelectTheme,
  onSelectFont,
}: AppearanceStepProps) {
  const { t } = useT();
  const themes: ReadonlyArray<{ value: ThemeMode; labelKey: MessageKey; icon: typeof Moon }> = [
    { value: 'dark', labelKey: 'onboarding.step3.themeDark', icon: Moon },
    { value: 'light', labelKey: 'onboarding.step3.themeLight', icon: Sun },
    { value: 'system', labelKey: 'onboarding.step3.themeSystem', icon: Monitor },
  ];
  const fonts: ReadonlyArray<{ value: FontPreset; labelKey: MessageKey }> = [
    { value: 'small', labelKey: 'onboarding.step3.fontCompact' },
    { value: 'medium', labelKey: 'onboarding.step3.fontStandard' },
    { value: 'large', labelKey: 'onboarding.step3.fontLarge' },
    { value: 'xlarge', labelKey: 'onboarding.step3.fontXLarge' },
  ];

  return (
    <div className="onboarding-step" data-onboarding-step="3">
      <div>
        <h2 className="onboarding-title">{t('onboarding.step3.title')}</h2>
        <p className="onboarding-subtitle">{t('onboarding.step3.subtitle')}</p>
      </div>

      <div className="onboarding-pref-group">
        <div className="onboarding-pref-group__label">
          <Palette size={13} aria-hidden="true" />
          <span>{t('onboarding.step3.themeLabel')}</span>
        </div>
        <div className="onboarding-choice-grid onboarding-choice-grid--three">
          {themes.map((option) => {
            const Icon = option.icon;
            const active = themeMode === option.value;
            return (
              <button
                type="button"
                key={option.value}
                className={`onboarding-choice${active ? ' is-selected' : ''}`}
                aria-pressed={active}
                data-onboarding-theme={option.value}
                onClick={() => onSelectTheme(option.value)}
              >
                <Icon size={15} aria-hidden="true" />
                <span>{t(option.labelKey)}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="onboarding-pref-group">
        <div className="onboarding-pref-group__label">
          <span>{t('onboarding.step3.fontLabel')}</span>
        </div>
        <div className="onboarding-choice-grid onboarding-choice-grid--four">
          {fonts.map((option) => {
            const active = fontPreset === option.value;
            return (
              <button
                type="button"
                key={option.value}
                className={`onboarding-choice${active ? ' is-selected' : ''}`}
                aria-pressed={active}
                data-onboarding-font={option.value}
                onClick={() => onSelectFont(option.value)}
              >
                <span>{t(option.labelKey)}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="onboarding-preview-card" data-testid="onboarding-appearance-preview">
        <span className="onboarding-badge">{t('onboarding.step3.previewBadge')}</span>
        <strong className="onboarding-preview-card__title">
          {t('onboarding.step3.previewTitle')}
        </strong>
        <p className="onboarding-preview-card__body">{t('onboarding.step3.previewBody')}</p>
      </div>
    </div>
  );
}

export function ShortcutsStep() {
  const { t } = useT();
  const shortcuts: ReadonlyArray<{
    id: string;
    keysKey: MessageKey;
    titleKey: MessageKey;
    descKey: MessageKey;
  }> = [
    {
      id: 'domains',
      keysKey: 'onboarding.step4.shortcut1.keys',
      titleKey: 'onboarding.step4.shortcut1.title',
      descKey: 'onboarding.step4.shortcut1.desc',
    },
    {
      id: 'split',
      keysKey: 'onboarding.step4.shortcut2.keys',
      titleKey: 'onboarding.step4.shortcut2.title',
      descKey: 'onboarding.step4.shortcut2.desc',
    },
    {
      id: 'quick-compose',
      keysKey: 'onboarding.step4.shortcut3.keys',
      titleKey: 'onboarding.step4.shortcut3.title',
      descKey: 'onboarding.step4.shortcut3.desc',
    },
  ];

  return (
    <div className="onboarding-step" data-onboarding-step="4">
      <div>
        <h2 className="onboarding-title">{t('onboarding.step4.title')}</h2>
        <p className="onboarding-subtitle">{t('onboarding.step4.subtitle')}</p>
      </div>

      <div className="onboarding-shortcuts">
        {shortcuts.map((shortcut) => (
          <article className="onboarding-shortcut-card" key={shortcut.id}>
            <div className="onboarding-shortcut-card__keys">
              <Keyboard size={13} aria-hidden="true" />
              <kbd className="onboarding-kbd">{t(shortcut.keysKey)}</kbd>
            </div>
            <div className="onboarding-shortcut-card__copy">
              <h3 className="onboarding-shortcut-card__title">{t(shortcut.titleKey)}</h3>
              <p className="onboarding-shortcut-card__desc">{t(shortcut.descKey)}</p>
            </div>
          </article>
        ))}
      </div>

      <p className="onboarding-reopen-hint">{t('onboarding.step4.reopenHint')}</p>
    </div>
  );
}
