import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, X } from 'lucide-react';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import { api } from '../../lib/api';
import {
  loadFontPreset,
  loadThemeMode,
  setFontPreset,
  setThemeMode,
  type FontPreset,
  type ThemeMode,
} from '../../lib/prefs';
import {
  AppearanceStep,
  CliCheckStep,
  ShortcutsStep,
  WelcomeStep,
} from './OnboardingSteps';
import {
  buildDefaultCliItems,
  markOnboardingCompleted,
  ONBOARDING_CLI_ORDER,
  ONBOARDING_REOPEN_EVENT,
  ONBOARDING_TOTAL_STEPS,
  openSpotlightTour,
  resolveLocalHost,
  shouldAutoOpenOnboarding,
  type OnboardingCliItem,
  type OnboardingStep,
} from './onboardingState';

export interface OnboardingWizardProps {
  /** Override auto-open decision for deterministic SSR/unit tests. */
  initialOpen?: boolean;
  /** Override starting step for deterministic SSR/unit tests. */
  initialStep?: OnboardingStep;
  /** Seed CLI probe items without issuing network calls. */
  initialProbes?: OnboardingCliItem[];
  /** Seed detected host name for deterministic tests. */
  initialHostName?: string | null;
  /** Disable automatic Step 2 API probing in unit/SSR tests. */
  autoProbe?: boolean;
  /** Optional callback fired whenever the wizard closes (skip or finish). */
  onClose?: () => void;
}

const STEP_TABS: ReadonlyArray<{ step: OnboardingStep; labelKey: MessageKey }> = [
  { step: 1, labelKey: 'onboarding.step1.tab' },
  { step: 2, labelKey: 'onboarding.step2.tab' },
  { step: 3, labelKey: 'onboarding.step3.tab' },
  { step: 4, labelKey: 'onboarding.step4.tab' },
];

export function OnboardingWizard({
  initialOpen,
  initialStep = 1,
  initialProbes,
  initialHostName = null,
  autoProbe = true,
  onClose,
}: OnboardingWizardProps) {
  const { t } = useT();
  const [open, setOpen] = useState<boolean>(() =>
    initialOpen !== undefined ? initialOpen : shouldAutoOpenOnboarding(),
  );
  const [step, setStep] = useState<OnboardingStep>(initialStep);
  const [themeMode, setThemeModeState] = useState<ThemeMode>(() => loadThemeMode());
  const [fontPreset, setFontPresetState] = useState<FontPreset>(() => loadFontPreset());

  const [hostName, setHostName] = useState<string | null>(initialHostName);
  const [cliItems, setCliItems] = useState<OnboardingCliItem[]>(
    () => initialProbes ?? buildDefaultCliItems(),
  );
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState('');
  const probedOnceRef = useRef(Boolean(initialProbes));

  const completeAndClose = useCallback(() => {
    markOnboardingCompleted();
    setOpen(false);
    onClose?.();
  }, [onClose]);

  const finishAndStartTour = useCallback(() => {
    markOnboardingCompleted();
    setOpen(false);
    onClose?.();
    if (typeof window !== 'undefined') {
      window.setTimeout(() => openSpotlightTour(), 0);
    }
  }, [onClose]);

  const runCliProbe = useCallback(
    async (force: boolean) => {
      setProbing(true);
      setProbeError('');
      try {
        const { hosts } = await api.hosts();
        let targetHost = resolveLocalHost(hosts);
        if (!targetHost && force) {
          const ensured = await api.ensureLocalHost();
          targetHost = ensured.host;
        }
        if (!targetHost) {
          setHostName(null);
          setCliItems(buildDefaultCliItems());
          return;
        }
        setHostName(targetHost.name);

        const nextItems = buildDefaultCliItems();
        try {
          const caps = await api.providerCapabilities(targetHost.id);
          for (const cap of caps.providers) {
            const match = nextItems.find((entry) => entry.provider === cap.provider);
            if (!match) continue;
            match.availability = cap.probe?.availability ?? cap.availability;
            match.version = cap.probe?.version ?? cap.version ?? null;
            match.error = cap.probe?.error ?? null;
          }
        } catch {
          /* fall through to direct probe */
        }

        const results = await Promise.allSettled(
          ONBOARDING_CLI_ORDER.map((entry) =>
            api.probeProvider(targetHost.id, entry.provider, { force }),
          ),
        );
        results.forEach((outcome, index) => {
          if (outcome.status !== 'fulfilled') return;
          const probe = outcome.value;
          const target = nextItems[index];
          if (!target) return;
          target.availability = probe.availability;
          target.version = probe.version ?? target.version;
          target.error = probe.error;
        });

        setCliItems([...nextItems]);
      } catch (cause) {
        const detail = cause instanceof Error && cause.message ? cause.message : String(cause);
        setProbeError(t('onboarding.step2.probeError', { detail }));
      } finally {
        setProbing(false);
      }
    },
    [t],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onReopen = () => {
      setStep(1);
      setOpen(true);
    };
    window.addEventListener(ONBOARDING_REOPEN_EVENT, onReopen);
    return () => window.removeEventListener(ONBOARDING_REOPEN_EVENT, onReopen);
  }, []);

  useEffect(() => {
    if (!open || step !== 2 || !autoProbe || probedOnceRef.current) return;
    probedOnceRef.current = true;
    void runCliProbe(false);
  }, [open, step, autoProbe, runCliProbe]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        completeAndClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, completeAndClose]);

  if (!open) return null;

  const handleSelectTheme = (mode: ThemeMode) => {
    setThemeMode(mode);
    setThemeModeState(mode);
  };

  const handleSelectFont = (preset: FontPreset) => {
    setFontPreset(preset);
    setFontPresetState(preset);
  };

  const goPrev = () => {
    if (step > 1) setStep((step - 1) as OnboardingStep);
  };

  const goNext = () => {
    if (step < ONBOARDING_TOTAL_STEPS) {
      setStep((step + 1) as OnboardingStep);
    } else {
      completeAndClose();
    }
  };

  return (
    <div
      className="onboarding-scrim"
      role="dialog"
      aria-modal="true"
      aria-label={t('onboarding.dialogLabel')}
      data-testid="onboarding-wizard"
    >
      <div className="onboarding-modal">
        <header className="onboarding-modal__head">
          <div className="onboarding-stepper" role="tablist" aria-label={t('onboarding.dialogLabel')}>
            {STEP_TABS.map((item) => {
              const active = item.step === step;
              const completed = item.step < step;
              return (
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  key={item.step}
                  className={`onboarding-stepper__item${
                    active ? ' is-active' : completed ? ' is-complete' : ''
                  }`}
                  data-onboarding-tab={item.step}
                  onClick={() => setStep(item.step)}
                >
                  <span className="onboarding-stepper__num">{item.step}</span>
                  <span className="onboarding-stepper__label">{t(item.labelKey)}</span>
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className="onboarding-close"
            aria-label={t('onboarding.action.skip')}
            data-testid="onboarding-close"
            onClick={completeAndClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </header>

        <div className="onboarding-modal__body">
          {step === 1 ? <WelcomeStep /> : null}
          {step === 2 ? (
            <CliCheckStep
              items={cliItems}
              hostName={hostName}
              probing={probing}
              probeError={probeError}
              onReprobe={() => void runCliProbe(true)}
            />
          ) : null}
          {step === 3 ? (
            <AppearanceStep
              themeMode={themeMode}
              fontPreset={fontPreset}
              onSelectTheme={handleSelectTheme}
              onSelectFont={handleSelectFont}
            />
          ) : null}
          {step === 4 ? <ShortcutsStep /> : null}
        </div>

        <footer className="onboarding-modal__foot">
          <div className="onboarding-modal__foot-left">
            <span className="onboarding-step-counter">
              {t('onboarding.stepCounter', { current: step, total: ONBOARDING_TOTAL_STEPS })}
            </span>
            <button
              type="button"
              className="button button--small button--ghost"
              data-testid="onboarding-skip"
              onClick={completeAndClose}
            >
              {t('onboarding.action.skip')}
            </button>
          </div>
          <div className="onboarding-modal__foot-right">
            {step > 1 ? (
              <button
                type="button"
                className="button button--small button--ghost"
                data-testid="onboarding-back"
                onClick={goPrev}
              >
                <ArrowLeft size={13} aria-hidden="true" />
                <span>{t('onboarding.action.back')}</span>
              </button>
            ) : null}
            {step === ONBOARDING_TOTAL_STEPS ? (
              <button
                type="button"
                className="button button--small"
                data-testid="onboarding-start-tour"
                onClick={finishAndStartTour}
              >
                <span>{t('onboarding.action.startTour')}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="button button--small button--accent"
              data-testid={step === ONBOARDING_TOTAL_STEPS ? 'onboarding-finish' : 'onboarding-next'}
              onClick={goNext}
            >
              <span>
                {step === ONBOARDING_TOTAL_STEPS
                  ? t('onboarding.action.finish')
                  : t('onboarding.action.next')}
              </span>
              {step === ONBOARDING_TOTAL_STEPS ? (
                <Check size={13} aria-hidden="true" />
              ) : (
                <ArrowRight size={13} aria-hidden="true" />
              )}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
