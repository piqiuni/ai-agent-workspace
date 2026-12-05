import type { Catalog } from '../../types';
import { account } from './account';
import { auth } from './auth';
import { common } from './common';
import { composer } from './composer';
import { console } from './console';
import { dialogs } from './dialogs';
import { mcpSkills } from './mcpSkills';
import { onboarding } from './onboarding';
import { rail } from './rail';
import { sessionRelations } from './sessionRelations';
import { settings } from './settings';
import { shell } from './shell';
import { swarm } from './swarm';
import { usage } from './usage';
import { vault } from './vault';
import { workspace } from './workspace';
import { wp11Sync } from './wp11Sync';

export const enUS: Catalog = {
  ...common,
  ...composer,
  ...console,
  ...dialogs,
  ...onboarding,
  ...account,
  ...auth,
  ...rail,
  ...sessionRelations,
  ...shell,
  ...swarm,
  ...usage,
  ...vault,
  ...workspace,
  ...wp11Sync,
  ...settings,
  ...mcpSkills,
};

export default enUS;
