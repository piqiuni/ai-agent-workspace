import { useEffect, useState } from 'react';
import { api, type ModelInfo, type ProfileV1, type ProviderId } from '../lib/api';
import { useT } from '../i18n/store';

type PermissionMode = 'default' | 'readonly' | 'workspace' | 'full';

export function NewSessionProfileControls({
  provider,
  models,
  modelsLoading,
  modelId,
  effort,
  permission,
  onModelChange,
  onEffortChange,
  onPermissionChange,
  onProfileSelect,
}: {
  provider: ProviderId;
  models: readonly ModelInfo[];
  modelsLoading: boolean;
  modelId: string;
  effort: string;
  permission: PermissionMode;
  onModelChange: (value: string) => void;
  onEffortChange: (value: string) => void;
  onPermissionChange: (value: PermissionMode) => void;
  onProfileSelect: (profile: ProfileV1 | null) => void;
}) {
  const { t } = useT();
  const [profiles, setProfiles] = useState<ProfileV1[]>([]);
  const [profileId, setProfileId] = useState('');

  useEffect(() => {
    let active = true;
    void api
      .profiles()
      .then(({ profiles: result }) => {
        if (active) setProfiles(result);
      })
      .catch(() => {
        if (active) setProfiles([]);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    setProfileId('');
  }, [provider]);

  const available = profiles.filter((profile) => profile.providerId === provider);
  const selectProfile = (nextId: string) => {
    setProfileId(nextId);
    onProfileSelect(profiles.find((profile) => profile.id === nextId) ?? null);
  };

  return (
    <div className="new-session-dialog__options">
      <div className="form-row">
        <label className="field-label" htmlFor="new-session-profile">
          {t('dialog.newSession.profile')}
        </label>
        <select
          id="new-session-profile"
          value={profileId}
          onChange={(event) => selectProfile(event.target.value)}
        >
          <option value="">{t('dialog.newSession.noProfile')}</option>
          {available.map((profile) => (
            <option key={profile.id} value={profile.id}>
              {profile.displayName} ·{' '}
              {profile.syncable.defaultModel ?? t('dialog.newSession.providerDefault')}
            </option>
          ))}
        </select>
      </div>

      {provider === 'codex' || provider === 'claude-code' ? (
        <>
          <div className="form-row">
            <label className="field-label" htmlFor="new-session-model">
              {t('dialog.newSession.model')}
            </label>
            {provider === 'codex' ? (
              <select
                id="new-session-model"
                value={modelId}
                onChange={(event) => onModelChange(event.target.value)}
                disabled={modelsLoading}
              >
                <option value="">{t('dialog.newSession.providerDefault')}</option>
                {models.map((model) => (
                  <option value={model.id} key={model.id}>
                    {model.displayName}
                    {model.isDefault ? ' · default' : ''}
                  </option>
                ))}
              </select>
            ) : (
              <select id="new-session-model" value="provider" disabled>
                <option value="provider">{t('dialog.newSession.providerManaged')}</option>
              </select>
            )}
          </div>
          <div className="form-row">
            <label className="field-label" htmlFor="new-session-permission">
              {t('dialog.newSession.permission')}
            </label>
            <select
              id="new-session-permission"
              value={permission}
              onChange={(event) => onPermissionChange(event.target.value as PermissionMode)}
            >
              <option value="default">{t('dialog.newSession.providerDefault')}</option>
              <option value="readonly">{t('dialog.newSession.readOnly')}</option>
              <option value="workspace">{t('dialog.newSession.workspaceWrite')}</option>
              <option value="full">{t('dialog.newSession.fullAccess')}</option>
            </select>
          </div>
          <div className="form-row">
            <label className="field-label" htmlFor="new-session-effort">
              {t('dialog.newSession.effort')}
            </label>
            <select
              id="new-session-effort"
              value={effort}
              onChange={(event) => onEffortChange(event.target.value)}
            >
              <option value="">{t('dialog.newSession.providerDefault')}</option>
              {['low', 'medium', 'high', 'xhigh', 'max'].map((level) => (
                <option value={level} key={level}>{level}</option>
              ))}
            </select>
          </div>
          {permission === 'full' ? (
            <div className="field-error">{t('dialog.newSession.fullAccessWarning')}</div>
          ) : null}
        </>
      ) : (
        <>
          <div className="form-row">
            <label className="field-label" htmlFor="new-session-agy-model">
              {t('dialog.newSession.model')}
            </label>
            <select id="new-session-agy-model" value="provider" disabled>
              <option value="provider">{t('dialog.newSession.providerManaged')}</option>
            </select>
          </div>
          <div className="form-row">
            <label className="field-label" htmlFor="new-session-agy-permission">
              {t('dialog.newSession.permission')}
            </label>
            <select id="new-session-agy-permission" value="provider" disabled>
              <option value="provider">{t('dialog.newSession.providerManaged')}</option>
            </select>
          </div>
        </>
      )}
    </div>
  );
}
