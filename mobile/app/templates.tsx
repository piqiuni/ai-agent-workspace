import { useRouter } from 'expo-router';
import { TemplateCatalogView } from '../src/features/templates/TemplateCatalogView';
import { useGatewayTemplates } from '../src/features/templates/useGatewayTemplates';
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
  const demo = demoRuntime.useDemoTemplates(demoEnabled, scenarioId);
  const real = useGatewayTemplates(source, !demoEnabled);
  const { saveDraft } = useOfflineData();
  const workspaceId = demoEnabled
    ? demoRuntime.createComposeCatalog()?.workspaces[0]?.id
    : undefined;
  const draftId = `compose:cli:${workspaceId ?? 'default'}:cli-session`;

  const insertDraft = async (templateId: string, prompt: string): Promise<void> => {
    const selectedPrompt = demoEnabled
      ? (demo.controller?.selectForDraft(templateId) ?? prompt)
      : real.kind === 'view'
        ? real.selectForDraft(templateId)
        : null;
    if (!selectedPrompt || !selectedPrompt.trim()) throw new Error('template_not_ready');
    await saveDraft({
      draftId,
      target: workspaceId
        ? { kind: 'workspace', id: workspaceId }
        : { kind: 'new-conversation' },
      body: selectedPrompt,
    });
  };

  if (demoEnabled) {
    return (
      <TemplateCatalogView
        state={demo.state}
        onRefresh={demo.refresh}
        onInsertDraft={insertDraft}
        backAction={{ label: copy.common.back, onPress: () => router.back() }}
      />
    );
  }

  if (real.kind === 'unavailable') {
    return (
      <ProductionEntryState
        condition={real.condition}
        title={copy.templates.title}
        subtitle={copy.templates.subtitle}
        onReconnect={() => router.push('/connect')}
        onBack={() => router.back()}
      />
    );
  }

  return (
    <TemplateCatalogView
      state={real.state}
      onRefresh={real.refresh}
      onInsertDraft={insertDraft}
      backAction={{ label: copy.common.back, onPress: () => router.back() }}
    />
  );
}
