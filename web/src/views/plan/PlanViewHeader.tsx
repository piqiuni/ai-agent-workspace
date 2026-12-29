import { ArrowRight, ClipboardList, FileText, Kanban, Layers, PanelsTopLeft, Target } from 'lucide-react';
import { ActivityCanvasHead } from '../../components/ActivityCanvasHead';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';
import type { PlanSubTab } from './PlanView';

export interface PlanViewHeaderProps {
  tab: PlanSubTab;
  showTabs: boolean;
  onSelectTab: (tab: PlanSubTab) => void;
  onOpenOrchestrate: () => void;
}

export function PlanViewHeader({
  tab,
  showTabs,
  onSelectTab,
  onOpenOrchestrate,
}: PlanViewHeaderProps) {
  const { t } = useT();
  return (
    <header className="plan-header">
      <ActivityCanvasHead
        icon={<ClipboardList size={16} />}
        title={t('pm.title')}
        description={t('pm.flow.subtitle')}
        flowIndicator={
          <span className="plan-orch-flow" data-testid="plan-orch-flow">
            <span className="plan-orch-flow__step is-current">{t('pm.flow.stepPlan')}</span>
            <ArrowRight size={11} className="plan-orch-flow__arrow" aria-hidden="true" />
            <span className="plan-orch-flow__step">{t('pm.flow.stepOrchestrate')}</span>
          </span>
        }
        actions={
          <button
            type="button"
            className="button button--small button--ghost"
            data-testid="plan-nav-orchestrate-btn"
            onClick={onOpenOrchestrate}
          >
            <span>{t('pm.flow.goOrchestrate')}</span>
            <ArrowRight size={12} aria-hidden="true" />
          </button>
        }
      />

      {showTabs ? (
        <nav className="plan-subtabs" role="tablist" aria-label={t('pm.title')}>
          <button type="button" role="tab" aria-selected={tab === 'layout'}
            className={`plan-subtab${tab === 'layout' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="layout" onClick={() => onSelectTab('layout')}>
            <PanelsTopLeft size={13} /><span>{t('pm.layout.title')}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'tasks'}
            className={`plan-subtab${tab === 'tasks' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="tasks" onClick={() => onSelectTab('tasks')}>
            <ClipboardList size={13} /><span>{t('pm.tasks.title')}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'reviews'}
            className={`plan-subtab${tab === 'reviews' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="reviews" onClick={() => onSelectTab('reviews')}>
            <FileText size={13} /><span>{t('pm.reviews.title')}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'artifacts'}
            className={`plan-subtab${tab === 'artifacts' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="artifacts" onClick={() => onSelectTab('artifacts')}>
            <FileText size={13} /><span>{t('pm.artifacts.title')}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'okr'}
            className={`plan-subtab${tab === 'okr' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="okr" title={t('pm.okr.title')} onClick={() => onSelectTab('okr')}>
            <Target size={13} /><span>{t('pm.okr.tab')}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'overview'}
            className={`plan-subtab${tab === 'overview' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="overview" onClick={() => onSelectTab('overview')}>
            <ClipboardList size={13} /><span>{t('pm.tabs.overview')}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'board'}
            className={`plan-subtab${tab === 'board' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="board" onClick={() => onSelectTab('board')}>
            <Kanban size={13} aria-hidden="true" /><span>{t('pm.tabs.board')}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'phases'}
            className={`plan-subtab${tab === 'phases' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="phases" onClick={() => onSelectTab('phases')}>
            <Layers size={13} aria-hidden="true" /><span>{t('pm.tabs.phases')}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'docs'}
            className={`plan-subtab${tab === 'docs' ? ' plan-subtab--active' : ''}`}
            data-plan-tab="docs" onClick={() => onSelectTab('docs')}>
            <FileText size={13} aria-hidden="true" /><span>{t('pm.tabs.docs')}</span>
          </button>
        </nav>
      ) : null}
    </header>
  );
}
