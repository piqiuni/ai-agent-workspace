import { LogOut, Type, UserRound } from 'lucide-react';
import { Spinner } from '../../components/ui';
import { FONT_PRESETS, THEME_MODES } from '../../lib/prefs';
import { shortId } from '../../lib/format';
import type { SettingsPanelProps } from './view';

export function GeneralPanel({ snapshot, actions }: SettingsPanelProps) {
  const admin = snapshot.user.role === 'admin';
  return (
    <>
      <section className="settings-section" data-settings-section="preferences">
        <div className="settings-section-head">
          <Type size={13} aria-hidden="true" />
          <h3 className="settings-section-title">Preferences</h3>
        </div>
        <div className="settings-pref-row">
          <span className="settings-pref-label">Text size</span>
          <div className="segmented">
            {FONT_PRESETS.map((preset) => (
              <button
                type="button"
                key={preset.value}
                className={`segment${
                  snapshot.fontPreset === preset.value ? ' segment--active' : ''
                }`}
                onClick={() => actions.setFontPreset(preset.value)}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>
        <div className="settings-pref-row">
          <span className="settings-pref-label">Theme</span>
          <div className="segmented">
            {THEME_MODES.map((mode) => (
              <button
                type="button"
                key={mode.value}
                className={`segment${snapshot.themeMode === mode.value ? ' segment--active' : ''}`}
                aria-pressed={snapshot.themeMode === mode.value}
                onClick={() => actions.setThemeMode(mode.value)}
              >
                {mode.label}
              </button>
            ))}
          </div>
        </div>
        <div className="settings-pref-row">
          <span className="settings-pref-label">Tray alerts</span>
          <span className="settings-pref-state">
            {snapshot.attentionMuted ? 'Muted' : 'On'}
          </span>
          <button
            type="button"
            className={`toggle${snapshot.attentionMuted ? '' : ' is-on'}`}
            aria-pressed={!snapshot.attentionMuted}
            aria-label={
              snapshot.attentionMuted ? 'Enable tray alerts' : 'Mute tray alerts'
            }
            title={snapshot.attentionMuted ? 'Enable tray alerts' : 'Mute tray alerts'}
            onClick={() => {
              const next = !snapshot.attentionMuted;
              actions.setAttentionMuted(next);
              actions.onAttentionMutedChange(next);
            }}
          >
            <span className="toggle-knob" aria-hidden="true" />
          </button>
        </div>
      </section>

      <section className="settings-section" data-settings-section="account">
        <div className="settings-section-head">
          <UserRound size={13} aria-hidden="true" />
          <h3 className="settings-section-title">Account</h3>
        </div>
        <div className="account-row">
          <div className="account-avatar">
            <UserRound size={16} aria-hidden="true" />
          </div>
          <div className="account-copy">
            <div className="account-name">{snapshot.user.username}</div>
            <div className="account-meta">
              <span className={`chip${admin ? ' chip--accent' : ''}`}>
                {snapshot.user.role}
              </span>
              <span className="muted">{shortId(snapshot.user.id, 10)}</span>
            </div>
          </div>
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={snapshot.busy}
            onClick={actions.signOut}
          >
            {snapshot.busy ? <Spinner /> : <LogOut size={13} aria-hidden="true" />}
            Sign out
          </button>
        </div>
      </section>
    </>
  );
}
