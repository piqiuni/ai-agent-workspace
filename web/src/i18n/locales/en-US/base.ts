import type { Catalog } from '../../types';
import { auth } from './auth';
import { common } from './common';
import { composer } from './composer';
import { console } from './console';
import { git } from './git';
import { onboarding } from './onboarding';
import { rail } from './rail';
import { shell } from './shell';
import { swarm } from './swarm';
import { workspace } from './workspace';

export const enUSBase: Partial<Catalog> = {
  ...common,
  ...composer,
  ...console,
  ...git,
  ...onboarding,
  ...auth,
  ...rail,
  ...shell,
  ...swarm,
  ...workspace,
};
