import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, FolderSearch, RefreshCw, X } from 'lucide-react';
import { useT } from '../../i18n/store';
import '../../i18n/dialogCatalogs';
import type { MessageKey } from '../../i18n/types';
import { api } from '../../lib/api';
import type { DiscoveredWorkspace, DiscoveredWorkspaceSource } from '../../lib/api/projects';
import {
  loadFontPreset,
  loadThemeMode,
  setFontPreset,
  setThemeMode,
  type FontPreset,
  type ThemeMode,
} from '../../lib/prefs';
import { Spinner } from '../../components/ui';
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
  openSpotlightTour,
  resolveLocalHost,
  shouldAutoOpenOnboarding,
  type OnboardingCliItem,
  type OnboardingStep,
} from './onboardingState';

export type WizardStep = OnboardingStep | 5;
const WIZARD_TOTAL_STEPS = 5;

export interface OnboardingWizardProps {
  /** Override auto-open decision for deterministic SSR/unit tests. */
  initialOpen?: boolean;
  /** Override starting step for deterministic SSR/unit tests. */
  initialStep?: WizardStep;
  /** Seed CLI probe items without issuing network calls. */
  initialProbes?: OnboardingCliItem[];
  /** Seed detected host name for deterministic tests. */
  initialHostName?: string | null;
  /** Seed discovered CLI workspaces without issuing network calls. */
  initialDiscovered?: DiscoveredWorkspace[];
  /** Disable automatic API probing in unit/SSR tests. */
  autoProbe?: boolean;
  /** Optional callback fired whenever the wizard closes (skip or finish). */
  onClose?: () => void;
}

const STEP_TABS: ReadonlyArray<{ step: WizardStep; labelKey: MessageKey }> = [
  { step: 1, labelKey: 'onboarding.step1.tab' },
  { step: 2, labelKey: 'onboarding.step2.tab' },
  { step: 3, labelKey: 'onboarding.import.tab' },
  { step: 4, labelKey: 'onboarding.step3.tab' },
  { step: 5, labelKey: 'onboarding.step4.tab' },
];

export function OnboardingWizard({
  initialOpen,
  initialStep = 1,
  initialProbes,
  initialHostName = null,
  initialDiscovered,
  autoProbe = true,
  onClose,
}: OnboardingWizardProps) {
  const { t } = useT();
  const [open, setOpen] = useState<boolean>(() =>
    initialOpen !== undefined ? initialOpen : shouldAutoOpenOnboarding(),
  );
  const [step, setStep] = useState<WizardStep>(initialStep);
  const [themeMode, setThemeModeState] = useState<ThemeMode>(() => loadThemeMode());
  const [fontPreset, setFontPresetState] = useState<FontPreset>(() => loadFontPreset());

  const [hostId, setHostId] = useState<string | null>(null);
  const [hostName, setHostName] = useState<string | null>(initialHostName);
  const [cliItems, setCliItems] = useState<OnboardingCliItem[]>(
    () => initialProbes ?? buildDefaultCliItems(),
  );
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState('');
  const probedOnceRef = useRef(Boolean(initialProbes));

  const [discovered, setDiscovered] = useState<DiscoveredWorkspace[]>(initialDiscovered ?? []);
  const [selectedCwds, setSelectedCwds] = useState<Set<string>>(
    () => new Set((initialDiscovered ?? []).filter((w) => !w.alreadyRegistered).map((w) => w.cwd)),
  );
  const [sourceFilter, setSourceFilter] = useState<'all' | DiscoveredWorkspaceSource>('all');
  const [scanningWs, setScanningWs] = useState(false);
  const [importingWs, setImportingWs] = useState(false);
  const [wsNotice, setWsNotice] = useState('');
  const [wsError, setWsError] = useState('');
  const scannedOnceRef = useRef(Boolean(initialDiscovered));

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
          setHostId(null);
          setHostName(null);
          setCliItems(buildDefaultCliItems());
          return;
        }
        setHostId(targetHost.id);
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

  const scanWorkspaces = useCallback(async () => {
    setScanningWs(true);
    setWsError('');
    setWsNotice('');
    try {
      let targetHostId = hostId;
      if (!targetHostId) {
        const { hosts } = await api.hosts();
        const targetHost = resolveLocalHost(hosts);
        if (targetHost) {
          targetHostId = targetHost.id;
          setHostId(targetHost.id);
          setHostName(targetHost.name);
        }
      }
      if (!targetHostId) {
        setDiscovered([]);
        return;
      }
      const res = await api.discoveredWorkspaces(targetHostId);
      setDiscovered(res.workspaces);
      setSelectedCwds(
        new Set(res.workspaces.filter((w) => !w.alreadyRegistered).map((w) => w.cwd)),
      );
    } catch (cause) {
      const detail = cause instanceof Error && cause.message ? cause.message : String(cause);
      setWsError(t('onboarding.import.error', { detail }));
    } finally {
      setScanningWs(false);
    }
  }, [hostId, t]);

  const handleImportSelected = async () => {
    if (!hostId || selectedCwds.size === 0) return;
    setImportingWs(true);
    setWsError('');
    setWsNotice('');
    try {
      const targets = [...selectedCwds].map((cwd) => ({ hostId, cwd }));
      const res = await api.importProjects({ targetProjectId: null, workspaces: targets });
      setWsNotice(t('onboarding.import.importedNotice', { count: res.workspaces.length }));
      setDiscovered((prev) =>
        prev.map((w) => (selectedCwds.has(w.cwd) ? { ...w, alreadyRegistered: true } : w)),
      );
      setSelectedCwds(new Set());
    } catch (cause) {
      const detail = cause instanceof Error && cause.message ? cause.message : String(cause);
      setWsError(t('onboarding.import.error', { detail }));
    } finally {
      setImportingWs(false);
    }
  };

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
    if (!open || step !== 3 || !autoProbe || scannedOnceRef.current) return;
    scannedOnceRef.current = true;
    void scanWorkspaces();
  }, [open, step, autoProbe, scanWorkspaces]);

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

  const visibleDiscovered = useMemo(
    () =>
      sourceFilter === 'all'
        ? discovered
        : discovered.filter((item) => item.sources.includes(sourceFilter)),
    [discovered, sourceFilter],
  );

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
    if (step > 1) setStep((step - 1) as WizardStep);
  };

  const goNext = () => {
    if (step < WIZARD_TOTAL_STEPS) setStep((step + 1) as WizardStep);
    else completeAndClose();
  };

  const isLastStep = step === WIZARD_TOTAL_STEPS;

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
            <div className="onboarding-step" data-onboarding-step="3" data-testid="onboarding-import-step">
              <div className="onboarding-step__header">
                <div>
                  <h2 className="onboarding-title">{t('onboarding.import.title')}</h2>
                  <p className="onboarding-subtitle">{t('onboarding.import.subtitle')}</p>
                </div>
                <button
                  type="button"
                  className="button button--small"
                  disabled={scanningWs}
                  data-testid="onboarding-scan-ws"
                  onClick={() => void scanWorkspaces()}
                >
                  {scanningWs ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
                  <span>{t('onboarding.import.scanBtn')}</span>
                </button>
              </div>

              <div className="segmented" role="group">
                {(['all', 'codex', 'claude', 'agy', 'paseo'] as const).map((src) => (
                  <button
                    key={src}
                    type="button"
                    className={`segment${sourceFilter === src ? ' segment--active' : ''}`}
                    onClick={() => setSourceFilter(src)}
                  >
                    {src === 'all' ? t('onboarding.import.filterAll') : src.toUpperCase()}
                  </button>
                ))}
              </div>

              {wsError ? <div className="field-error">{wsError}</div> : null}
              {wsNotice ? <div className="account-ok-banner">{wsNotice}</div> : null}

              {scanningWs ? (
                <div className="settings-loading">
                  <Spinner size={13} />
                  <span>{t('onboarding.import.scanning')}</span>
                </div>
              ) : visibleDiscovered.length === 0 ? (
                <p className="accounts-empty">{t('onboarding.import.empty')}</p>
              ) : (
                <div className="project-import-list">
                  {visibleDiscovered.map((ws) => (
                    <label
                      key={ws.cwd}
                      className={`project-import-row${ws.alreadyRegistered ? ' project-import-row--locked' : ''}`}
                    >
                      <input
                        type="checkbox"
                        checked={selectedCwds.has(ws.cwd)}
                        disabled={ws.alreadyRegistered || importingWs}
                        onChange={() => {
                          setSelectedCwds((prev) => {
                            const next = new Set(prev);
                            if (next.has(ws.cwd)) next.delete(ws.cwd);
                            else next.add(ws.cwd);
                            return next;
                          });
                        }}
                      />
                      <span className="project-import-row__copy">
                        <span className="project-import-name">{ws.name}</span>
                        <span className="project-import-path">{ws.cwd}</span>
                      </span>
                      <span className="project-import-row__meta">
                        {ws.sources.map((src) => (
                          <span className="chip" key={src}>
                            {src.toUpperCase()}
                          </span>
                        ))}
                      </span>
                    </label>
                  ))}
                </div>
              )}

              <div className="accounts-sync-checks">
                <button
                  type="button"
                  className="button button--small button--ghost"
                  data-testid="onboarding-import-skip-step"
                  onClick={() => setStep(4)}
                >
                  {t('onboarding.import.skipStep')}
                </button>
                <button
                  type="button"
                  className="button button--small button--primary"
                  disabled={importingWs || selectedCwds.size === 0 || !hostId}
                  data-testid="onboarding-import-confirm"
                  onClick={() => void handleImportSelected()}
                >
                  {importingWs ? <Spinner size={12} /> : <FolderSearch size={12} aria-hidden="true" />}
                  <span>
                    {importingWs
                      ? t('onboarding.import.importing')
                      : t('onboarding.import.importBtn', { count: selectedCwds.size })}
                  </span>
                </button>
              </div>
            </div>
          ) : null}
          {step === 4 ? (
            <AppearanceStep
              themeMode={themeMode}
              fontPreset={fontPreset}
              onSelectTheme={handleSelectTheme}
              onSelectFont={handleSelectFont}
            />
          ) : null}
          {step === 5 ? <ShortcutsStep /> : null}
        </div>

        <footer className="onboarding-modal__foot">
          <div className="onboarding-modal__foot-left">
            <span className="onboarding-step-counter">
              {t('onboarding.stepCounter', { current: step, total: WIZARD_TOTAL_STEPS })}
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
            {isLastStep ? (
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
              data-testid={isLastStep ? 'onboarding-finish' : 'onboarding-next'}
              onClick={goNext}
            >
              <span>
                {isLastStep ? t('onboarding.action.finish') : t('onboarding.action.next')}
              </span>
              {isLastStep ? (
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
