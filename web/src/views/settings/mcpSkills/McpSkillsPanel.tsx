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
}: {
  initialTab?: McpSkillsSubTab;
  initialServers?: McpServerView[];
  initialSkills?: SkillSummary[];
  initialWorkspaces?: VerifiedLocalWorkspaceSummary[];
  initialSelectedSkill?: SkillDetail | null;
  inExtensions?: boolean;
}) {
  const { t } = useT();
  const [activeTab, setActiveTab] = useState<McpSkillsSubTab>(initialTab);

  return (
    <section
      className="settings-section mcp-skills-section"
      data-settings-section={activeTab === 'mcp' ? 'mcp-servers' : 'skills-manager'}
    >
      <div className="settings-section-head">
        <Blocks size={14} aria-hidden="true" />
        <h3 className="settings-section-title">{t('mcpSkills.heading')}</h3>
      </div>

      <p className="settings-note">{t('mcpSkills.subtitle')}</p>
      {!inExtensions ? (
        <p className="settings-note" data-testid="mcp-skills-extensions-note">
          {t('mcpSkills.extensionsShortcutNote')}
        </p>
      ) : null}

      <div className="mcp-subtabs" role="tablist" aria-label={t('mcpSkills.heading')}>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'mcp'}
          className={`mcp-subtab${activeTab === 'mcp' ? ' mcp-subtab--active' : ''}`}
          data-mcp-subtab="mcp"
          onClick={() => setActiveTab('mcp')}
        >
          <ServerCog size={13} aria-hidden="true" />
          <span>{t('mcpSkills.tab.mcp')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'skills'}
          className={`mcp-subtab${activeTab === 'skills' ? ' mcp-subtab--active' : ''}`}
          data-mcp-subtab="skills"
          onClick={() => setActiveTab('skills')}
        >
          <BookOpen size={13} aria-hidden="true" />
          <span>{t('mcpSkills.tab.skills')}</span>
        </button>
      </div>

      {activeTab === 'mcp' ? (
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
