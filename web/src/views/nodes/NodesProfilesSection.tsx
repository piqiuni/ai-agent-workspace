import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Link2,
  Pencil,
  Plus,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  Unlink,
} from 'lucide-react';
import { api, ApiError, type Host, type ProfileV1 } from '../../lib/api';
import { parseProfileRevisionConflict } from '../../lib/api/profiles';
import {
  buildConflictResubmitPayload,
  buildProfilePayloadFromDraft,
  createConflictState,
  draftFromProfile,
  emptyProfileDraft,
  resolveConflictReloadRemote,
  shortDigest,
  type ProfileConflictState,
  type ProfileFormDraft,
} from '../../lib/wp11ProfilesModel';
import { PROVIDER_AUTH_LABELS } from '../../lib/providerAuth';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/wp11SyncCatalogs';
import { ProfileEditorForm } from './ProfileEditorForm';
import { CliNativeConfigPanel } from './CliNativeConfigPanel';
import { ProfileRuntimeActions } from './ProfileRuntimeActions';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/34-wp11-sync.css');
}

export interface NodesProfilesSectionProps {
  hosts: Host[];
  onProfilesChange?: (profiles: ProfileV1[]) => void;
  /** Optional initial state for deterministic SSR/unit tests. */
  initialProfiles?: ProfileV1[];
  initialConflict?: ProfileConflictState | null;
}

function errorMessageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function NodesProfilesSection({
  hosts,
  onProfilesChange,
  initialProfiles,
  initialConflict = null,
}: NodesProfilesSectionProps) {
  const { t } = useT();
  const [profiles, setProfiles] = useState<ProfileV1[]>(initialProfiles ?? []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [formMode, setFormMode] = useState<'closed' | 'create' | 'edit'>(
    initialConflict ? 'edit' : 'closed',
  );
  const [editingProfile, setEditingProfile] = useState<ProfileV1 | null>(
    initialConflict?.serverProfile ?? null,
  );
  const [draft, setDraft] = useState<ProfileFormDraft>(
    initialConflict?.localDraft ?? emptyProfileDraft(),
  );
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<ProfileConflictState | null>(initialConflict);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [bindSelection, setBindSelection] = useState<Record<string, string>>({});
  const [busyProfileId, setBusyProfileId] = useState<string | null>(null);
  const [nativeProfile, setNativeProfile] = useState<ProfileV1 | null>(null);

  const hostNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const host of hosts) map.set(host.id, host.name);
    return map;
  }, [hosts]);

  const syncList = useCallback(
    (next: ProfileV1[]) => {
      setProfiles(next);
      onProfilesChange?.(next);
    },
    [onProfilesChange],
  );

  const loadProfiles = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await api.profiles();
      syncList(response.profiles);
    } catch (cause) {
      setError(errorMessageOf(cause, t('wp11.profiles.loadError')));
    } finally {
      setLoading(false);
    }
  }, [syncList, t]);

  useEffect(() => {
    if (initialProfiles !== undefined) return;
    void loadProfiles();
  }, [initialProfiles, loadProfiles]);

  const openCreateForm = () => {
    setError('');
    setNotice('');
    setConflict(null);
    setEditingProfile(null);
    setDraft(emptyProfileDraft());
    setFormMode('create');
  };

  const openEditForm = (profile: ProfileV1) => {
    setError('');
    setNotice('');
    setConflict(null);
    setEditingProfile(profile);
    setDraft(draftFromProfile(profile));
    setFormMode('edit');
  };

  const closeForm = () => {
    setFormMode('closed');
    setEditingProfile(null);
    setConflict(null);
    setError('');
  };

  const formatValidationError = (
    errorKind: 'displayName' | 'secretRef' | 'mcp',
    detail?: string,
  ): string => {
    if (errorKind === 'displayName') return t('wp11.profiles.validationDisplayName');
    if (errorKind === 'secretRef') {
      return t('wp11.profiles.validationSecretRef', { detail: detail ?? '' });
    }
    return t('wp11.profiles.validationMcp', { detail: detail ?? '' });
  };

  const upsertLocalProfile = (updated: ProfileV1) => {
    const exists = profiles.some((item) => item.id === updated.id);
    syncList(
      exists
        ? profiles.map((item) => (item.id === updated.id ? updated : item))
        : [updated, ...profiles],
    );
  };

  const handleSave = async () => {
    if (saving) return;
    setError('');
    setNotice('');
    const built = buildProfilePayloadFromDraft(draft, editingProfile?.unknownFields);
    if (!built.ok) {
      setError(formatValidationError(built.errorKind, built.detail));
      return;
    }

    setSaving(true);
    try {
      if (formMode === 'create' || !editingProfile) {
        const res = await api.createProfile(built.payload);
        upsertLocalProfile(res.profile);
        closeForm();
        return;
      }

      const res = await api.updateProfile(editingProfile.id, {
        ...built.payload,
        expectedRevision: editingProfile.revision,
        expectedDigest: editingProfile.digest,
      });
      upsertLocalProfile(res.profile);
      if (res.converged) {
        setNotice(t('wp11.profiles.convergedNotice', { rev: res.profile.revision }));
      } else if (res.unchanged) {
        setNotice(t('wp11.profiles.unchangedNotice', { rev: res.profile.revision }));
      }
      closeForm();
    } catch (cause) {
      const parsedConflict = parseProfileRevisionConflict(cause);
      if (parsedConflict && editingProfile) {
        let serverProfile: ProfileV1 | null = null;
        try {
          const latest = await api.profile(editingProfile.id);
          serverProfile = latest.profile;
          upsertLocalProfile(latest.profile);
        } catch {
          serverProfile = null;
        }
        setConflict(createConflictState(parsedConflict, draft, serverProfile));
      } else {
        setError(errorMessageOf(cause, t('wp11.profiles.saveError')));
      }
    } finally {
      setSaving(false);
    }
  };

  const handleReloadRemoteConflict = async () => {
    if (!conflict) return;
    setError('');
    setNotice('');
    const resolved = resolveConflictReloadRemote(conflict);
    if (resolved) {
      setEditingProfile(resolved.profile);
      setDraft(resolved.draft);
      setConflict(null);
      return;
    }
    try {
      const latest = await api.profile(conflict.profileId);
      upsertLocalProfile(latest.profile);
      setEditingProfile(latest.profile);
      setDraft(draftFromProfile(latest.profile));
      setConflict(null);
    } catch (cause) {
      setError(errorMessageOf(cause, t('wp11.profiles.loadError')));
    }
  };

  const handleExplicitConflictResubmit = async () => {
    if (!conflict || saving) return;
    setError('');
    setNotice('');
    const built = buildConflictResubmitPayload(conflict);
    if (!built.ok) {
      setError(formatValidationError(built.errorKind, built.detail));
      return;
    }
    setSaving(true);
    try {
      const res = await api.updateProfile(conflict.profileId, built.input);
      upsertLocalProfile(res.profile);
      closeForm();
    } catch (cause) {
      const nextConflict = parseProfileRevisionConflict(cause);
      if (nextConflict) {
        const latest = await api.profile(conflict.profileId).catch(() => null);
        setConflict(
          createConflictState(nextConflict, conflict.localDraft, latest?.profile ?? null),
        );
      } else {
        setError(errorMessageOf(cause, t('wp11.profiles.saveError')));
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (profileId: string) => {
    if (busyProfileId) return;
    setBusyProfileId(profileId);
    setError('');
    try {
      await api.deleteProfile(profileId);
      syncList(profiles.filter((item) => item.id !== profileId));
      setDeleteConfirmId(null);
      if (editingProfile?.id === profileId) closeForm();
    } catch (cause) {
      setError(errorMessageOf(cause, t('wp11.profiles.deleteError')));
    } finally {
      setBusyProfileId(null);
    }
  };

  const handleBindHost = async (profile: ProfileV1) => {
    const hostId = bindSelection[profile.id];
    if (!hostId || busyProfileId) return;
    setBusyProfileId(profile.id);
    setError('');
    try {
      const res = await api.bindProfileHost(profile.id, hostId);
      upsertLocalProfile(res.profile);
      setBindSelection((current) => ({ ...current, [profile.id]: '' }));
    } catch (cause) {
      setError(errorMessageOf(cause, t('wp11.profiles.bindError')));
    } finally {
      setBusyProfileId(null);
    }
  };

  const handleUnbindHost = async (profileId: string, hostId: string) => {
    if (busyProfileId) return;
    setBusyProfileId(profileId);
    setError('');
    try {
      const res = await api.unbindProfileHost(profileId, hostId);
      upsertLocalProfile(res.profile);
    } catch (cause) {
      setError(errorMessageOf(cause, t('wp11.profiles.bindError')));
    } finally {
      setBusyProfileId(null);
    }
  };

  return (
    <section className="canvas-card runtime-profiles" aria-label={t('wp11.profiles.title')}>
      <header className="canvas-card__head">
        <div className="canvas-card__title-group">
          <SlidersHorizontal size={14} aria-hidden="true" />
          <h2 className="canvas-card__title">{t('wp11.profiles.title')}</h2>
          <span className="canvas-chip">
            {t('wp11.profiles.count', { count: profiles.length })}
          </span>
        </div>
        <div className="canvas-card__actions">
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={loading}
            onClick={() => void loadProfiles()}
          >
            {loading ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
            <span>{t('wp11.profiles.refresh')}</span>
          </button>
          <button
            type="button"
            className="button button--small button--accent"
            onClick={openCreateForm}
          >
            <Plus size={12} aria-hidden="true" />
            <span>{t('wp11.profiles.new')}</span>
          </button>
        </div>
      </header>
      <p className="canvas-note" data-testid="wp11-profiles-intro">
        {t('wp11.profiles.simpleIntro')}
      </p>
      <details className="wp11-banner" data-testid="wp11-profiles-tech-details">
        <summary style={{ cursor: 'pointer', fontWeight: 500 }}>
          {t('wp11.profiles.techDetailsSummary')}
        </summary>
        <div className="wp11-banner__row">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>{t('wp11.profiles.boundaryNote')}</span>
        </div>
      </details>
      {error ? <div className="field-error">{error}</div> : null}
      {notice ? <div className="wp11-banner wp11-banner--ok">{notice}</div> : null}
      {formMode !== 'closed' ? (
        <ProfileEditorForm
          mode={formMode}
          baselineRevision={editingProfile?.revision ?? 1}
          draft={draft}
          saving={saving}
          conflict={conflict}
          onChangeDraft={setDraft}
          onCancel={closeForm}
          onSave={() => void handleSave()}
          onReloadRemoteConflict={() => void handleReloadRemoteConflict()}
          onExplicitConflictResubmit={() => void handleExplicitConflictResubmit()}
        />
      ) : null}
      {nativeProfile ? (
        <CliNativeConfigPanel
          profile={nativeProfile}
          hosts={hosts}
          onClose={() => setNativeProfile(null)}
        />
      ) : null}

      {profiles.length === 0 ? (
        <p className="canvas-note">{t('wp11.profiles.empty')}</p>
      ) : (
        <div className="canvas-list">
          {profiles.map((profile) => {
            const boundHostIds = new Set(profile.hostBindings.map((item) => item.hostId));
            const unboundHosts = hosts.filter((host) => !boundHostIds.has(host.id));
            const isBusy = busyProfileId === profile.id;

            return (
              <article className="canvas-row" key={profile.id}>
                <div className="canvas-row__main">
                  <div className="canvas-row__head">
                    <span className="canvas-row__title">{profile.displayName}</span>
                    <span className="canvas-chip canvas-chip--accent">
                      {PROVIDER_AUTH_LABELS[profile.providerId]}
                    </span>
                    <span className="canvas-chip">
                      {t('wp11.profiles.revisionChip', { rev: profile.revision })}
                    </span>
                    <code className="canvas-code" title={profile.digest}>
                      {t('wp11.profiles.digestLabel')}: {shortDigest(profile.digest)}
                    </code>
                    <code className="canvas-code">{profile.id}</code>
                  </div>

                  <div className="wp11-bindings">
                    <span className="canvas-note">{t('wp11.profiles.boundHosts')}:</span>
                    {profile.hostBindings.length === 0 ? (
                      <span className="canvas-note">{t('wp11.profiles.noBindings')}</span>
                    ) : (
                      profile.hostBindings.map((binding) => (
                        <span className="canvas-chip canvas-chip--ok" key={binding.hostId}>
                          <span>
                            {hostNameById.get(binding.hostId) ?? binding.hostId} ·{' '}
                            {t('wp11.profiles.boundAtRev', { rev: binding.boundRevision })}
                          </span>
                          {binding.lastApplyStatus ? (
                            <span className="canvas-note">
                              {t('wp11.profiles.lastApply', {
                                status: binding.lastApplyStatus,
                                at: binding.lastAppliedAt
                                  ? new Date(binding.lastAppliedAt).toLocaleString()
                                  : t('wp11.profiles.unknownTime'),
                              })}
                            </span>
                          ) : null}
                          <button
                            type="button"
                            className="button button--small button--ghost"
                            disabled={isBusy}
                            aria-label={t('wp11.profiles.unbindAction')}
                            onClick={() => void handleUnbindHost(profile.id, binding.hostId)}
                          >
                            <Unlink size={10} aria-hidden="true" />
                          </button>
                        </span>
                      ))
                    )}
                    {unboundHosts.length > 0 ? (
                      <span className="wp11-bind-control">
                        <select
                          aria-label={t('wp11.profiles.bindPlaceholder')}
                          value={bindSelection[profile.id] ?? ''}
                          onChange={(event) =>
                            setBindSelection((current) => ({
                              ...current,
                              [profile.id]: event.target.value,
                            }))
                          }
                        >
                          <option value="">{t('wp11.profiles.bindPlaceholder')}</option>
                          {unboundHosts.map((host) => (
                            <option key={host.id} value={host.id}>
                              {host.name}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="button button--small button--ghost"
                          disabled={isBusy || !bindSelection[profile.id]}
                          onClick={() => void handleBindHost(profile)}
                        >
                          <Link2 size={11} aria-hidden="true" />
                          <span>{t('wp11.profiles.bindAction')}</span>
                        </button>
                      </span>
                    ) : null}
                  </div>

                  {profile.pathDeclarations.length > 0 ? (
                    <div className="wp11-kv">
                      <span>{t('wp11.profiles.pathsTitle')}:</span>
                      {profile.pathDeclarations.map((decl) => (
                        <span className="canvas-chip canvas-chip--warn" key={decl.path}>
                          <code className="canvas-code">{decl.path}</code>
                          <span>{t('wp11.profiles.pathUnresolved')}</span>
                        </span>
                      ))}
                    </div>
                  ) : null}

                  {profile.unknownFields.length > 0 ? (
                    <div className="wp11-banner wp11-banner--warn">
                      <div className="wp11-banner__row">
                        <AlertTriangle size={12} aria-hidden="true" />
                        <span>
                          {t('wp11.profiles.unknownTitle', {
                            count: profile.unknownFields.length,
                          })}{' '}
                          — {t('wp11.profiles.unknownNote')}{' '}
                          {profile.unknownFields
                            .map((item) => `${item.field} (${item.valueType}, unknown)`)
                            .join(', ')}
                        </span>
                      </div>
                    </div>
                  ) : null}
                </div>

                <div className="canvas-row__actions">
                  <ProfileRuntimeActions
                    profile={profile}
                    hosts={hosts}
                    onApplied={upsertLocalProfile}
                    onNotice={setNotice}
                    onError={setError}
                    onOpenNative={() => setNativeProfile(profile)}
                  />
                  <button
                    type="button"
                    className="button button--small"
                    disabled={isBusy}
                    onClick={() => openEditForm(profile)}
                  >
                    <Pencil size={11} aria-hidden="true" />
                    <span>{t('wp11.profiles.edit')}</span>
                  </button>
                  {deleteConfirmId === profile.id ? (
                    <>
                      <span className="canvas-note">{t('wp11.profiles.confirmDelete')}</span>
                      <button
                        type="button"
                        className="button button--small button--danger"
                        disabled={isBusy}
                        onClick={() => void handleDelete(profile.id)}
                      >
                        <span>{t('wp11.profiles.confirmDeleteBtn')}</span>
                      </button>
                      <button
                        type="button"
                        className="button button--small button--ghost"
                        onClick={() => setDeleteConfirmId(null)}
                      >
                        <span>{t('wp11.profiles.cancel')}</span>
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      disabled={isBusy}
                      onClick={() => setDeleteConfirmId(profile.id)}
                    >
                      <Trash2 size={11} aria-hidden="true" />
                      <span>{t('wp11.profiles.delete')}</span>
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
