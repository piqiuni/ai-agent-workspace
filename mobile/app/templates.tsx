import { useRouter } from 'expo-router';
import { demoData } from '../src/fixtures/demoData';
import { TemplateCatalogView } from '../src/features/templates/TemplateCatalogView';
import { useFixtureTemplates } from '../src/features/templates/useFixtureTemplates';
import { useOfflineData } from '../src/features/drafts/OfflineDataProvider';
import { useAppShell } from '../src/state/AppShellContext';

export default function TemplatesRoute() {
  const router = useRouter();
  const { copy, scenarioId } = useAppShell();
  const { state, controller, refresh } = useFixtureTemplates(scenarioId);
  const { saveDraft } = useOfflineData();
  const workspace = demoData.hosts[0]?.workspaces[0];
  const draftId = `compose:cli:${workspace?.id ?? 'default'}:cli-session`;

  const insertDraft = async (templateId: string, prompt: string): Promise<void> => {
    const selectedPrompt = controller?.selectForDraft(templateId) ?? prompt;
    if (!selectedPrompt.trim()) throw new Error('template_not_ready');
    await saveDraft({
      draftId,
      target: workspace
        ? { kind: 'workspace', id: workspace.id }
        : { kind: 'new-conversation' },
      body: selectedPrompt,
    });
  };

  return (
    <TemplateCatalogView
      state={state}
      onRefresh={refresh}
      onInsertDraft={insertDraft}
      backAction={{ label: copy.common.back, onPress: () => router.back() }}
    />
  );
}
