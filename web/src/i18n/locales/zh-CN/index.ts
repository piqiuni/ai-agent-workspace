import { auth } from './auth';
import { common } from './common';
import { composer } from './composer';
import { console } from './console';
import { dialogs } from './dialogs';
import { rail } from './rail';
import { sessionRelations } from './sessionRelations';
import { settings } from './settings';
import { workspace } from './workspace';

export const zhCN = {
  ...common,
  ...composer,
  ...console,
  ...dialogs,
  ...auth,
  ...rail,
  ...sessionRelations,
  ...workspace,
  ...settings,
} as const;

export default zhCN;
