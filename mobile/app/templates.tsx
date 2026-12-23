import { useRouter } from 'expo-router';
import { TemplateCatalogView } from '../src/features/templates/TemplateCatalogView';
import { useOfflineData } from '../src/features/drafts/OfflineDataProvider';
import { useAppShell } from '../src/state/AppShellContext';
import { ProductionEntryState } from '../src/components/ProductionEntryState';
import { useGatewaySource } from '../src/features/connect';
import { classifyProductionEntryCondition } from '../src/features/connect/productionEntryMatrix';
import { demoRuntime } from '@sovrel-mobile-demo/runtime';

export default function TemplatesRoute() {
  const router = useRouter();
  const { copy, scenarioId, demoPreviewAvailable } = useAppShell();
  const source = useGatewaySource();
  const condition = classifyProductionEntryCondition(source, demoPreviewAvailable);
  const demoEnabled = condition === 'demo';
  const { state, controller, refresh } = demoRuntime.useDemoTemplates(
    demoEnabled,
    scenarioId,
  );
  const { saveDraft } = useOfflineData();
  const workspaceId = demoEnabled
    ? demoRuntime.createComposeCatalog()?.workspaces[0]?.id
    : undefined;
  const draftId = `compose:cli:${workspaceId ?? 'default'}:cli-session`;

  const insertDraft = async (templateId: string, prompt: string): Promise<void> => {
    const selectedPrompt = controller?.selectForDraft(templateId) ?? prompt;
    if (!selectedPrompt.trim()) throw new Error('template_not_ready');
    await saveDraft({
      draftId,
      target: workspaceId
        ? { kind: 'workspace', id: workspaceId }
        : { kind: 'new-conversation' },
      body: selectedPrompt,
    });
  };

  if (!demoEnabled) {
    return (
      <ProductionEntryState
        condition={condition}
        title={copy.templates.title}
        subtitle={copy.templates.subtitle}
        trackingIssue="#414"
        onReconnect={() => router.push('/connect')}
        onBack={() => router.back()}
      />
    );
  }

  return (
    <TemplateCatalogView
      state={state}
      onRefresh={refresh}
      onInsertDraft={insertDraft}
      backAction={{ label: copy.common.back, onPress: () => router.back() }}
    />
  );
}
