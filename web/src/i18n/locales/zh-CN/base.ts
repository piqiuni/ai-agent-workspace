import type { Catalog } from '../../types';
import { auth } from './auth';
import { checkpoints } from './checkpoints';
import { common } from './common';
import { composer } from './composer';
import { console } from './console';
import { git } from './git';
import { onboarding } from './onboarding';
import { rail } from './rail';
import { shell } from './shell';
import { models } from './models';
import { swarm } from './swarm';
import { workspace } from './workspace';

export const zhCNBase: Partial<Catalog> = {
  ...common,
  ...checkpoints,
  ...composer,
  ...console,
  ...git,
  ...onboarding,
  ...auth,
  ...rail,
  ...shell,
  ...models,
  ...swarm,
  ...workspace,
};
