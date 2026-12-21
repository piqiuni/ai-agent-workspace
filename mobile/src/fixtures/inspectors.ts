export interface InspectedFile {
  path: string;
  change: 'added' | 'modified';
  additions: number;
  deletions: number;
}

export const fixtureChanges: readonly InspectedFile[] = [
  {
    path: 'mobile/app/(tabs)/index.tsx',
    change: 'added',
    additions: 104,
    deletions: 0,
  },
  {
    path: 'mobile/src/components/WorkspaceTree.tsx',
    change: 'added',
    additions: 186,
    deletions: 0,
  },
  {
    path: 'mobile/src/domain/viewModels.ts',
    change: 'added',
    additions: 145,
    deletions: 0,
  },
];

export const fixtureTerminalLines: readonly string[] = [
  '$ npm run typecheck',
  'tsc --noEmit',
  '',
  'Read-only preview: no terminal is attached to this session.',
];

export const fixtureOrchestration = {
  label: 'Single focused session',
  summary: 'No child agents are attached in the simulated shell.',
} as const;
