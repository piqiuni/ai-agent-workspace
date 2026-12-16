import { AlertTriangle, RefreshCw } from 'lucide-react';
import type {
  ProfileCodexSshTransport,
  ProfilePermission,
  ProviderId,
} from '../../lib/api';
import {
  PROFILE_CODEX_SSH_TRANSPORTS,
  PROFILE_MODES,
  PROFILE_PERMISSIONS,
  shortDigest,
  type ProfileConflictState,
  type ProfileFormDraft,
} from '../../lib/wp11ProfilesModel';
import { PROVIDER_AUTH_LABELS } from '../../lib/providerAuth';
import { PROVIDER_IDS } from '../../../../server/src/contracts.js';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';

export interface ProfileEditorFormProps {
  mode: 'create' | 'edit';
  baselineRevision: number;
  draft: ProfileFormDraft;
  saving: boolean;
  conflict: ProfileConflictState | null;
  onChangeDraft: (updater: (prev: ProfileFormDraft) => ProfileFormDraft) => void;
  onCancel: () => void;
  onSave: () => void;
  onReloadRemoteConflict: () => void;
  onExplicitConflictResubmit: () => void;
}

export function ProfileEditorForm({
  mode,
  baselineRevision,
  draft,
  saving,
  conflict,
  onChangeDraft,
  onCancel,
  onSave,
  onReloadRemoteConflict,
  onExplicitConflictResubmit,
}: ProfileEditorFormProps) {
  const { t } = useT();

  return (
    <div className="wp11-form" data-testid="wp11-profile-form">
      <div className="wp11-form__head">
        <h3 className="wp11-form__title">
          {mode === 'create'
            ? t('wp11.profiles.formCreateTitle')
            : t('wp11.profiles.formEditTitle', { rev: baselineRevision })}
        </h3>
        <button type="button" className="button button--small button--ghost" onClick={onCancel}>
          <span>{t('wp11.profiles.cancel')}</span>
        </button>
      </div>

      <div className="wp11-banner wp11-banner--warn">
        <span>{t('wp11.profiles.tierForbidden')}</span>
      </div>

      {conflict ? (
        <div className="wp11-conflict" data-testid="wp11-profile-conflict">
          <h4 className="wp11-conflict__title">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{t('wp11.profiles.conflictTitle')}</span>
          </h4>
          <p className="canvas-note">
            {t('wp11.profiles.conflictSummary', {
              expected: conflict.expectedRevision,
              current: conflict.currentRevision,
              serverDigest: shortDigest(conflict.currentDigest),
              localDigest: shortDigest(conflict.incomingDigest),
            })}
          </p>
          {conflict.diffs.length > 0 ? (
            <table className="wp11-diff-table">
              <thead>
                <tr>
                  <th>{t('wp11.profiles.conflictColField')}</th>
                  <th>{t('wp11.profiles.conflictColServer')}</th>
                  <th>{t('wp11.profiles.conflictColLocal')}</th>
                </tr>
              </thead>
              <tbody>
                {conflict.diffs.map((row) => (
                  <tr key={row.field}>
                    <td>
                      <code className="canvas-code">{row.field}</code>
                    </td>
                    <td className="wp11-diff-table__server">{row.serverValue}</td>
                    <td className="wp11-diff-table__local">{row.localValue}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="canvas-note">{t('wp11.profiles.conflictNoFieldDiff')}</p>
          )}
          <div className="canvas-card__actions">
            <button
              type="button"
              className="button button--small"
              disabled={saving}
              onClick={onReloadRemoteConflict}
            >
              <RefreshCw size={12} aria-hidden="true" />
              <span>{t('wp11.profiles.conflictReload')}</span>
            </button>
            <button
              type="button"
              className="button button--small button--accent"
              disabled={saving}
              onClick={onExplicitConflictResubmit}
            >
              <span>
                {t('wp11.profiles.conflictResubmit', { rev: conflict.currentRevision })}
              </span>
            </button>
          </div>
        </div>
      ) : null}

      <div className="wp11-tier-box">
        <div className="wp11-tier-box__head">
          <span>{t('wp11.profiles.tierSyncable')}</span>
        </div>
        <div className="wp11-form-grid">
          <label className="wp11-field">
            <span className="wp11-field__label">{t('wp11.profiles.fieldDisplayName')}</span>
            <input
              type="text"
              value={draft.displayName}
              placeholder={t('wp11.profiles.fieldDisplayNamePlaceholder')}
              onChange={(e) => onChangeDraft((p) => ({ ...p, displayName: e.target.value }))}
            />
          </label>
          <label className="wp11-field">
            <span className="wp11-field__label">{t('wp11.profiles.fieldProvider')}</span>
            <select
              value={draft.providerId}
              onChange={(e) =>
                onChangeDraft((p) => ({ ...p, providerId: e.target.value as ProviderId }))
              }
            >
              {PROVIDER_IDS.map((pid) => (
                <option key={pid} value={pid}>
                  {PROVIDER_AUTH_LABELS[pid]}
                </option>
              ))}
            </select>
          </label>
          <label className="wp11-field">
            <span className="wp11-field__label">{t('wp11.profiles.fieldDefaultModel')}</span>
            <input
              type="text"
              value={draft.defaultModel}
              placeholder={t('wp11.profiles.fieldDefaultModelPlaceholder')}
              onChange={(e) => onChangeDraft((p) => ({ ...p, defaultModel: e.target.value }))}
            />
          </label>
          <label className="wp11-field">
            <span className="wp11-field__label">{t('wp11.profiles.fieldReasoning')}</span>
            <input
              type="text"
              value={draft.reasoningEffort}
              placeholder={t('wp11.profiles.fieldReasoningPlaceholder')}
              onChange={(e) => onChangeDraft((p) => ({ ...p, reasoningEffort: e.target.value }))}
            />
          </label>
          <label className="wp11-field">
            <span className="wp11-field__label">{t('wp11.profiles.fieldDefaultMode')}</span>
            <select
              value={draft.defaultMode}
              onChange={(e) =>
                onChangeDraft((p) => ({
                  ...p,
                  defaultMode: e.target.value as '' | (typeof PROFILE_MODES)[number],
                }))
              }
            >
              <option value="">{t('wp11.profiles.fieldPermissionUnset')}</option>
              {PROFILE_MODES.map((mode) => (
                <option key={mode} value={mode}>{mode}</option>
              ))}
            </select>
          </label>
          <label className="wp11-field">
            <span className="wp11-field__label">{t('wp11.profiles.fieldEndpoint')}</span>
            <input
              type="url"
              value={draft.endpointBaseUrl}
              placeholder={t('wp11.profiles.fieldEndpointPlaceholder')}
              onChange={(e) => onChangeDraft((p) => ({ ...p, endpointBaseUrl: e.target.value }))}
            />
          </label>
          <label className="wp11-field">
            <span className="wp11-field__label">{t('wp11.profiles.fieldPermission')}</span>
            <select
              value={draft.defaultPermission}
              onChange={(e) =>
                onChangeDraft((p) => ({
                  ...p,
                  defaultPermission: e.target.value as '' | ProfilePermission,
                }))
              }
            >
              <option value="">{t('wp11.profiles.fieldPermissionUnset')}</option>
              {PROFILE_PERMISSIONS.map((perm) => (
                <option key={perm} value={perm}>
                  {perm}
                </option>
              ))}
            </select>
          </label>
          <label className="wp11-field">
            <span className="wp11-field__label">{t('wp11.profiles.fieldSshTransport')}</span>
            <select
              value={draft.codexSshTransport}
              onChange={(e) =>
                onChangeDraft((p) => ({
                  ...p,
                  codexSshTransport: e.target.value as '' | ProfileCodexSshTransport,
                }))
              }
            >
              <option value="">{t('wp11.profiles.fieldPermissionUnset')}</option>
              {PROFILE_CODEX_SSH_TRANSPORTS.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </label>
          <label className="wp11-field wp11-field--full">
            <span className="wp11-field__label">{t('wp11.profiles.fieldMcpServers')}</span>
            <textarea
              value={draft.mcpServersText}
              placeholder={t('wp11.profiles.fieldMcpPlaceholder')}
              onChange={(e) => onChangeDraft((p) => ({ ...p, mcpServersText: e.target.value }))}
            />
          </label>
          <label className="wp11-field wp11-field--full">
            <span className="wp11-field__label">{t('wp11.profiles.fieldSystemPrompt')}</span>
            <textarea
              value={draft.systemPrompt}
              placeholder={t('wp11.profiles.fieldSystemPromptPlaceholder')}
              onChange={(e) => onChangeDraft((p) => ({ ...p, systemPrompt: e.target.value }))}
            />
          </label>
        </div>
      </div>

      <div className="wp11-tier-box">
        <div className="wp11-tier-box__head">
          <span>{t('wp11.profiles.tierReference')}</span>
        </div>
        <div className="wp11-form-grid">
          <label className="wp11-field">
            <span className="wp11-field__label">{t('wp11.profiles.fieldCliExecutable')}</span>
            <input
              type="text"
              value={draft.cliExecutable}
              placeholder={t('wp11.profiles.fieldCliPlaceholder')}
              onChange={(e) => onChangeDraft((p) => ({ ...p, cliExecutable: e.target.value }))}
            />
          </label>
          <label className="wp11-field">
            <span className="wp11-field__label">{t('wp11.profiles.fieldSecretRefs')}</span>
            <textarea
              value={draft.secretRefsText}
              placeholder={t('wp11.profiles.fieldSecretRefsPlaceholder')}
              onChange={(e) => onChangeDraft((p) => ({ ...p, secretRefsText: e.target.value }))}
            />
          </label>
          <label className="wp11-field">
            <span className="wp11-field__label">{t('wp11.profiles.fieldHostAliases')}</span>
            <textarea
              value={draft.hostAliasesText}
              placeholder={t('wp11.profiles.fieldHostAliasesPlaceholder')}
              onChange={(e) => onChangeDraft((p) => ({ ...p, hostAliasesText: e.target.value }))}
            />
          </label>
          <label className="wp11-field">
            <span className="wp11-field__label">{t('wp11.profiles.fieldWorkspacePaths')}</span>
            <textarea
              value={draft.workspacePathsText}
              placeholder={t('wp11.profiles.fieldWorkspacePathsPlaceholder')}
              onChange={(e) => onChangeDraft((p) => ({ ...p, workspacePathsText: e.target.value }))}
            />
          </label>
        </div>
      </div>

      <div className="canvas-card__actions">
        <button
          type="button"
          className="button button--small button--accent"
          disabled={saving}
          onClick={onSave}
        >
          {saving ? <Spinner size={12} /> : null}
          <span>
            {saving
              ? t('wp11.profiles.saving')
              : mode === 'create'
                ? t('wp11.profiles.saveCreate')
                : t('wp11.profiles.saveUpdate', { rev: baselineRevision })}
          </span>
        </button>
      </div>
    </div>
  );
}
