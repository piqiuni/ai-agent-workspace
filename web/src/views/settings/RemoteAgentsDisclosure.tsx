import { useState } from 'react';
import {
  Bot,
  ChevronDown,
  ChevronRight,
  Copy,
  Plus,
  Trash2,
} from 'lucide-react';
import { IconButton, StatusDot } from '../../components/ui';
import { formatRelative } from '../../lib/format';
import { useT } from '../../i18n/store';
import type { SettingsPanelProps } from './view';

export function RemoteAgentsDisclosure({ snapshot, actions }: SettingsPanelProps) {
  const { t } = useT();
  const [agentsExpanded, setAgentsExpanded] = useState(false);
  const hasAgents = snapshot.agents.length > 0;
  const showAgentsBody = agentsExpanded || hasAgents || Boolean(snapshot.agentToken);

  return (
    <section
      className={`settings-section settings-agents-disclosure${
        showAgentsBody ? ' is-expanded' : ' settings-section--compact'
      }`}
      data-settings-section="agents"
      data-agents-collapsed={showAgentsBody ? 'false' : 'true'}
    >
      <h3 className="settings-agents-disclosure__heading">
        <button
          type="button"
          className="settings-agents-disclosure__trigger"
          aria-expanded={showAgentsBody}
          data-testid="agents-collapse-toggle"
          onClick={() => setAgentsExpanded((open) => !open)}
        >
          <span className="settings-agents-disclosure__chevron" aria-hidden="true">
            {showAgentsBody ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
          <Bot size={14} aria-hidden="true" className="settings-agents-disclosure__icon" />
          <span className="settings-agents-disclosure__copy">
            <span className="settings-agents-disclosure__title-row">
              <span className="settings-agents-disclosure__eyebrow">
                {t('settings.hosts.agentsAdvancedBadge')}
              </span>
              <span className="settings-section-title">{t('settings.section.agents')}</span>
              {hasAgents ? (
                <span className="settings-section-count" data-testid="agents-count-badge">
                  {snapshot.agents.length}
                </span>
              ) : null}
            </span>
            <span className="settings-agents-disclosure__summary">
              {t('settings.hosts.agentsCollapsedHint')}
            </span>
          </span>
          {!hasAgents && !snapshot.agentToken ? (
            <span className="settings-agents-disclosure__action">
              {showAgentsBody
                ? t('settings.hosts.agentsCollapse')
                : t('settings.hosts.agentsExpand')}
            </span>
          ) : null}
        </button>
      </h3>

      {showAgentsBody ? (
        <div className="settings-agents-disclosure__body" data-testid="agents-disclosure-body">
          <p className="settings-note settings-agents-disclosure__explain" data-testid="agents-plain-desc">
            {t('settings.hosts.agentsDesc')}
          </p>
          {!hasAgents ? (
            <div className="settings-loading">{t('settings.hosts.noAgents')}</div>
          ) : (
            <div className="host-list">
              {snapshot.agents.map((agent) => (
                <div className="host-item" key={agent.id}>
                  <StatusDot status={agent.online ? 'online' : 'offline'} />
                  <div className="host-copy">
                    <div className="host-name">{agent.name}</div>
                    <div className="host-meta">
                      <span className="chip">
                        {t('settings.hosts.agentHosts', { count: agent.hosts })}
                      </span>
                      <span className={`chip${agent.online ? ' chip--ok' : ''}`}>
                        {agent.online
                          ? t('settings.hosts.agentOnline')
                          : t('settings.hosts.agentOffline')}
                      </span>
                      {agent.lastSeenAt ? (
                        <span className="muted">{formatRelative(agent.lastSeenAt)}</span>
                      ) : null}
                    </div>
                  </div>
                  <IconButton
                    icon={Trash2}
                    label={t('common.action.revokeAgentNamed', { name: agent.name })}
                    variant="danger"
                    onClick={() => actions.setRevokeAgentFor(agent.id)}
                  />
                </div>
              ))}
            </div>
          )}
          {snapshot.revokeAgentFor ? (
            <div className="confirm-bar">
              <span>{t('settings.hosts.revokeAgentConfirm')}</span>
              <button
                type="button"
                className="button button--small"
                onClick={() => actions.setRevokeAgentFor(null)}
              >
                {t('common.action.cancel')}
              </button>
              <button
                type="button"
                className="button button--small button--danger"
                disabled={snapshot.busy}
                onClick={() => actions.revokeAgent(snapshot.revokeAgentFor!)}
              >
                {t('common.action.revoke')}
              </button>
            </div>
          ) : null}
          <div className="create-agent">
            <input
              value={snapshot.agentName}
              placeholder={t('settings.hosts.agentName')}
              aria-label={t('settings.hosts.agentName')}
              onChange={(event) => actions.setAgentName(event.target.value)}
            />
            <button
              type="button"
              className="button button--small"
              disabled={snapshot.busy}
              onClick={actions.createAgent}
            >
              <Plus size={12} aria-hidden="true" />
              {t('common.action.createToken')}
            </button>
          </div>
          {snapshot.agentToken ? (
            <div className="agent-token">
              <div className="agent-token-head">
                <span>{snapshot.agentToken.name}</span>
                <button
                  type="button"
                  className="button button--small"
                  onClick={actions.copyToken}
                >
                  <Copy size={12} aria-hidden="true" />
                  {snapshot.copied ? t('common.action.copied') : t('common.action.copy')}
                </button>
              </div>
              <code className="agent-token-value">{snapshot.agentToken.token}</code>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
