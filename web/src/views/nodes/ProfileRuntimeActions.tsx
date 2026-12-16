import { useState } from 'react';
import { FileCog, Play } from 'lucide-react';
import { api, ApiError, type Host, type ProfileV1 } from '../../lib/api';
import { useT } from '../../i18n/store';

function messageOf(cause: unknown): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return '';
}

export function ProfileRuntimeActions({
  profile,
  hosts,
  onApplied,
  onNotice,
  onError,
  onOpenNative,
}: {
  profile: ProfileV1;
  hosts: Host[];
  onApplied: (profile: ProfileV1) => void;
  onNotice: (message: string) => void;
  onError: (message: string) => void;
  onOpenNative: () => void;
}) {
  const { t } = useT();
  const eligibleHosts = hosts.filter(
    (host) =>
      host.enabled !== false &&
      (profile.hostBindings.length === 0 ||
        profile.hostBindings.some((binding) => binding.hostId === host.id)),
  );
  const [target, setTarget] = useState(profile.hostBindings[0]?.hostId ?? '');
  const [busy, setBusy] = useState(false);

  const apply = async () => {
    if (!target || busy) return;
    setBusy(true);
    onError('');
    try {
      const result = await api.applyProfile(profile.id, target);
      onApplied(result.profile);
      onNotice(
        t('wp11.profiles.appliedNotice', {
          host: hosts.find((host) => host.id === target)?.name ?? target,
          model: result.apply.sessionInput.model ?? t('wp11.profiles.providerManaged'),
          effort: result.apply.sessionInput.effort ?? t('wp11.profiles.providerManaged'),
        }),
      );
    } catch (cause) {
      onError(messageOf(cause) || t('wp11.profiles.applyError'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <select
        aria-label={t('wp11.profiles.applyTarget')}
        value={target}
        onChange={(event) => setTarget(event.target.value)}
      >
        <option value="">{t('wp11.profiles.applyTarget')}</option>
        {eligibleHosts.map((host) => (
          <option key={host.id} value={host.id}>{host.name}</option>
        ))}
      </select>
      <button
        type="button"
        className="button button--small"
        disabled={busy || !target}
        onClick={() => void apply()}
      >
        <Play size={11} aria-hidden="true" />
        <span>{t('wp11.profiles.apply')}</span>
      </button>
      <button
        type="button"
        className="button button--small button--ghost"
        disabled={busy}
        onClick={onOpenNative}
      >
        <FileCog size={11} aria-hidden="true" />
        <span>{t('wp11.profiles.nativeConfig')}</span>
      </button>
    </>
  );
}
