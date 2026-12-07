import { Upload } from 'lucide-react';
import type {
  DeviceRecord,
  Host,
  OwnerSecretBundleSummary,
  ProfileV1,
  SecretBundleScopeType,
} from '../../lib/api';
import { PROVIDER_IDS } from '../../../../server/src/contracts.js';
import {
  findSecretBundleAgentPreset,
  type SecretBundleAgentId,
} from '../../lib/secretBundleAgents';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';

export interface SecretBundleSealFormProps {
  mode: 'create' | 'rekey';
  selectedAgent?: SecretBundleAgentId;
  rekeyTarget: OwnerSecretBundleSummary | null;
  scopeType: SecretBundleScopeType;
  scopeId: string;
  entryName: string;
  entryKind: string;
  entryValue: string;
  recipientDeviceId: string;
  recipientX25519Key: string;
  activeDevices: DeviceRecord[];
  hosts: Host[];
  profiles: ProfileV1[];
  busy: boolean;
  onChangeScopeType: (next: SecretBundleScopeType, defaultScopeId: string) => void;
  onChangeScopeId: (value: string) => void;
  onChangeEntryName: (value: string) => void;
  onChangeEntryKind: (value: string) => void;
  onChangeEntryValue: (value: string) => void;
  onChangeRecipientDeviceId: (value: string) => void;
  onChangeRecipientKey: (value: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}

export function SecretBundleSealForm({
  mode,
  selectedAgent,
  rekeyTarget,
  scopeType,
  scopeId,
  entryName,
  entryKind,
  entryValue,
  recipientDeviceId,
  recipientX25519Key,
  activeDevices,
  hosts,
  profiles,
  busy,
  onChangeScopeType,
  onChangeScopeId,
  onChangeEntryName,
  onChangeEntryKind,
  onChangeEntryValue,
  onChangeRecipientDeviceId,
  onChangeRecipientKey,
  onCancel,
  onSubmit,
}: SecretBundleSealFormProps) {
  const { t } = useT();
  const agentPreset = selectedAgent ? findSecretBundleAgentPreset(selectedAgent) : null;

  return (
    <div className="wp11-form" data-testid="wp11-seal-form">
      <div className="wp11-form__head">
        <h3 className="wp11-form__title">
          {mode === 'rekey' && rekeyTarget
            ? t('wp11.secrets.sealFormRekeyTitle', {
                bundleId: rekeyTarget.bundleId,
                rev: rekeyTarget.currentRevision,
              })
            : t('wp11.secrets.sealFormCreateTitle')}
        </h3>
        <button type="button" className="button button--small button--ghost" onClick={onCancel}>
          <span>{t('wp11.secrets.sealCancel')}</span>
        </button>
      </div>
      <div className="wp11-form-grid">
        <label className="wp11-field">
          <span className="wp11-field__label">{t('wp11.secrets.sealScopeType')}</span>
          <select
            value={scopeType}
            disabled={mode === 'rekey'}
            onChange={(event) => {
              const next = event.target.value as SecretBundleScopeType;
              const fallback =
                next === 'profile'
                  ? profiles[0]?.id ?? ''
                  : next === 'host'
                    ? hosts[0]?.id ?? ''
                    : PROVIDER_IDS[0];
              onChangeScopeType(next, fallback);
            }}
          >
            <option value="profile">{t('wp11.secrets.scopeTypeProfile')}</option>
            <option value="provider">{t('wp11.secrets.scopeTypeProvider')}</option>
            <option value="host">{t('wp11.secrets.scopeTypeHost')}</option>
          </select>
        </label>
        <label className="wp11-field">
          <span className="wp11-field__label">{t('wp11.secrets.sealScopeId')}</span>
          <input
            type="text"
            value={scopeId}
            disabled={mode === 'rekey'}
            placeholder={t('wp11.secrets.sealScopeIdPlaceholder')}
            onChange={(event) => onChangeScopeId(event.target.value)}
          />
        </label>
        <label className="wp11-field">
          <span className="wp11-field__label">{t('wp11.secrets.sealEntryName')}</span>
          <input
            type="text"
            value={entryName}
            autoComplete="off"
            placeholder={
              agentPreset
                ? agentPreset.entryNamePlaceholder
                : t('wp11.secrets.sealEntryNamePlaceholder')
            }
            onChange={(event) => onChangeEntryName(event.target.value)}
          />
        </label>
        <label className="wp11-field">
          <span className="wp11-field__label">{t('wp11.secrets.sealEntryKind')}</span>
          <select value={entryKind} onChange={(event) => onChangeEntryKind(event.target.value)}>
            <option value="api_key">{t('wp11.secrets.entryKindApiKey')}</option>
            <option value="oauth_token">{t('wp11.secrets.entryKindOAuth')}</option>
            <option value="generic">{t('wp11.secrets.entryKindGeneric')}</option>
          </select>
        </label>
        <label className="wp11-field wp11-field--full">
          <span className="wp11-field__label">{t('wp11.secrets.sealEntryValue')}</span>
          <input
            type="password"
            value={entryValue}
            autoComplete="off"
            spellCheck={false}
            placeholder={
              agentPreset
                ? t(agentPreset.valuePlaceholderKey)
                : t('wp11.secrets.sealEntryValuePlaceholder')
            }
            onChange={(event) => onChangeEntryValue(event.target.value)}
          />
        </label>
        <label className="wp11-field">
          <span className="wp11-field__label">{t('wp11.secrets.sealRecipientDevice')}</span>
          <select
            value={recipientDeviceId}
            onChange={(event) => onChangeRecipientDeviceId(event.target.value)}
          >
            {activeDevices.length === 0 ? (
              <option value="">{t('wp11.secrets.sealRecipientDeviceNone')}</option>
            ) : (
              activeDevices.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.displayLabel || device.id} (e{device.key?.keyEpoch ?? 1})
                </option>
              ))
            )}
          </select>
        </label>
        <label className="wp11-field">
          <span className="wp11-field__label">{t('wp11.secrets.sealRecipientKey')}</span>
          <input
            type="text"
            value={recipientX25519Key}
            autoComplete="off"
            spellCheck={false}
            placeholder={t('wp11.secrets.sealRecipientKeyPlaceholder')}
            onChange={(event) => onChangeRecipientKey(event.target.value)}
          />
        </label>
      </div>
      <div className="canvas-card__actions">
        <button
          type="button"
          className="button button--small button--accent"
          disabled={busy || activeDevices.length === 0}
          onClick={onSubmit}
        >
          {busy ? <Spinner size={12} /> : <Upload size={12} aria-hidden="true" />}
          <span>
            {busy ? t('wp11.secrets.sealSubmitting') : t('wp11.secrets.sealSubmit')}
          </span>
        </button>
      </div>
    </div>
  );
}
