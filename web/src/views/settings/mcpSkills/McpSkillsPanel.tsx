import { useState } from 'react';
import { Blocks, BookOpen, ServerCog } from 'lucide-react';
import type {
  McpServerView,
  SkillDetail,
  SkillSummary,
  VerifiedLocalWorkspaceSummary,
} from '../../../lib/api';
import { useT } from '../../../i18n/store';
import '../../../i18n/settingsCatalogs';
import { McpServersTab } from './McpServersTab';
import { SkillsManagerTab } from './SkillsManagerTab';

export type McpSkillsSubTab = 'mcp' | 'skills';

export function McpSkillsPanel({
  initialTab = 'mcp',
  initialServers,
  initialSkills,
  initialWorkspaces,
  initialSelectedSkill,
  inExtensions = false,
  standalone = false,
}: {
  initialTab?: McpSkillsSubTab;
  initialServers?: McpServerView[];
  initialSkills?: SkillSummary[];
  initialWorkspaces?: VerifiedLocalWorkspaceSummary[];
  initialSelectedSkill?: SkillDetail | null;
  inExtensions?: boolean;
  standalone?: boolean;
}) {
  const { t } = useT();
  const [activeTab, setActiveTab] = useState<McpSkillsSubTab>(initialTab);
  const currentTab = standalone ? initialTab : activeTab;

  return (
    <section
      className="settings-section mcp-skills-section"
      data-settings-section={currentTab === 'mcp' ? 'mcp-servers' : 'skills-manager'}
    >
      <div className="settings-section-head">
        {currentTab === 'mcp' ? (
          <ServerCog size={14} aria-hidden="true" />
        ) : standalone ? (
          <BookOpen size={14} aria-hidden="true" />
        ) : (
          <Blocks size={14} aria-hidden="true" />
        )}
        <h3 className="settings-section-title">
          {standalone
            ? t(currentTab === 'mcp' ? 'mcpSkills.tab.mcp' : 'mcpSkills.tab.skills')
            : t('mcpSkills.heading')}
        </h3>
      </div>

      <p className="settings-note">
        {standalone
          ? t(currentTab === 'mcp' ? 'settings.groupDesc.mcp' : 'settings.groupDesc.skills')
          : t('mcpSkills.subtitle')}
      </p>
      {!inExtensions ? (
        <p className="settings-note" data-testid="mcp-skills-extensions-note">
          {t('mcpSkills.extensionsShortcutNote')}
        </p>
      ) : null}

      {!standalone ? (
        <div className="mcp-subtabs" role="tablist" aria-label={t('mcpSkills.heading')}>
          <button
            type="button"
            role="tab"
            aria-selected={currentTab === 'mcp'}
            className={`mcp-subtab${currentTab === 'mcp' ? ' mcp-subtab--active' : ''}`}
            data-mcp-subtab="mcp"
            onClick={() => setActiveTab('mcp')}
          >
            <ServerCog size={13} aria-hidden="true" />
            <span>{t('mcpSkills.tab.mcp')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={currentTab === 'skills'}
            className={`mcp-subtab${currentTab === 'skills' ? ' mcp-subtab--active' : ''}`}
            data-mcp-subtab="skills"
            onClick={() => setActiveTab('skills')}
          >
            <BookOpen size={13} aria-hidden="true" />
            <span>{t('mcpSkills.tab.skills')}</span>
          </button>
        </div>
      ) : null}

      {currentTab === 'mcp' ? (
        <McpServersTab initialServers={initialServers} />
      ) : (
        <SkillsManagerTab
          initialSkills={initialSkills}
          initialWorkspaces={initialWorkspaces}
          initialSelected={initialSelectedSkill}
        />
      )}
    </section>
  );
}
