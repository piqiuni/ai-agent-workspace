import { useEffect, useState } from 'react';
import { Sparkles } from 'lucide-react';
import {
  api,
  type AutoNamePreviewResponse,
  type ConversationNamingRule,
  type ConversationNamingSettings,
  type LogicalProject,
  type NamingPresetId,
  type NamingPresetMeta,
  type SafeDirectModelExecutor,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import '../../i18n/namingCatalogs';
import '../../i18n/uxOverhaulCatalogs';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/93-recent-search-naming.css');
}

const TOKEN_CHIPS = [
  '{type}',
  '{project}',
  '{workspace}',
  '{host}',
  '{provider}',
  '{date}',
  '{topic}',
  '{seq}',
] as const;

const FALLBACK_RULE: ConversationNamingRule = {
  enabled: true,
  preset: 'concise-intent',
  template: '{topic}',
  customPrompt: '',
  referenceActiveSessions: true,
  preserveManualTitle: true,
  maxLength: 42,
};

export interface ConversationNamingCardProps {
  scope: 'app' | 'project';
  projects?: readonly LogicalProject[];
}

export function ConversationNamingCard({ scope, projects = [] }: ConversationNamingCardProps) {
  const { t, locale } = useT();
  const isZh = locale.toLowerCase().startsWith('zh');
  const [settings, setSettings] = useState<ConversationNamingSettings | null>(null);
  const [presets, setPresets] = useState<NamingPresetMeta[]>([]);
  const [executors, setExecutors] = useState<SafeDirectModelExecutor[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(projects[0]?.id ?? '');
  const [samplePrompt, setSamplePrompt] = useState(
    isZh ? '请帮我修复 session stream 缓存失效和卡顿问题 #674' : 'Please fix session stream cache invalidation lag #674',
  );
  const [preview, setPreview] = useState<AutoNamePreviewResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (scope === 'project' && !selectedProjectId && projects[0]?.id) {
      setSelectedProjectId(projects[0].id);
    }
  }, [projects, scope, selectedProjectId]);

  useEffect(() => {
    let active = true;
    void api
      .getNamingSettings()
      .then((res) => {
        if (!active) return;
        setSettings(res.settings);
        setPresets(res.presets);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : t('settings.naming.loadFailed'));
      });
    void api
      .sideChatExecutors()
      .then((res) => {
        if (active) setExecutors(res.endpoints);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [t]);

  if (!settings) {
    return error ? <div className="field-error">{error}</div> : null;
  }

  const hasProjectOverride =
    scope === 'project' && selectedProjectId !== '' && Boolean(settings.projects[selectedProjectId]);
  const activeRule: ConversationNamingRule =
    scope === 'app'
      ? settings.app
      : hasProjectOverride
        ? settings.projects[selectedProjectId]!
        : settings.app;

  const updateActiveRule = (patch: Partial<ConversationNamingRule>) => {
    setNotice('');
    setSettings((current) => {
      if (!current) return current;
      if (scope === 'app') {
        return { ...current, app: { ...current.app, ...patch } };
      }
      if (!selectedProjectId) return current;
      const base = current.projects[selectedProjectId] ?? { ...current.app };
      return {
        ...current,
        projects: { ...current.projects, [selectedProjectId]: { ...base, ...patch } },
      };
    });
  };

  const toggleProjectOverride = (enabled: boolean) => {
    if (scope !== 'project' || !selectedProjectId) return;
    setNotice('');
    setSettings((current) => {
      if (!current) return current;
      const nextProjects = { ...current.projects };
      if (enabled) {
        nextProjects[selectedProjectId] = { ...current.app };
      } else {
        delete nextProjects[selectedProjectId];
      }
      return { ...current, projects: nextProjects };
    });
  };

  const handleSave = async () => {
    if (busy || !settings) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const saved = await api.saveNamingSettings(settings);
      setSettings(saved.settings);
      setNotice(t('settings.naming.saved'));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('settings.naming.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handlePreview = async () => {
    if (!samplePrompt.trim()) return;
    setError('');
    try {
      const result = await api.previewAutoName({
        prompt: samplePrompt.trim(),
        projectId: scope === 'project' ? selectedProjectId || null : null,
        rule: activeRule ?? FALLBACK_RULE,
      });
      setPreview(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('settings.naming.previewFailed'));
    }
  };

  const selectPreset = (presetId: NamingPresetId) => {
    const meta = presets.find((entry) => entry.id === presetId);
    updateActiveRule({
      preset: presetId,
      template: presetId === 'custom' ? activeRule.template || meta?.template || '{topic}' : (meta?.template ?? '{topic}'),
    });
  };

  const controlsDisabled = scope === 'project' && (!selectedProjectId || !hasProjectOverride);

  return (
    <section
      className="settings-section naming-section"
      data-settings-section={scope === 'app' ? 'conversation-naming-app' : 'conversation-naming-project'}
      data-testid={scope === 'app' ? 'naming-settings-app' : 'naming-settings-project'}
    >
      <div className="settings-section-head">
        <Sparkles size={14} aria-hidden="true" />
        <h3 className="settings-section-title">
          {scope === 'app' ? t('settings.naming.appHeading') : t('settings.naming.projectHeading')}
        </h3>
      </div>

      <div className="appearance-card naming-card">
        <p className="naming-desc">
          {scope === 'app' ? t('settings.naming.appDesc') : t('settings.naming.projectDesc')}
        </p>

        {scope === 'project' ? (
          projects.length === 0 ? (
            <p className="naming-desc">{t('settings.naming.noProjects')}</p>
          ) : (
            <div className="naming-row">
              <label className="naming-field">
                <span>{t('settings.naming.projectSelect')}</span>
                <select
                  value={selectedProjectId}
                  onChange={(event) => {
                    setSelectedProjectId(event.target.value);
                    setPreview(null);
                    setNotice('');
                  }}
                >
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="naming-check">
                <input
                  type="checkbox"
                  checked={hasProjectOverride}
                  onChange={(event) => toggleProjectOverride(event.target.checked)}
                />
                <span>{t('settings.naming.overrideToggle')}</span>
              </label>
            </div>
          )
        ) : null}

        <div className={controlsDisabled ? 'naming-controls is-disabled' : 'naming-controls'}>
          <div className="naming-checks">
            <label className="naming-check">
              <input
                type="checkbox"
                disabled={controlsDisabled}
                checked={activeRule.enabled}
                onChange={(event) => updateActiveRule({ enabled: event.target.checked })}
              />
              <span>{t('settings.naming.enabled')}</span>
            </label>
            <label className="naming-check">
              <input
                type="checkbox"
                disabled={controlsDisabled}
                checked={activeRule.referenceActiveSessions}
                onChange={(event) =>
                  updateActiveRule({ referenceActiveSessions: event.target.checked })
                }
              />
              <span>{t('settings.naming.referenceActive')}</span>
            </label>
            <label className="naming-check">
              <input
                type="checkbox"
                disabled={controlsDisabled}
                checked={activeRule.preserveManualTitle}
                onChange={(event) =>
                  updateActiveRule({ preserveManualTitle: event.target.checked })
                }
              />
              <span>{t('settings.naming.preserveManual')}</span>
            </label>
          </div>

          <div className="naming-row">
            <label className="naming-field">
              <span>{t('settings.naming.preset')}</span>
              <select
                disabled={controlsDisabled}
                value={activeRule.preset}
                onChange={(event) => selectPreset(event.target.value as NamingPresetId)}
              >
                {presets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {isZh ? preset.labelZh : preset.labelEn} — {preset.template}
                  </option>
                ))}
              </select>
            </label>
            <label className="naming-field naming-field--narrow">
              <span>{t('settings.naming.maxLength')}</span>
              <input
                type="number"
                min={16}
                max={80}
                disabled={controlsDisabled}
                value={activeRule.maxLength}
                onChange={(event) =>
                  updateActiveRule({ maxLength: Number(event.target.value) || 42 })
                }
              />
            </label>
          </div>

          {activeRule.preset === 'custom' ? (
            <div className="naming-field">
              <span>{t('settings.naming.template')}</span>
              <input
                type="text"
                disabled={controlsDisabled}
                value={activeRule.template}
                onChange={(event) => updateActiveRule({ template: event.target.value })}
                placeholder={t('settings.naming.templatePlaceholder')}
              />
              <div className="naming-token-chips">
                {TOKEN_CHIPS.map((token) => (
                  <button
                    key={token}
                    type="button"
                    disabled={controlsDisabled}
                    className="naming-token-chip"
                    onClick={() =>
                      updateActiveRule({
                        template: `${activeRule.template}${activeRule.template ? ' ' : ''}${token}`,
                      })
                    }
                  >
                    {token}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <label className="naming-field">
            <span>{t('settings.naming.customPrompt')}</span>
            <input
              type="text"
              disabled={controlsDisabled}
              value={activeRule.customPrompt}
              onChange={(event) => updateActiveRule({ customPrompt: event.target.value })}
              placeholder={t('settings.naming.customPromptPlaceholder')}
            />
          </label>

          <label className="naming-field">
            <span>{t('settings.naming.modelLabel')}</span>
            <select
              disabled={controlsDisabled}
              value={
                activeRule.modelEndpointId && activeRule.modelId
                  ? `${activeRule.modelEndpointId}::${activeRule.modelId}`
                  : ''
              }
              onChange={(event) => {
                const raw = event.target.value;
                if (!raw) {
                  updateActiveRule({ modelEndpointId: null, modelId: null });
                  return;
                }
                const sep = raw.indexOf('::');
                if (sep <= 0) return;
                updateActiveRule({
                  modelEndpointId: raw.slice(0, sep),
                  modelId: raw.slice(sep + 2),
                });
              }}
            >
              <option value="">{t('settings.naming.modelDefault')}</option>
              {executors
                .filter((ep) => ep.available && ep.models.length > 0)
                .flatMap((ep) =>
                  ep.models.map((m) => (
                    <option key={`${ep.id}::${m.modelId}`} value={`${ep.id}::${m.modelId}`}>
                      {ep.displayName} · {m.modelId}
                    </option>
                  )),
                )}
            </select>
            <small className="naming-desc">{t('settings.naming.modelHint')}</small>
          </label>
        </div>

        <div className="naming-preview-box">
          <div className="naming-preview-row">
            <input
              type="text"
              value={samplePrompt}
              onChange={(event) => setSamplePrompt(event.target.value)}
              placeholder={t('settings.naming.samplePlaceholder')}
              aria-label={t('settings.naming.samplePlaceholder')}
            />
            <button
              type="button"
              className="button button--small"
              onClick={() => void handlePreview()}
            >
              {t('settings.naming.preview')}
            </button>
            <button
              type="button"
              className="button button--small button--accent"
              disabled={busy}
              onClick={() => void handleSave()}
            >
              {t('settings.naming.save')}
            </button>
          </div>
          {preview ? (
            <div className="naming-preview-result" data-testid="naming-preview-result">
              <strong>{preview.title}</strong>
              <span className="naming-preview-meta">
                {preview.ruleSource === 'project'
                  ? t('settings.naming.sourceProject')
                  : t('settings.naming.sourceApp')}
                {preview.deduplicated ? ` · ${t('settings.naming.deduplicated')}` : ''}
              </span>
            </div>
          ) : null}
          {notice ? <div className="naming-notice">{notice}</div> : null}
          {error ? <div className="field-error">{error}</div> : null}
        </div>
      </div>
    </section>
  );
}
