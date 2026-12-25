import { useCallback, useEffect, useState } from 'react';
import { FileCode2, Plus, ShieldAlert, Trash2 } from 'lucide-react';
import {
  api,
  ApiError,
  type Host,
  type HostMetadataInstructions,
  type ToolPreapprovalRule,
} from '../../lib/api';
import { IconButton } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

export interface ToolPolicySettingsCardProps {
  hosts: readonly Host[];
}

export function ToolPolicySettingsCard({ hosts }: ToolPolicySettingsCardProps) {
  const { t } = useT();
  const [rules, setRules] = useState<ToolPreapprovalRule[]>([]);
  const [metadataItems, setMetadataItems] = useState<HostMetadataInstructions[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingRules, setSavingRules] = useState(false);
  const [ruleStatus, setRuleStatus] = useState('');
  const [ruleError, setRuleError] = useState('');

  const [newHostId, setNewHostId] = useState('*');
  const [newToolPattern, setNewToolPattern] = useState('');
  const [newCommandPattern, setNewCommandPattern] = useState('');
  const [newLabel, setNewLabel] = useState('');

  const [metaHostId, setMetaHostId] = useState('*');
  const [language, setLanguage] = useState('');
  const [tone, setTone] = useState('');
  const [titleFormat, setTitleFormat] = useState('');
  const [branchFormat, setBranchFormat] = useState('');
  const [commitFormat, setCommitFormat] = useState('');
  const [prSummaryFormat, setPrSummaryFormat] = useState('');
  const [extraInstructions, setExtraInstructions] = useState('');
  const [savingMeta, setSavingMeta] = useState(false);
  const [metaStatus, setMetaStatus] = useState('');
  const [metaError, setMetaError] = useState('');

  const hydrateMetaForm = useCallback(
    (targetHostId: string, items: readonly HostMetadataInstructions[]) => {
      const found = items.find((entry) => entry.hostId === targetHostId);
      setLanguage(found?.language ?? '');
      setTone(found?.tone ?? '');
      setTitleFormat(found?.titleFormat ?? '');
      setBranchFormat(found?.branchFormat ?? '');
      setCommitFormat(found?.commitFormat ?? '');
      setPrSummaryFormat(found?.prSummaryFormat ?? '');
      setExtraInstructions(found?.extraInstructions ?? '');
    },
    [],
  );

  useEffect(() => {
    let active = true;
    setLoading(true);
    void Promise.all([api.toolPolicies(), api.hostMetadataInstructions()])
      .then(([policyRes, metaRes]) => {
        if (!active) return;
        setRules(policyRes.policy.rules);
        setMetadataItems(metaRes.items);
        hydrateMetaForm('*', metaRes.items);
      })
      .catch(() => {
        if (!active) return;
        setRuleError(t('settings.toolPolicy.loadError'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [hydrateMetaForm, t]);

  const persistRules = async (nextRules: readonly Partial<ToolPreapprovalRule>[]) => {
    setSavingRules(true);
    setRuleStatus('');
    setRuleError('');
    try {
      const res = await api.saveToolPolicies(nextRules);
      setRules(res.policy.rules);
      setRuleStatus(t('settings.toolPolicy.saved'));
      return true;
    } catch (cause) {
      if (
        cause instanceof ApiError &&
        (cause.status === 403 || String(cause.code) === 'policy_boundary_blocked')
      ) {
        setRuleError(t('settings.toolPolicy.boundaryBlocked'));
      } else {
        setRuleError(t('settings.toolPolicy.saveError'));
      }
      return false;
    } finally {
      setSavingRules(false);
    }
  };

  const handleAddRule = async () => {
    const trimmedTool = newToolPattern.trim();
    if (!trimmedTool || savingRules) return;
    const candidate: Partial<ToolPreapprovalRule> = {
      hostId: newHostId || '*',
      toolPattern: trimmedTool,
      commandPattern: newCommandPattern.trim() || null,
      label: newLabel.trim() || null,
      enabled: true,
    };
    const ok = await persistRules([...rules, candidate]);
    if (ok) {
      setNewToolPattern('');
      setNewCommandPattern('');
      setNewLabel('');
    }
  };

  const handleToggleRule = (id: string) => {
    const next = rules.map((entry) =>
      entry.id === id ? { ...entry, enabled: !entry.enabled } : entry,
    );
    void persistRules(next);
  };

  const handleDeleteRule = (id: string) => {
    const next = rules.filter((entry) => entry.id !== id);
    void persistRules(next);
  };

  const handleSelectMetaHost = (nextHost: string) => {
    setMetaHostId(nextHost);
    setMetaStatus('');
    setMetaError('');
    hydrateMetaForm(nextHost, metadataItems);
  };

  const handleSaveMeta = async () => {
    if (savingMeta) return;
    setSavingMeta(true);
    setMetaStatus('');
    setMetaError('');
    try {
      const res = await api.saveHostMetadataInstructions({
        hostId: metaHostId || '*',
        language: language.trim() || null,
        tone: tone.trim() || null,
        titleFormat: titleFormat.trim() || null,
        branchFormat: branchFormat.trim() || null,
        commitFormat: commitFormat.trim() || null,
        prSummaryFormat: prSummaryFormat.trim() || null,
        extraInstructions: extraInstructions.trim() || null,
      });
      setMetadataItems(res.items);
      setMetaStatus(t('settings.hostMeta.saved'));
    } catch {
      setMetaError(t('settings.hostMeta.saveError'));
    } finally {
      setSavingMeta(false);
    }
  };

  const handleClearMeta = async () => {
    if (savingMeta) return;
    setSavingMeta(true);
    setMetaStatus('');
    setMetaError('');
    try {
      const res = await api.deleteHostMetadataInstructions(metaHostId || '*');
      setMetadataItems(res.items);
      hydrateMetaForm(metaHostId || '*', res.items);
      setMetaStatus(t('settings.hostMeta.cleared'));
    } catch {
      setMetaError(t('settings.hostMeta.saveError'));
    } finally {
      setSavingMeta(false);
    }
  };

  const hostLabel = (id: string) =>
    id === '*'
      ? t('settings.toolPolicy.allHosts')
      : hosts.find((entry) => entry.id === id)?.name ?? id;

  return (
    <>
      <section className="settings-section" data-settings-section="tool-policies">
        <div className="settings-section-head">
          <ShieldAlert size={13} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.toolPolicy.heading')}</h3>
          <span className="settings-section-count">{rules.length}</span>
        </div>
        <p className="settings-note">{t('settings.toolPolicy.boundaryNote')}</p>

        {loading ? (
          <div className="settings-loading">{t('settings.toolPolicy.loading')}</div>
        ) : rules.length === 0 ? (
          <div className="settings-loading">{t('settings.toolPolicy.empty')}</div>
        ) : (
          <div className="tool-policy-list">
            {rules.map((rule) => (
              <div className="tool-policy-row" key={rule.id}>
                <button
                  type="button"
                  className={`toggle${rule.enabled ? ' is-on' : ''}`}
                  aria-pressed={rule.enabled}
                  aria-label={t('settings.toolPolicy.toggleRule', { name: rule.toolPattern })}
                  disabled={savingRules}
                  onClick={() => handleToggleRule(rule.id)}
                >
                  <span className="toggle-knob" aria-hidden="true" />
                </button>
                <div className="tool-policy-row__body">
                  <div className="tool-policy-row__head">
                    <code className="tool-policy-row__pattern">{rule.toolPattern}</code>
                    {rule.commandPattern ? (
                      <code className="tool-policy-row__cmd">{rule.commandPattern}</code>
                    ) : null}
                    <span className="chip">{hostLabel(rule.hostId)}</span>
                  </div>
                  {rule.label ? <span className="tool-policy-row__label">{rule.label}</span> : null}
                </div>
                <IconButton
                  icon={Trash2}
                  variant="danger"
                  label={t('settings.toolPolicy.removeRule', { name: rule.toolPattern })}
                  disabled={savingRules}
                  onClick={() => handleDeleteRule(rule.id)}
                />
              </div>
            ))}
          </div>
        )}

        <div className="tool-policy-form">
          <select
            value={newHostId}
            aria-label={t('settings.toolPolicy.hostLabel')}
            onChange={(event) => setNewHostId(event.target.value)}
          >
            <option value="*">{t('settings.toolPolicy.allHosts')}</option>
            {hosts.map((host) => (
              <option key={host.id} value={host.id}>
                {host.name}
              </option>
            ))}
          </select>
          <input
            value={newToolPattern}
            placeholder={t('settings.toolPolicy.toolPlaceholder')}
            aria-label={t('settings.toolPolicy.toolLabel')}
            onChange={(event) => setNewToolPattern(event.target.value)}
          />
          <input
            value={newCommandPattern}
            placeholder={t('settings.toolPolicy.commandPlaceholder')}
            aria-label={t('settings.toolPolicy.commandLabel')}
            onChange={(event) => setNewCommandPattern(event.target.value)}
          />
          <input
            value={newLabel}
            placeholder={t('settings.toolPolicy.notePlaceholder')}
            aria-label={t('settings.toolPolicy.noteLabel')}
            onChange={(event) => setNewLabel(event.target.value)}
          />
          <button
            type="button"
            className="button button--small"
            disabled={savingRules || !newToolPattern.trim()}
            onClick={() => void handleAddRule()}
          >
            <Plus size={12} aria-hidden="true" />
            {t('settings.toolPolicy.addRule')}
          </button>
        </div>

        {ruleError ? (
          <p className="tool-policy-feedback tool-policy-feedback--error" role="alert">
            {ruleError}
          </p>
        ) : null}
        {ruleStatus ? (
          <p className="tool-policy-feedback" role="status">
            {ruleStatus}
          </p>
        ) : null}
      </section>

      <section className="settings-section" data-settings-section="host-metadata-instructions">
        <div className="settings-section-head">
          <FileCode2 size={13} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.hostMeta.heading')}</h3>
          <span className="settings-section-count">{metadataItems.length}</span>
        </div>
        <p className="settings-note">{t('settings.hostMeta.desc')}</p>

        <div className="host-meta-form">
          <label className="host-meta-field">
            <span>{t('settings.toolPolicy.hostLabel')}</span>
            <select
              value={metaHostId}
              aria-label={t('settings.toolPolicy.hostLabel')}
              onChange={(event) => handleSelectMetaHost(event.target.value)}
            >
              <option value="*">{t('settings.toolPolicy.allHosts')}</option>
              {hosts.map((host) => (
                <option key={host.id} value={host.id}>
                  {host.name}
                </option>
              ))}
            </select>
          </label>
          <label className="host-meta-field">
            <span>{t('settings.hostMeta.languageLabel')}</span>
            <input
              value={language}
              placeholder={t('settings.hostMeta.languagePlaceholder')}
              onChange={(event) => setLanguage(event.target.value)}
            />
          </label>
          <label className="host-meta-field">
            <span>{t('settings.hostMeta.toneLabel')}</span>
            <input
              value={tone}
              placeholder={t('settings.hostMeta.tonePlaceholder')}
              onChange={(event) => setTone(event.target.value)}
            />
          </label>
          <label className="host-meta-field">
            <span>{t('settings.hostMeta.titleFormatLabel')}</span>
            <input
              value={titleFormat}
              placeholder={t('settings.hostMeta.titleFormatPlaceholder')}
              onChange={(event) => setTitleFormat(event.target.value)}
            />
          </label>
          <label className="host-meta-field">
            <span>{t('settings.hostMeta.branchFormatLabel')}</span>
            <input
              value={branchFormat}
              placeholder={t('settings.hostMeta.branchFormatPlaceholder')}
              onChange={(event) => setBranchFormat(event.target.value)}
            />
          </label>
          <label className="host-meta-field">
            <span>{t('settings.hostMeta.commitFormatLabel')}</span>
            <input
              value={commitFormat}
              placeholder={t('settings.hostMeta.commitFormatPlaceholder')}
              onChange={(event) => setCommitFormat(event.target.value)}
            />
          </label>
          <label className="host-meta-field host-meta-field--wide">
            <span>{t('settings.hostMeta.prSummaryFormatLabel')}</span>
            <input
              value={prSummaryFormat}
              placeholder={t('settings.hostMeta.prSummaryFormatPlaceholder')}
              onChange={(event) => setPrSummaryFormat(event.target.value)}
            />
          </label>
          <label className="host-meta-field host-meta-field--wide">
            <span>{t('settings.hostMeta.extraLabel')}</span>
            <textarea
              rows={2}
              value={extraInstructions}
              placeholder={t('settings.hostMeta.extraPlaceholder')}
              onChange={(event) => setExtraInstructions(event.target.value)}
            />
          </label>
        </div>

        <div className="host-meta-actions">
          <button
            type="button"
            className="button button--small"
            disabled={savingMeta}
            onClick={() => void handleSaveMeta()}
          >
            {t('settings.hostMeta.save')}
          </button>
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={savingMeta || !metadataItems.some((entry) => entry.hostId === metaHostId)}
            onClick={() => void handleClearMeta()}
          >
            {t('settings.hostMeta.clear')}
          </button>
        </div>

        {metaError ? (
          <p className="tool-policy-feedback tool-policy-feedback--error" role="alert">
            {metaError}
          </p>
        ) : null}
        {metaStatus ? (
          <p className="tool-policy-feedback" role="status">
            {metaStatus}
          </p>
        ) : null}
      </section>
    </>
  );
}
