import { useEffect, useRef, useState } from 'react';
import { Puzzle, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { useT } from '../../../i18n/store';
import '../../../i18n/projectExtensionsCatalogs';
import { pluginsApi } from '../../../lib/api/plugins';
import { projectExtensionsApi } from '../../../lib/api/projectExtensions';
import { pluginEcosystemStore, usePluginEcosystem } from '../../../lib/pluginContributions';
import { isPluginEnabled } from '../../../lib/pluginPrefs';
import { projectExtensionRegistry, type ProjectExtensionsResponse } from '../../../lib/projectExtensionRegistry';
import type { PluginProjectQuickAction } from '../../../../../server/src/plugins/types';
import { requiredProjectPermissions } from '../../../../../server/src/plugins/projectAccess';
import { ProjectContextPage } from './ProjectContextPage';

export interface ProjectExtensionsProps {
  userId: string;
  projectId: string;
  onNavigate?: (action: PluginProjectQuickAction) => void;
  slotOnly?: boolean;
  slot?: 'project-overview' | 'task-detail' | 'artifact-detail';
}

export default function ProjectExtensions(props: ProjectExtensionsProps) {
  return <ScopedProjectExtensions key={JSON.stringify([props.userId, props.projectId])} {...props} />;
}

function ScopedProjectExtensions({
  userId, projectId, onNavigate, slotOnly = false, slot = 'project-overview',
}: ProjectExtensionsProps) {
  const { t } = useT();
  const ecosystem = usePluginEcosystem();
  const [data, setData] = useState<ProjectExtensionsResponse | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ id: string; action: 'disable' | 'uninstall' } | null>(null);
  const scope = `${userId}:${projectId}`;
  const currentScope = useRef(scope);
  currentScope.current = scope;
  useEffect(() => { pluginEcosystemStore.syncUser(userId); }, [userId]);
  useEffect(() => {
    let active = true;
    setData(null); setError(''); setLoading(true); setPreview(null); setBusy(false);
    if (!projectId) { setLoading(false); return; }
    void projectExtensionsApi.list(projectId).then(value => {
      if (value?.projectId !== projectId || !Array.isArray(value.plugins) ||
          !Array.isArray(value.grants) || !Array.isArray(value.manifests)) {
        throw new Error(t('pm.extensions.error'));
      }
      if (active) setData(value);
    }).catch(() => { if (active) setError(t('pm.extensions.error')); })
      .finally(() => { if (active) setLoading(false); });
    const refresh = () => { if (active) setRevision(value => value + 1); };
    const invalidate = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== scope) return;
      setData(null);
      refresh();
    };
    const channel = typeof BroadcastChannel === 'undefined'
      ? null : new BroadcastChannel('project-extensions');
    if (channel) channel.onmessage = event => {
      if (event.data === scope) { setData(null); refresh(); }
    };
    window.addEventListener('focus', refresh);
    window.addEventListener('project-extensions-changed', invalidate);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
      window.removeEventListener('project-extensions-changed', invalidate);
      channel?.close();
    };
  }, [projectId, userId, revision, t, scope]);
  const prefs = ecosystem.userId === userId ? ecosystem.enabledPrefs : {};
  const registry = data && ecosystem.userId === userId
    ? projectExtensionRegistry(data, projectId, prefs) : null;
  const perform = async (operation: () => Promise<unknown>) => {
    const operationScope = scope;
    setBusy(true); setError('');
    // Hide projections while authorization may be changing.
    setData(null);
    try {
      await operation();
      if (currentScope.current === operationScope) setPreview(null);
    } catch (cause) {
      if (currentScope.current === operationScope) {
        setError(cause instanceof Error ? cause.message : t('pm.extensions.error'));
      }
    } finally {
      window.dispatchEvent(new CustomEvent('project-extensions-changed', { detail: operationScope }));
      if (typeof BroadcastChannel !== 'undefined') {
        const channel = new BroadcastChannel('project-extensions');
        channel.postMessage(operationScope);
        channel.close();
      }
      if (currentScope.current === operationScope) {
        setBusy(false); setRevision(value => value + 1);
      }
    }
  };
  const navigate = async (contributionId: string) => {
    await perform(async () => {
      const current = await projectExtensionsApi.list(projectId);
      const state = pluginEcosystemStore.getSnapshot();
      if (state.userId !== userId || currentScope.current !== scope) return;
      const action = projectExtensionRegistry(current, projectId, state.enabledPrefs)
        .quickActions.find(entry => entry.contributionId === contributionId);
      if (action) onNavigate?.(action.action);
    });
  };
  if (slotOnly) {
    const pages = registry?.projectPages.filter(page => page.slot === slot) ?? [];
    const fields = slot === 'task-detail' ? registry?.taskFields ?? [] : [];
    const artifactTypes = slot === 'artifact-detail' ? registry?.artifactTypes ?? [] : [];
    if (!pages.length && !fields.length && !artifactTypes.length) return null;
    return <section className="project-extensions" aria-label={t('pm.extensions.slot')}>
      {pages.map(page => page.view ? <ProjectContextPage key={page.contributionId}
        page={page} projectId={projectId} /> : <article key={page.contributionId}>
        <h3>{page.title}</h3><p>{page.description}</p>
      </article>)}
      {fields.map(field => <article key={field.contributionId}>
        <h4>{field.label}</h4><p>{field.description}</p><code>{field.contributionId}</code>
      </article>)}
      {artifactTypes.map(type => <article key={type.contributionId}>
        <h4>{type.title}</h4><p>{type.description}</p><code>{type.contributionId}</code>
      </article>)}
    </section>;
  }
  return <section className="project-extensions" data-testid="project-extensions">
    <header><h3><Puzzle size={16} />{t('pm.extensions.title')}</h3>
      <button type="button" disabled={loading || busy} onClick={() => setRevision(value => value + 1)}>
        <RefreshCw size={14} />{t('pm.extensions.refresh')}
      </button>
    </header>
    {loading ? <p role="status">{t('pm.extensions.loading')}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
    {!loading && registry && !registry.decisions.length ? <p>{t('pm.extensions.empty')}</p> : null}
    {registry?.decisions.map(({ plugin, available }) => {
      const permissions = requiredProjectPermissions(plugin);
      const grant = data?.grants.find(entry => entry.pluginId === plugin.id && entry.status === 'active');
      const digest = data?.manifests.find(entry => entry.pluginId === plugin.id)?.digest;
      return <article key={plugin.id} data-plugin-id={plugin.id}>
        <h4>{plugin.displayName} <small>{plugin.version}</small></h4>
        <p>{plugin.description}</p>
        <label><input type="checkbox" checked={isPluginEnabled(prefs, plugin.id)} disabled={busy}
          onChange={event => {
            if (event.target.checked) pluginEcosystemStore.togglePlugin(plugin.id, true);
            else setPreview({ id: plugin.id, action: 'disable' });
          }} />{t('pm.extensions.global')}</label>
        <p>{t(available ? 'pm.extensions.available' : 'pm.extensions.unavailable')}</p>
        {grant && grant.manifestDigest !== digest ? <p role="status">{t('pm.extensions.stale')}</p> : null}
        <dl><dt>{t('pm.extensions.permissions')}</dt><dd>{permissions.join(', ') || '-'}</dd>
          <dt>{t('pm.extensions.pages')}</dt><dd>{plugin.projectPages.map(entry => entry.title).join(', ') || '-'}</dd>
          <dt>{t('pm.extensions.fields')}</dt><dd>{plugin.taskFields.map(entry => `${entry.label} (${entry.contributionId})`).join(', ') || '-'}</dd>
          <dt>{t('pm.extensions.artifacts')}</dt><dd>{plugin.artifactTypes.map(entry => entry.title).join(', ') || '-'}</dd>
        </dl>
        {grant ? <button type="button" disabled={busy} onClick={() => void perform(() =>
          projectExtensionsApi.revoke(projectId, grant.grantId, grant.revision, crypto.randomUUID()))}>
          <ShieldCheck size={14} />{t('pm.extensions.revoke')}</button> :
          <button type="button" disabled={busy || !digest || !permissions.length}
            onClick={() => void perform(() => projectExtensionsApi.grant(projectId, {
              pluginId: plugin.id, permissions,
              manifestDigest: digest!, operationId: crypto.randomUUID(),
            }))}><ShieldCheck size={14} />{t('pm.extensions.grant')}</button>}
        <button type="button" disabled={busy}
          onClick={() => setPreview({ id: plugin.id, action: 'uninstall' })}>
          <Trash2 size={14} />{t('pm.extensions.uninstall')}</button>
      </article>;
    })}
    {registry?.quickActions.map(action => <button type="button" key={action.contributionId}
      disabled={busy} onClick={() => void navigate(action.contributionId)}>{action.label}</button>)}
    {preview ? <div className="project-extensions__preview" role="region">
      <h4>{t('pm.extensions.preview')}</h4><p>{preview.id}</p>
      <p>{t('pm.extensions.retained')}</p>
      <button type="button" disabled={busy} onClick={() => setPreview(null)}>{t('pm.extensions.cancel')}</button>
      <button type="button" disabled={busy} onClick={() => {
        if (preview.action === 'disable') {
          pluginEcosystemStore.togglePlugin(preview.id, false); setPreview(null);
        } else void perform(async () => {
          await pluginsApi.uninstallPlugin(preview.id); await pluginEcosystemStore.refresh();
        });
      }}>{t(preview.action === 'disable' ? 'pm.extensions.disable' : 'pm.extensions.confirm')}</button>
    </div> : null}
  </section>;
}
