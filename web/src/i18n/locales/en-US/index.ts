import type { Catalog } from '../../types';
import { account } from './account';
import { auth } from './auth';
import { checkpoints } from './checkpoints';
import { common } from './common';
import { composer } from './composer';
import { console } from './console';
import { dialogs } from './dialogs';
import { dialogsSecondary } from './dialogsSecondary';
import { git } from './git';
import { mcpSkills } from './mcpSkills';
import { onboarding } from './onboarding';
import { rail } from './rail';
import { sessionRelations } from './sessionRelations';
import { settings } from './settings';
import { settingsExtras } from './settingsExtras';
import { shell } from './shell';
import { imageStudio } from './imageStudio';
import { meetings } from './meetings';
import { models } from './models';
import { swarm } from './swarm';
import { usage } from './usage';
import { vault } from './vault';
import { workspace } from './workspace';
import { quickWindow } from './quickWindow';
import { pm } from './pm';
import { reviews } from './reviews';
import { artifactEn } from '../../artifactCatalogs';
import { wp11Sync } from './wp11Sync';

export const enUS: Catalog = {
  ...common,
  ...checkpoints,
  ...composer,
  ...console,
  ...dialogs,
  ...dialogsSecondary,
  ...git,
  ...onboarding,
  ...account,
  ...auth,
  ...rail,
  ...sessionRelations,
  ...shell,
  ...imageStudio,
  ...meetings,
  ...models,
  ...swarm,
  ...usage,
  ...vault,
  ...workspace,
  ...quickWindow,
  ...pm,
  ...reviews,
  ...artifactEn,
  ...wp11Sync,
  ...settings,
  ...settingsExtras,
  ...mcpSkills,
};

export default enUS;
