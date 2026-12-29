import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Search } from 'lucide-react';
import type { Host, LogicalProject, User } from '../lib/api';
import { loadAttentionMuted, saveAttentionMuted } from '../lib/attention';
import {
  DEFAULT_CODE_DISPLAY,
  UI_FONT_SIZE_DEFAULT,
  closestFontPreset,
  loadCodeDisplay,
  loadCustomUiFont,
  loadFontPreset,
  loadThemeMode,
  loadThemeSkin,
  loadUiFont,
  loadUiFontSize,
  setCodeDisplay,
  setFontPreset,
  setThemeMode,
  setThemeSkin,
  setUiFont,
  setUiFontSize,
  uiScalePercent,
} from '../lib/prefs';
import { resetAppearanceStudioPrefs } from '../lib/uiAppearancePrefs';
import { LazyPanel } from '../components/LazyPanel';
import { FieldError } from '../components/ui';
import { WindowControls } from '../components/WindowControls';
import { useDialogFocus } from '../lib/dialogFocus';
import {
  DEFAULT_SETTINGS_GROUP,
  isSettingsGroupId,
  settingsGroupDefinition,
  type SettingsGroupId,
} from './settings/groups';
import {
  consumePendingSettingsGroup,
  consumePendingSettingsSection,
} from './settings/view';
import { SettingsGroupTabs } from './settings/SettingsGroupTabs';
import { HostsPanel } from './settings/HostsPanel';
import { ProviderAccountsPanel } from './accounts/ProviderAccountsPanel';
import { ProjectsPanel } from './settings/ProjectsPanel';
import { GitWorktreesPanel } from './settings/GitWorktreesPanel';
import { DeviceStoragePanel } from './settings/DeviceStoragePanel';
import { McpSkillsPanel } from './settings/mcpSkills/McpSkillsPanel';
import { GeneralPanel } from './settings/GeneralPanel';
import { NotificationsGroupPanel } from './settings/NotificationsGroupPanel';
import { VoiceSettingsPanel } from './settings/VoiceSettingsPanel';
import { ShortcutsSettingsPanel } from './settings/ShortcutsSettingsPanel';
import { QuickWindowSettingsPanel } from './settings/quickWindow/QuickWindowSettingsPanel';
import { AccountPanel } from './settings/AccountPanel';
import { DiagnosticsPanel } from './settings/DiagnosticsPanel';
import { DevicePairingPanel } from './settings/DevicePairingPanel';
import { SecurityPanel } from './settings/SecurityPanel';
import type {
  SettingsPanelActions,
  SettingsPanelSnapshot,
} from './settings/types';
import { useSettingsHosts } from './settings/drawer/useSettingsHosts';
import { useSettingsDevices } from './settings/drawer/useSettingsDevices';
import { useSettingsAccounts } from './settings/drawer/useSettingsAccounts';
import { useSettingsGateway } from './settings/drawer/useSettingsGateway';
import { getLocale, setLocale, useT } from '../i18n/store';
import type { MessageKey } from '../i18n/types';
import '../i18n/settingsCatalogs';
import '../i18n/accountCatalogs';
import '../i18n/vaultCatalogs';

const SEARCH_ENTRIES: readonly {
  group: SettingsGroupId;
  labelKey: MessageKey;
  keywords: string;
}[] = [
  { group: 'hosts', labelKey: 'settings.section.hosts', keywords: 'host ssh ws local cli probe' },
  { group: 'hosts', labelKey: 'settings.section.agents', keywords: 'agent token remote' },
  { group: 'hosts', labelKey: 'settings.section.providerAuth', keywords: 'codex claude agy auth login' },
  { group: 'hosts', labelKey: 'settings.claudeMode.heading', keywords: 'claude resume turn pty terminal mode provider agent' },
  { group: 'hosts', labelKey: 'settings.section.webServices', keywords: 'port preview web service' },
  {
    group: 'provider-accounts',
    labelKey: 'settings.group.providerAccounts',
    keywords: 'ai model cli account agy gemini codex claude gpt oauth api key relay quota auto switch',
  },
  { group: 'projects', labelKey: 'settings.projects.managedTitle', keywords: 'project workspace paseo folder import worktree repo path' },
  { group: 'git-worktrees', labelKey: 'settings.group.gitWorktrees', keywords: 'git worktree branch prefix prune hook ssh remote' },
  { group: 'storage', labelKey: 'settings.group.storage', keywords: 'storage disk space cache cleanup codex claude agy paseo sovrel' },
  { group: 'mcp', labelKey: 'mcpSkills.tab.mcp', keywords: 'mcp server codex claude toml json stdio sse http env' },
  { group: 'skills', labelKey: 'mcpSkills.tab.skills', keywords: 'skill skills skill.md frontmatter agents codex claude global project' },
  { group: 'general', labelKey: 'settings.general.skinHeading', keywords: 'appearance interface skin theme dark light color palette' },
  { group: 'general', labelKey: 'settings.general.typographyHeading', keywords: 'font size scale zoom ui typography density layout sidebar' },
  { group: 'general', labelKey: 'settings.general.codeHeading', keywords: 'code mono font wrap tab line height' },
  { group: 'general', labelKey: 'settings.general.language', keywords: 'language locale zh en chinese english' },
  { group: 'notifications', labelKey: 'settings.notifications.heading', keywords: 'notification tray alert os toast mute' },
  { group: 'notifications', labelKey: 'settings.notifications.traySectionHeading', keywords: 'tray badge alert mute reminder' },
  { group: 'voice', labelKey: 'settings.voice.heading', keywords: 'voice input microphone speech stt whisper api cli local opt-in' },
  { group: 'voice', labelKey: 'settings.voice.duplex.heading', keywords: 'voice duplex hands-free tts speech audio vad' },
  { group: 'shortcuts', labelKey: 'settings.group.shortcuts', keywords: 'shortcut keybinding hotkey keyboard ctrl alt f2 split terminal' },
  {
    group: 'quick-window',
    labelKey: 'settings.group.quickWindow',
    keywords: 'quick window hotkey shortcut temporary scratch pin float history',
  },
  { group: 'account', labelKey: 'account.profile.heading', keywords: 'sovrel account login profile password sign out user' },
  { group: 'account', labelKey: 'account.github.heading', keywords: 'github oauth device flow login link account' },
  { group: 'account', labelKey: 'account.sessions.heading', keywords: 'session devices active sign in' },
  { group: 'diagnostics', labelKey: 'settings.section.diagnostics', keywords: 'gateway logs restart status diagnostics' },
  { group: 'devices', labelKey: 'settings.section.devicePairing', keywords: 'device pairing scope approve revoke phone remote' },
  { group: 'security', labelKey: 'settings.section.remoteEntry', keywords: 'remote https tunnel security' },
  { group: 'security', labelKey: 'account.relay.heading', keywords: 'relay tunnel wss route token remote' },
  { group: 'security', labelKey: 'settings.automation.heading', keywords: 'automation desktop browser cdp bridge approval security' },
  { group: 'security', labelKey: 'settings.section.users', keywords: 'users password admin role' },
  { group: 'security', labelKey: 'vault.title', keywords: 'vault backup restore export import sha256' },
];

const SEARCH_TARGETS: Partial<Record<MessageKey, string>> = {
  'settings.section.hosts': '[data-settings-section="hosts"]',
  'settings.section.agents': '[data-settings-section="agents"]',
  'settings.section.providerAuth': '[data-settings-section="provider-auth"]',
  'settings.claudeMode.heading': '.claude-mode-card',
  'settings.section.webServices': '[data-settings-section="web-services"]',
  'settings.general.skinHeading': '.skin-grid',
  'settings.general.typographyHeading': '#settings-ui-font-size',
  'settings.general.codeHeading': '[data-testid="code-display-settings-card"]',
  'settings.notifications.heading': '[data-settings-section="notifications"]',
  'settings.notifications.traySectionHeading': '[data-settings-section="tray-alerts"]',
  'settings.automation.heading': '[data-settings-section="automation-policy"]',
  'settings.voice.heading': '[data-settings-section="voice-input"]',
  'settings.voice.duplex.heading': '[data-settings-section="voice-duplex"]',
  'account.profile.heading': '[data-settings-section="account-profile"]',
  'account.github.heading': '[data-settings-section="github-auth"]',
  'account.sessions.heading': '[data-settings-section="account-sessions"]',
  'settings.section.devicePairing': '[data-settings-section="device-pairing"]',
  'settings.section.remoteEntry': '[data-settings-section="remote-entry"]',
  'account.relay.heading': '[data-settings-section="sovrel-relay-config"]',
  'settings.section.users': '[data-settings-section="users"]',
  'vault.title': '[data-settings-section="vault-backup"]',
};

export function SettingsDrawer({
  user,
  hosts,
  logicalProjects,
  onLogicalProjectsChange,
  onProjectsImported,
  onSetHostEnabled,
  onAddHost,
  onImportSshConfig,
  onEditHost,
  onClose,
  onAttentionMutedChange,
  onSignedOut,
  onNewSession,
  onDelegateTask,
  initialGroup = DEFAULT_SETTINGS_GROUP,
  initialSection = null,
  settingsTargetRevision = 0,
}: {
  user: User;
  hosts: Host[];
  logicalProjects: LogicalProject[];
  onLogicalProjectsChange: (projects: LogicalProject[]) => void;
  onProjectsImported?: () => void;
  onSetHostEnabled: (host: Host, enabled: boolean) => Promise<Host>;
  onAddHost: () => void;
  onImportSshConfig: () => void;
  onEditHost: (host: Host) => void;
  onClose: () => void;
  onAttentionMutedChange: (muted: boolean) => void;
  onSignedOut: () => void;
  onNewSession: (projectId: string) => void;
  onDelegateTask: () => void;
  initialGroup?: SettingsGroupId;
  initialSection?: string | null;
  settingsTargetRevision?: number;
}) {
  const { t } = useT();
  const admin = user.role === 'admin';
  const [group, setGroup] = useState<SettingsGroupId>(() => {
    const pending = consumePendingSettingsGroup();
    return pending ?? (isSettingsGroupId(initialGroup) ? initialGroup : DEFAULT_SETTINGS_GROUP);
  });
  const [sectionTarget, setSectionTarget] = useState<{ section: string; revision: number } | null>(
    () => {
      const pendingSection = consumePendingSettingsSection() ?? initialSection ?? null;
      return pendingSection ? { section: pendingSection, revision: settingsTargetRevision } : null;
    },
  );
  const lastRevisionRef = useRef(settingsTargetRevision);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (settingsTargetRevision === lastRevisionRef.current) return;
    lastRevisionRef.current = settingsTargetRevision;
    if (isSettingsGroupId(initialGroup)) {
      setGroup(initialGroup);
    }
    if (initialSection) {
      setSectionTarget({ section: initialSection, revision: settingsTargetRevision });
    } else {
      setSectionTarget(null);
    }
  }, [initialGroup, initialSection, settingsTargetRevision]);
  useEffect(() => {
    if (!sectionTarget) {
      if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = 0;
      }
      return;
    }
    if (typeof requestAnimationFrame === 'undefined') return;
    const safeSection = /^[a-z0-9-]+$/i.test(sectionTarget.section) ? sectionTarget.section : null;
    if (!safeSection) return;
    const raf = requestAnimationFrame(() => {
      const content = scrollContainerRef.current;
      if (!content) return;
      const anchor = content.querySelector(`[data-settings-section="${safeSection}"]`);
      if (anchor) {
        anchor.scrollIntoView({ block: 'start' });
        if (anchor instanceof HTMLElement) {
          if (!anchor.hasAttribute('tabindex')) anchor.setAttribute('tabindex', '-1');
          anchor.focus({ preventScroll: true });
        }
      } else {
        content.scrollTop = 0;
      }
      setSectionTarget(null);
    });
    return () => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
    };
  }, [group, sectionTarget]);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchIndex, setSearchIndex] = useState(0);
  const searchOpen = !!searchQuery.trim();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fontPreset, setFontPresetState] = useState(() => loadFontPreset());
  const [uiFontSize, setUiFontSizeState] = useState(() => loadUiFontSize());
  const [uiFont, setUiFontState] = useState(() => loadUiFont());
  const [customUiFont, setCustomUiFontState] = useState(() => loadCustomUiFont());
  const [codeDisplay, setCodeDisplayState] = useState(() => loadCodeDisplay());
  const [themeMode, setThemeModeState] = useState(() => loadThemeMode());
  const [themeSkin, setThemeSkinState] = useState(() => loadThemeSkin());
  const [attentionMuted, setAttentionMutedState] = useState(() => loadAttentionMuted());
  const [servicesOpen, setServicesOpen] = useState(false);
  const [delegationReviewOpen, setDelegationReviewOpen] = useState(false);
  const { dialogRef, close, onKeyDown } = useDialogFocus(onClose, '.settings-head h2');

  const hostsState = useSettingsHosts({
    hosts,
    onSetHostEnabled,
    setBusy,
    setError,
    t,
  });
  const devicesState = useSettingsDevices({ admin, t });
  const accountsState = useSettingsAccounts({
    admin,
    onSignedOut,
    setBusy,
    setError,
    t,
  });
  const gatewayState = useSettingsGateway({ t });

  const searchResults = useMemo(() => {
    const trimmed = searchQuery.trim().toLowerCase();
    if (!trimmed) return [];
    return SEARCH_ENTRIES.filter((entry) => {
      const label = t(entry.labelKey).toLowerCase();
      const groupLabel = t(settingsGroupDefinition(entry.group).labelKey).toLowerCase();
      return (
        label.includes(trimmed) ||
        groupLabel.includes(trimmed) ||
        entry.keywords.includes(trimmed)
      );
    }).slice(0, 6);
  }, [searchQuery, t]);

  function chooseSearchResult(index: number) {
    const item = searchResults[index];
    if (!item) return;
    setGroup(item.group);
    setSearchQuery('');
    requestAnimationFrame(() => {
      const content = scrollContainerRef.current;
      if (!content) return;
      const selector = SEARCH_TARGETS[item.labelKey];
      const anchor = selector ? content.querySelector(selector) : null;
      const target = anchor?.closest('.appearance-card') ?? anchor;
      if (target) target.scrollIntoView({ block: 'start' });
      else content.scrollTop = 0;
      content.focus({ preventScroll: true });
    });
  }

  const snapshot: SettingsPanelSnapshot = {
    user,
    hosts,
    displayHosts: hostsState.displayHosts,
    hostCounts: hostsState.hostCounts,
    logicalProjects,
    telemetry: hostsState.telemetry,
    probes: hostsState.probes,
    samplingResources: hostsState.samplingResources,
    probeBusyId: hostsState.probeBusyId,
    busy,
    providerAuth: hostsState.providerAuth,
    providerAuthBusy: hostsState.providerAuthBusy,
    providerAuthBusyTarget: hostsState.providerAuthBusyTarget,
    providerAuthFeedback: hostsState.providerAuthFeedback,
    providerAuthError: hostsState.providerAuthError,
    agents: accountsState.agents,
    agentName: accountsState.agentName,
    agentToken: accountsState.agentToken,
    copied: accountsState.copied,
    revokeAgentFor: accountsState.revokeAgentFor,
    users: accountsState.users,
    loadingUsers: accountsState.loadingUsers,
    username: accountsState.username,
    password: accountsState.password,
    role: accountsState.role,
    passwordFor: accountsState.passwordFor,
    newPassword: accountsState.newPassword,
    deleteFor: accountsState.deleteFor,
    fontPreset,
    uiFontSize,
    uiFont,
    customUiFont,
    codeDisplay,
    themeMode,
    themeSkin,
    locale: getLocale(),
    attentionMuted,
    diagnostics: gatewayState.diagnostics,
    pairingView: devicesState.pairingView,
    pairingWarnings: devicesState.pairingWarnings,
    pairingBusy: devicesState.pairingBusy,
    devicePairingError: devicesState.devicePairingError,
    devicePairingErrorCode: devicesState.devicePairingErrorCode,
    devicePairing: devicesState.devicePairing,
    pairingScope: devicesState.pairingScope,
    pairingProfiles: [], // No object-level Profile listing exists in the current API.
    pairingCode: devicesState.pairingCode,
    pairingCopied: devicesState.pairingCopied,
    devicePairingRequests: devicesState.devicePairingRequests,
    deviceRegistry: devicesState.deviceRegistry,
    deviceRegistryBusy: devicesState.deviceRegistryBusy,
    deviceRegistryError: devicesState.deviceRegistryError,
    deviceApprovalScopes: devicesState.deviceApprovalScopes,
    deviceApproveFor: devicesState.deviceApproveFor,
    deviceDenyFor: devicesState.deviceDenyFor,
    deviceRevokeFor: devicesState.deviceRevokeFor,
    remoteEntry: devicesState.remoteEntry,
    remoteEntryError: devicesState.remoteEntryError,
    gatewayStatus: gatewayState.gatewayStatus,
    gatewayBusy: gatewayState.gatewayBusy,
    gatewayError: gatewayState.gatewayError,
    logsError: gatewayState.logsError,
    quitConfirm: gatewayState.quitConfirm,
    quitBusy: gatewayState.quitBusy,
    quitError: gatewayState.quitError,
  };

  const actions: SettingsPanelActions = {
    sampleResources: hostsState.sampleResources,
    toggleHost: hostsState.toggleHost,
    probeHost: hostsState.probeHost,
    onAddHost,
    onImportSshConfig,
    onEditHost,
    refreshProviderAuth: hostsState.refreshProviderAuth,
    createAgent: accountsState.createAgent,
    revokeAgent: accountsState.revokeAgent,
    copyToken: accountsState.copyToken,
    setAgentName: accountsState.setAgentName,
    setRevokeAgentFor: accountsState.setRevokeAgentFor,
    createUser: accountsState.createUser,
    signOut: accountsState.signOut,
    setPasswordFor: accountsState.setPasswordFor,
    setDeleteFor: accountsState.setDeleteFor,
    setNewPassword: accountsState.setNewPassword,
    setUsername: accountsState.setUsername,
    setPassword: accountsState.setPassword,
    setRole: accountsState.setRole,
    savePassword: accountsState.savePassword,
    removeUser: accountsState.removeUser,
    restartGateway: gatewayState.restartGateway,
    openLogs: gatewayState.openLogs,
    quitApp: gatewayState.quitApp,
    setQuitConfirm: gatewayState.setQuitConfirm,
    setQuitError: gatewayState.setQuitError,
    setFontPreset: (preset) => {
      setFontPreset(preset);
      setFontPresetState(preset);
      setUiFontSizeState(loadUiFontSize());
    },
    setUiFontSize: (sizePx) => {
      const applied = setUiFontSize(sizePx);
      setUiFontSizeState(applied);
      setFontPresetState(closestFontPreset(applied));
    },
    setUiFont: (preset, nextCustom) => {
      setUiFont(preset, nextCustom);
      setUiFontState(preset);
      if (nextCustom !== undefined) setCustomUiFontState(nextCustom);
    },
    setCodeDisplay: (patch) => {
      const next = setCodeDisplay(patch);
      setCodeDisplayState(next);
    },
    setThemeMode: (mode) => {
      setThemeMode(mode);
      setThemeModeState(mode);
    },
    setThemeSkin: (skin) => {
      setThemeSkin(skin);
      setThemeSkinState(skin);
    },
    resetAppearance: () => {
      setThemeSkin('sovrel-cyan');
      setThemeSkinState('sovrel-cyan');
      const applied = setUiFontSize(UI_FONT_SIZE_DEFAULT);
      setUiFontSizeState(applied);
      setFontPresetState('medium');
      setUiFont('system', '');
      setUiFontState('system');
      setCustomUiFontState('');
      const nextCode = setCodeDisplay(DEFAULT_CODE_DISPLAY);
      setCodeDisplayState(nextCode);
      resetAppearanceStudioPrefs();
    },
    setLocale,
    setAttentionMuted: (muted) => {
      saveAttentionMuted(muted);
      setAttentionMutedState(muted);
    },
    onAttentionMutedChange,
    togglePairingScope: devicesState.togglePairingScope,
    createPairingIntent: devicesState.createPairingIntent,
    copyPairingCode: devicesState.copyPairingCode,
    toggleDeviceApprovalScope: devicesState.toggleDeviceApprovalScope,
    setDeviceApproveFor: devicesState.setDeviceApproveFor,
    setDeviceDenyFor: devicesState.setDeviceDenyFor,
    setDeviceRevokeFor: devicesState.setDeviceRevokeFor,
    approveDeviceRequest: devicesState.approveDeviceRequest,
    denyDeviceRequest: devicesState.denyDeviceRequest,
    revokeDevice: devicesState.revokeDevice,
    onLogicalProjectsChange,
    onProjectsImported: onProjectsImported ?? (() => {}),
    onNewSession,
    onDelegateTask,
    setServicesOpen,
    setDelegationReviewOpen,
  };

  const groupDefinition = settingsGroupDefinition(group);
  const panel =
    group === 'hosts' ? (
      <HostsPanel snapshot={snapshot} actions={actions} />
    ) : group === 'provider-accounts' ? (
      <ProviderAccountsPanel />
    ) : group === 'projects' ? (
      <ProjectsPanel snapshot={snapshot} actions={actions} />
    ) : group === 'git-worktrees' ? (
      <GitWorktreesPanel hosts={hosts} logicalProjects={logicalProjects} />
    ) : group === 'storage' ? (
      <DeviceStoragePanel hosts={hosts} />
    ) : group === 'mcp' ? (
      <McpSkillsPanel key="mcp" initialTab="mcp" standalone />
    ) : group === 'skills' ? (
      <McpSkillsPanel key="skills" initialTab="skills" standalone />
    ) : group === 'general' ? (
      <GeneralPanel snapshot={snapshot} actions={actions} />
    ) : group === 'notifications' ? (
      <NotificationsGroupPanel snapshot={snapshot} actions={actions} />
    ) : group === 'voice' ? (
      <VoiceSettingsPanel />
    ) : group === 'shortcuts' ? (
      <ShortcutsSettingsPanel />
    ) : group === 'quick-window' ? (
      <QuickWindowSettingsPanel
        hosts={hosts}
        logicalProjects={logicalProjects}
        shortcutStatus={gatewayState.gatewayStatus?.quickComposeShortcut ?? null}
        onRefreshGatewayStatus={gatewayState.refreshGatewayStatus}
      />
    ) : group === 'account' ? (
      <AccountPanel
        snapshot={snapshot}
        actions={actions}
        onOpenSecurity={() => setGroup('security')}
      />
    ) : group === 'diagnostics' ? (
      <DiagnosticsPanel
        snapshot={snapshot}
        actions={actions}
        onOpenShortcuts={() => setGroup('shortcuts')}
        onOpenQuickWindow={() => setGroup('quick-window')}
      />
    ) : group === 'devices' ? (
      <DevicePairingPanel snapshot={snapshot} actions={actions} />
    ) : (
      <SecurityPanel
        snapshot={snapshot}
        actions={actions}
        onOpenDevices={() => setGroup('devices')}
      />
    );

  return (
    <div className="settings-layer settings-page-layer" role="presentation">
      <aside
        className="settings-drawer settings-page"
        role="dialog"
        aria-modal="true"
        aria-label={t('settings.title')}
        data-settings-layout="fullpage"
        ref={dialogRef}
        onKeyDown={onKeyDown}
      >
        <header className="settings-head settings-page-head" data-tauri-drag-region="">
          <div className="settings-page-head-left" data-tauri-drag-region="">
            <button
              type="button"
              className="button button--small button--ghost settings-page-back"
              onClick={close}
              aria-label={t('settings.page.back')}
              title={t('common.action.closeSettings')}
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <span>{t('settings.page.back')}</span>
            </button>
            <h2 tabIndex={-1}>{t('settings.title')}</h2>
          </div>

          <div className="settings-page-head-right" data-tauri-drag-region="false">
            <div
              className="settings-page-search"
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setSearchQuery('');
              }}
              onKeyDown={(event) => {
                if (!searchOpen || event.nativeEvent.isComposing) return;
                if (event.key === 'Escape') {
                  event.stopPropagation();
                  event.preventDefault();
                  setSearchQuery('');
                  return;
                }
                if (!searchResults.length) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  chooseSearchResult(searchIndex);
                }
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault();
                  const count = searchResults.length;
                  const next = (searchIndex + (event.key === 'ArrowDown' ? 1 : -1) + count) % count;
                  setSearchIndex(next);
                  event.currentTarget.querySelectorAll('[role=option]')[next]?.scrollIntoView({ block: 'nearest' });
                }
              }}
            >
              <Search size={13} className="settings-page-search-icon" aria-hidden="true" />
              <input
                type="search"
                role="combobox"
                aria-expanded={searchOpen}
                aria-controls={searchOpen ? 'settings-search-results' : undefined}
                aria-autocomplete="list"
                aria-activedescendant={searchOpen && searchResults.length ? `settings-result-${searchIndex}` : undefined}
                value={searchQuery}
                placeholder={t('settings.page.searchPlaceholder')}
                aria-label={t('settings.page.searchPlaceholder')}
                onChange={(event) => {
                  setSearchQuery(event.target.value);
                  setSearchIndex(0);
                }}
              />
              {searchOpen ? (
                <div className="settings-page-search-results" role="listbox" id="settings-search-results">
                  {searchResults.length === 0 ? (
                    <div className="settings-page-search-empty">
                      {t('settings.page.searchEmpty')}
                    </div>
                  ) : (
                    searchResults.map((item, index) => (
                      <div
                        role="option"
                        aria-selected={index === searchIndex}
                        id={`settings-result-${index}`}
                        key={`${item.group}:${item.labelKey}`}
                        className="settings-page-search-item"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => chooseSearchResult(index)}
                      >
                        <span>{t(item.labelKey)}</span>
                        <span className="settings-page-search-group">
                          {t(settingsGroupDefinition(item.group).labelKey)}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              ) : null}
            </div>
            <WindowControls />
          </div>
        </header>

        <div className="settings-body settings-page-body">
          <SettingsGroupTabs
            active={group}
            onSelect={setGroup}
            scalePercent={uiScalePercent(uiFontSize)}
            versionLabel={gatewayState.gatewayStatus?.productVersion ?? gatewayState.gatewayStatus?.version ?? null}
          />
          <div
            ref={scrollContainerRef}
            tabIndex={-1}
            className="settings-scroll settings-page-scroll"
            data-testid="settings-page-scroll"
          >
            <div className="settings-page-content">
              <header className="settings-page-intro" data-testid="settings-page-intro">
                <h1 className="settings-page-intro__title">{t(groupDefinition.labelKey)}</h1>
                <p className="settings-page-intro__desc">{t(groupDefinition.descKey)}</p>
              </header>
              <div
                className="settings-panel"
                id="settings-panel"
                role="tabpanel"
                aria-label={t(groupDefinition.labelKey)}
              >
                {panel}
              </div>
              <FieldError>{error}</FieldError>
            </div>
          </div>
        </div>
      </aside>
      {servicesOpen ? (
        <LazyPanel
          label={t('settings.section.webServices')}
          onClose={() => setServicesOpen(false)}
          load={() =>
            import('./ServicesDialog').then((module) => ({
              default: module.ServicesDialog,
            }))
          }
          render={(ServicesDialog) => (
            <ServicesDialog
              hosts={hosts}
              initialHostId={hosts.find((host) => host.enabled !== false)?.id ?? null}
              onClose={() => setServicesOpen(false)}
            />
          )}
        />
      ) : null}
      {delegationReviewOpen ? (
        <LazyPanel
          label={t('common.action.review')}
          onClose={() => setDelegationReviewOpen(false)}
          load={() =>
            import('./DelegationReviewDialog').then((module) => ({
              default: module.DelegationReviewDialog,
            }))
          }
          render={(DelegationReviewDialog) => (
            <DelegationReviewDialog
              hosts={hosts}
              userId={user.id}
              onClose={() => setDelegationReviewOpen(false)}
            />
          )}
        />
      ) : null}
    </div>
  );
}
