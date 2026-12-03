import type { Catalog } from '../../types';
import { auth } from './auth';
import { common } from './common';
import { composer } from './composer';
import { console } from './console';
import { rail } from './rail';
import { settings } from './settings';
import { workspace } from './workspace';

export const enUSBase: Partial<Catalog> = {
  ...common,
  ...composer,
  ...console,
  ...auth,
  ...rail,
  ...workspace,
  ...settings,
};
