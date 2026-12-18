import type { MessageKey } from '../../i18n/types';

export type TourPlacement = 'right' | 'bottom' | 'left' | 'top';

export interface SpotlightTourStep {
  id: string;
  /** CSS selector list tried in order; first visible match is highlighted. */
  selectors: readonly string[];
  titleKey: MessageKey;
  descKey: MessageKey;
  placement: TourPlacement;
}

export const SPOTLIGHT_TOUR_STEPS: readonly SpotlightTourStep[] = Object.freeze([
  {
    id: 'activityBar',
    selectors: ['.activity-bar'],
    titleKey: 'onboarding.tour.step.activityBar.title',
    descKey: 'onboarding.tour.step.activityBar.desc',
    placement: 'right',
  },
  {
    id: 'rail',
    selectors: ['.rail:not(.rail--drawer)'],
    titleKey: 'onboarding.tour.step.rail.title',
    descKey: 'onboarding.tour.step.rail.desc',
    placement: 'right',
  },
  {
    id: 'tabs',
    selectors: ['.workspace-header__tabs', '.workspace-tabs'],
    titleKey: 'onboarding.tour.step.tabs.title',
    descKey: 'onboarding.tour.step.tabs.desc',
    placement: 'bottom',
  },
  {
    id: 'commandPalette',
    selectors: ['[data-testid="global-command-trigger"]'],
    titleKey: 'onboarding.tour.step.commandPalette.title',
    descKey: 'onboarding.tour.step.commandPalette.desc',
    placement: 'bottom',
  },
  {
    id: 'inspector',
    selectors: ['.inspector-switch'],
    titleKey: 'onboarding.tour.step.inspector.title',
    descKey: 'onboarding.tour.step.inspector.desc',
    placement: 'bottom',
  },
  {
    id: 'footer',
    selectors: ['.activity-bar__footer'],
    titleKey: 'onboarding.tour.step.footer.title',
    descKey: 'onboarding.tour.step.footer.desc',
    placement: 'right',
  },
]);
