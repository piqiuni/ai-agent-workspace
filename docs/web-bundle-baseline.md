# Web bundle baseline

## Why this exists

The v0.1.69 post-release audit found that the production entry chunk contained
the authenticated ConsoleView plus PM dialog implementations. Vite reported:

```text
dist/assets/index-*.js  1,118.62 kB | gzip: 314.04 kB
(!) Some chunks are larger than 500 kB after minification.
```

This was not visible in unit tests because the affected modules are valid but
statically reachable from `App.tsx`.

## Change under test

- `ConsoleView` is loaded through `React.lazy` only after authentication.
- `PmConsoleLayer` keeps its global PM event listeners in the entry surface.
- Its five modal implementations (`ChatCollectionModal`, `IssueDetailPane`,
  `IssueIntakeModal`, `IssueStartWorkModal`, `PromoteToGitHubDialog`) load
  through event-driven `React.lazy` boundaries.
- `web/test/bundle-splitting.test.ts` rejects a regression back to static
  imports.

## Measured result

Same Windows workspace, `npm run build`, Vite 6.4.6:

| Output | Before | After |
| --- | ---: | ---: |
| Entry JS | 1,118.62 kB | 313.67 kB |
| Entry gzip | 314.04 kB | 88.24 kB |
| Vite >500 kB warning | Present | Absent |
| ConsoleView chunk | merged into entry | 476.69 kB |

The entry reduction is 72.0% minified and 71.9% gzip. PM modal chunks are now
6.40-16.57 kB each and are requested only when their event opens the dialog.

## Re-measure

```powershell
npm run build
Get-ChildItem -LiteralPath web\dist\assets -File |
  Where-Object { $_.Name -match '^(index|ConsoleView)-.*\.js$' } |
  Sort-Object Length -Descending |
  Select-Object Name,Length
```

Do not raise `build.chunkSizeWarningLimit` to hide a regression. The entry must
stay below 500 kB, and ConsoleView must remain a separate authenticated chunk.

## Verification

- `npm test`: 1802 passed, 0 failed, 0 skipped across 338 files.
- `npm run typecheck`, `npm run check:lines`, and `npm run check:i18n`: passed.
- `web/test/bundle-splitting.test.ts`: rejects static ConsoleView and PM modal
  imports.
- `web/test/pm-console-layer-browser.test.ts`: dispatches the PM intake event,
  waits for the lazily loaded dialog, and checks 390 px and 1440 px overflow.
- `npm run smoke:workspace-tabs`: authenticated console, three tabs, reload
  restore, terminal cleanup, and worktree controls passed.
- `npm run smoke:quick-compose`: temporary mode, resize, capability rejection,
  slash guard, personal input reuse, and desktop/mobile layouts passed.
