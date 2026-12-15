import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const source = (relativePath: string) =>
  fs.readFileSync(path.resolve(relativePath), 'utf8');

test('authenticated console stays behind the lazy boot route', () => {
  const app = source('web/src/App.tsx');
  assert.doesNotMatch(app, /import\s+\{\s*ConsoleView\s*\}\s+from\s+'\.\/views\/ConsoleView'/);
  assert.match(
    app,
    /const ConsoleView = lazy\(\(\) =>\s*import\('\.\/views\/ConsoleView'\)/,
  );
  assert.match(
    app,
    /<Suspense fallback=\{<RouteFallback \/>\}>[\s\S]*?<ConsoleView/,
  );
});

test('PM modal implementations stay behind event-driven lazy routes', () => {
  const layer = source('web/src/views/console/PmConsoleLayer.tsx');
  assert.doesNotMatch(
    layer,
    /import\s+\{[^}]+\}\s+from\s+'\.\.\/plan\/(?:ChatCollectionModal|IssueDetailPane|IssueIntakeModal|IssueStartWorkModal|PromoteToGitHubDialog)'/,
  );
  for (const name of [
    'ChatCollectionModal',
    'IssueDetailPane',
    'IssueIntakeModal',
    'IssueStartWorkModal',
    'PromoteToGitHubDialog',
  ]) {
    assert.match(
      layer,
      new RegExp(
        `const ${name} = React\\.lazy\\(\\(\\) =>\\s*import\\('\\.\\./plan/${name}'\\)`,
      ),
    );
  }
});
