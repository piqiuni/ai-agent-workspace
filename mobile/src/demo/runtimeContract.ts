import type { AssistantOption, ScenarioId, SessionSummary } from '../domain/types';
import type { ArtifactGatewayClient } from '../features/artifacts/types';
import type { ComposerController } from '../features/composer/composerController';
import type { ComposerState } from '../features/composer/types';
import type { InboxGatewayClient } from '../features/inbox/types';
import type { MobileModelGatewayClient } from '../features/models/types';
import type { RunsGatewayClient, RunsTaskItem } from '../features/runs/types';
import type { ReadyGatewaySource } from '../features/session/gatewaySource';
import type { GatewayIdentity } from '../features/work/gatewayIdentity';
import type {
  MobilePreferences,
  MobileSettingsState,
  MobileSettingsUpdateResult,
} from '../features/settings/types';
import type { MobileSettingsController } from '../features/settings/settingsController';
import type { MobileTemplateController } from '../features/templates/templateController';
import type { MobileTemplateState } from '../features/templates/types';
import type {
  MobileUsageController,
} from '../features/usage/usageController';
import type {
  MobileUsageRange,
  MobileUsageState,
} from '../features/usage/types';

export interface DemoComposeWorkspace {
  readonly id: string;
  readonly label: string;
}

export interface DemoComposeCatalog {
  readonly workspaces: readonly DemoComposeWorkspace[];
  readonly assistants: readonly AssistantOption[];
}

export interface DemoRunsSource {
  readonly identity: GatewayIdentity;
  readonly runs: RunsGatewayClient;
  readonly artifactsForTask: ((task: RunsTaskItem) => ArtifactGatewayClient) | null;
}

export interface DemoComposerHookResult {
  readonly state: ComposerState;
  readonly controller: ComposerController | null;
}

export interface DemoUsageHookResult {
  readonly state: MobileUsageState;
  readonly controller: MobileUsageController | null;
  reload: (range?: MobileUsageRange) => Promise<void>;
}

export interface DemoTemplatesHookResult {
  readonly state: MobileTemplateState;
  readonly controller: MobileTemplateController | null;
  refresh: () => Promise<void>;
}

export interface DemoSettingsHookResult {
  readonly state: MobileSettingsState;
  readonly controller: MobileSettingsController | null;
  update: (patch: unknown) => Promise<MobileSettingsUpdateResult>;
  reset: () => Promise<MobileSettingsUpdateResult>;
  reload: () => Promise<void>;
}

export interface DemoSettingsSeed {
  readonly theme: MobilePreferences['theme'];
  readonly language: MobilePreferences['language'];
}

export interface DemoRuntime {
  createGatewaySource(scenarioId: ScenarioId): ReadyGatewaySource | null;
  createRunsSource(scenarioId: ScenarioId): DemoRunsSource | null;
  createInboxGateway(scenarioId: ScenarioId): InboxGatewayClient | null;
  createDirectAssistantClient(): MobileModelGatewayClient | null;
  createComposeCatalog(): DemoComposeCatalog | null;
  useDemoComposer(
    enabled: boolean,
    session: SessionSummary | null,
    scenarioId: ScenarioId,
  ): DemoComposerHookResult;
  useDemoUsage(
    enabled: boolean,
    scenarioId: ScenarioId,
    initialRange?: MobileUsageRange,
  ): DemoUsageHookResult;
  useDemoTemplates(
    enabled: boolean,
    scenarioId: ScenarioId,
  ): DemoTemplatesHookResult;
  useDemoSettings(
    enabled: boolean,
    initial?: DemoSettingsSeed,
  ): DemoSettingsHookResult;
}
