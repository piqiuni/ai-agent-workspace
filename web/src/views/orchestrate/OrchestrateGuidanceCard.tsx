import { useState } from 'react';
import {
  Activity,
  ChevronDown,
  ChevronUp,
  Compass,
  GitPullRequest,
  MessageSquare,
  Sparkles,
} from 'lucide-react';
import type { PluginWorkflowPreset } from '../../lib/api';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';

export const ORCHESTRATE_GUIDANCE_STORAGE_KEY = 'sovrel.orchestrate.guidance.collapsed';

function readGuidanceCollapsed(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return true;
    const saved = window.localStorage.getItem(ORCHESTRATE_GUIDANCE_STORAGE_KEY);
    return saved === null ? true : saved === '1';
  } catch {
    return true;
  }
}

function writeGuidanceCollapsed(collapsed: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(ORCHESTRATE_GUIDANCE_STORAGE_KEY, collapsed ? '1' : '0');
  } catch {
    /* ignore storage errors */
  }
}

export interface OrchestrateStarterTemplate {
  id: 'cross-host-health' | 'batch-pr-audit';
  preset: PluginWorkflowPreset;
}

export function buildOrchestrateStarterTemplates(
  t: (key: MessageKey) => string,
): readonly OrchestrateStarterTemplate[] {
  return [
    {
      id: 'cross-host-health',
      preset: {
        id: 'starter-cross-host-health',
        title: t('shell.orchestrate.starter.healthTitle'),
        description: t('shell.orchestrate.starter.healthDesc'),
        role: t('shell.orchestrate.starter.healthRole'),
        instructions: t('shell.orchestrate.starter.healthInstructions'),
        suggestedChecks: [
          t('shell.orchestrate.starter.healthCheck1'),
          t('shell.orchestrate.starter.healthCheck2'),
          t('shell.orchestrate.starter.healthCheck3'),
        ],
      },
    },
    {
      id: 'batch-pr-audit',
      preset: {
        id: 'starter-batch-pr-audit',
        title: t('shell.orchestrate.starter.prAuditTitle'),
        description: t('shell.orchestrate.starter.prAuditDesc'),
        role: t('shell.orchestrate.starter.prAuditRole'),
        instructions: t('shell.orchestrate.starter.prAuditInstructions'),
        suggestedChecks: [
          t('shell.orchestrate.starter.prAuditCheck1'),
          t('shell.orchestrate.starter.prAuditCheck2'),
          t('shell.orchestrate.starter.prAuditCheck3'),
        ],
      },
    },
  ];
}

export interface OrchestrateGuidanceCardProps {
  onApplyTemplate: (preset: PluginWorkflowPreset) => void;
  onOpenChatDelegation: () => void;
}

/**
 * Calm top-of-page positioning banner and one-click starter templates for
 * Orchestrate Center. Starter templates only prefill the delegation compose
 * dialog for human review and never auto-dispatch.
 */
export function OrchestrateGuidanceCard({
  onApplyTemplate,
  onOpenChatDelegation,
}: OrchestrateGuidanceCardProps) {
  const { t } = useT();
  const [collapsed, setCollapsed] = useState<boolean>(readGuidanceCollapsed);
  const templates = buildOrchestrateStarterTemplates(t);

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      writeGuidanceCollapsed(next);
      return next;
    });
  };

  return (
    <section
      className={`canvas-card orchestrate-guidance${collapsed ? ' is-collapsed' : ''}`}
      aria-label={t('shell.orchestrate.guidance.title')}
      data-testid="orchestrate-guidance-banner"
      data-collapsed={collapsed ? 'true' : 'false'}
    >
      <div className="orchestrate-guidance__head">
        <span className="orchestrate-guidance__icon" aria-hidden="true">
          <Compass size={15} />
        </span>
        <div className="orchestrate-guidance__copy">
          <h3 className="orchestrate-guidance__title">
            {t('shell.orchestrate.guidance.title')}
          </h3>
          {collapsed ? null : (
            <p className="orchestrate-guidance__body">
              {t('shell.orchestrate.guidance.body')}
            </p>
          )}
        </div>
        <button
          type="button"
          className="button button--small button--ghost orchestrate-guidance__toggle"
          aria-expanded={!collapsed}
          data-testid="orchestrate-guidance-toggle"
          onClick={toggleCollapsed}
        >
          {collapsed ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronUp size={13} aria-hidden="true" />}
          <span>
            {collapsed
              ? t('shell.orchestrate.guidance.expand')
              : t('shell.orchestrate.guidance.collapse')}
          </span>
        </button>
      </div>

      {collapsed ? null : (
      <div
        className="orchestrate-guidance__templates"
        role="group"
        aria-label={t('shell.orchestrate.guidance.templatesLabel')}
        data-testid="orchestrate-starter-templates"
      >
        {templates.map(({ id, preset }) => {
          const Icon = id === 'cross-host-health' ? Activity : GitPullRequest;
          return (
            <article
              key={id}
              className="orchestrate-starter-card"
              data-orchestrate-starter={id}
            >
              <div className="orchestrate-starter-card__head">
                <Icon size={14} aria-hidden="true" className="orchestrate-starter-card__icon" />
                <span className="orchestrate-starter-card__title">{preset.title}</span>
              </div>
              <p className="orchestrate-starter-card__desc">{preset.description}</p>
              <div className="orchestrate-starter-card__foot">
                <button
                  type="button"
                  className="button button--small button--ghost"
                  data-orchestrate-starter-action={id}
                  onClick={() => onApplyTemplate(preset)}
                >
                  <Sparkles size={12} aria-hidden="true" />
                  <span>{t('shell.orchestrate.starter.useTemplate')}</span>
                </button>
              </div>
            </article>
          );
        })}

        <article
          className="orchestrate-starter-card orchestrate-starter-card--chat"
          data-orchestrate-starter="interactive-chat"
        >
          <div className="orchestrate-starter-card__head">
            <MessageSquare size={14} aria-hidden="true" className="orchestrate-starter-card__icon" />
            <span className="orchestrate-starter-card__title">
              {t('shell.orchestrate.starter.chatTitle')}
            </span>
          </div>
          <p className="orchestrate-starter-card__desc">
            {t('shell.orchestrate.starter.chatDesc')}
          </p>
          <div className="orchestrate-starter-card__foot">
            <button
              type="button"
              className="button button--small button--ghost"
              data-orchestrate-starter-action="interactive-chat"
              onClick={onOpenChatDelegation}
            >
              <MessageSquare size={12} aria-hidden="true" />
              <span>{t('shell.orchestrate.starter.openChat')}</span>
            </button>
          </div>
        </article>
      </div>
      )}
    </section>
  );
}
