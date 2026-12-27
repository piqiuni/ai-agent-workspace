import { useEffect, useMemo, useState } from 'react';
import { FolderSearch, Plus } from 'lucide-react';
import { api, type Host } from '../../../lib/api';
import type { DiscoveredWorkspace, DiscoveredWorkspaceSource } from '../../../lib/api/projects';
import { Spinner } from '../../../components/ui';
import { useT } from '../../../i18n/store';
import '../../../i18n/dialogCatalogs';

const SOURCE_PILLS: ReadonlyArray<{
  id: 'all' | DiscoveredWorkspaceSource;
  labelKey:
    | 'dialog.projectImport.sourceAll'
    | 'dialog.projectImport.sourceCodex'
    | 'dialog.projectImport.sourceClaude'
    | 'dialog.projectImport.sourceAgy'
    | 'dialog.projectImport.sourcePaseo';
}> = [
  { id: 'all', labelKey: 'dialog.projectImport.sourceAll' },
  { id: 'codex', labelKey: 'dialog.projectImport.sourceCodex' },
  { id: 'claude', labelKey: 'dialog.projectImport.sourceClaude' },
  { id: 'agy', labelKey: 'dialog.projectImport.sourceAgy' },
  { id: 'paseo', labelKey: 'dialog.projectImport.sourcePaseo' },
];

export interface DiscoveredWorkspacesStripProps {
  host: Host | null;
  initialDiscovered?: DiscoveredWorkspace[];
  onQuickAdd: (cwd: string, hostId: string) => Promise<void> | void;
}

export function DiscoveredWorkspacesStrip({
  host,
  initialDiscovered,
  onQuickAdd,
}: DiscoveredWorkspacesStripProps) {
  const { t } = useT();
  const [items, setItems] = useState<DiscoveredWorkspace[]>(initialDiscovered ?? []);
  const [sourceFilter, setSourceFilter] = useState<'all' | DiscoveredWorkspaceSource>('all');
  const [loading, setLoading] = useState(false);
  const [addingCwd, setAddingCwd] = useState<string | null>(null);

  useEffect(() => {
    if (initialDiscovered !== undefined || !host) return;
    let active = true;
    setLoading(true);
    void api
      .discoveredWorkspaces(host.id)
      .then((res) => {
        if (active) setItems(res.workspaces);
      })
      .catch(() => {
        if (active) setItems([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [host?.id, initialDiscovered]);

  const visible = useMemo(
    () =>
      sourceFilter === 'all'
        ? items
        : items.filter((item) => item.sources.includes(sourceFilter)),
    [items, sourceFilter],
  );

  if (!host) return null;

  return (
    <div className="project-discovery-strip" data-testid="discovered-workspaces-strip">
      <div className="settings-pref-row">
        <div className="accounts-head-left">
          <FolderSearch size={13} aria-hidden="true" />
          <span className="settings-row-title">
            {t('dialog.projectImport.discoveryHeading')}
          </span>
        </div>
        <div className="segmented" role="group">
          {SOURCE_PILLS.map((pill) => (
            <button
              key={pill.id}
              type="button"
              data-discovery-source={pill.id}
              className={`segment${sourceFilter === pill.id ? ' segment--active' : ''}`}
              onClick={() => setSourceFilter(pill.id)}
            >
              {t(pill.labelKey)}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className="settings-loading">
          <Spinner size={12} />
        </div>
      ) : visible.length === 0 ? (
        <p className="accounts-empty">{t('dialog.projectImport.discoveryEmpty')}</p>
      ) : (
        <div className="project-workspace-list">
          {visible.slice(0, 8).map((item) => (
            <div className="project-workspace-row" key={item.cwd} data-discovered-cwd={item.cwd}>
              <div className="project-workspace-row__body">
                <div className="project-workspace-row__title-line">
                  <span className="project-workspace-row__name">{item.name}</span>
                  {item.sources.map((src) => (
                    <span className="chip" key={src} data-source-badge={src}>
                      {src.toUpperCase()}
                    </span>
                  ))}
                  {item.discoveryNotes.length > 0 ? (
                    <span className="account-card__sub">
                      {item.discoveryNotes.join(' · ')}
                    </span>
                  ) : null}
                </div>
                <code className="project-workspace-row__path">{item.cwd}</code>
              </div>
              <div className="project-workspace-row__actions">
                <button
                  type="button"
                  className="button button--small button--ghost"
                  disabled={item.alreadyRegistered || addingCwd === item.cwd}
                  onClick={() => {
                    setAddingCwd(item.cwd);
                    Promise.resolve(onQuickAdd(item.cwd, host.id)).finally(() =>
                      setAddingCwd(null),
                    );
                  }}
                >
                  {addingCwd === item.cwd ? (
                    <Spinner size={11} />
                  ) : item.alreadyRegistered ? null : (
                    <Plus size={11} aria-hidden="true" />
                  )}
                  <span>
                    {item.alreadyRegistered
                      ? t('dialog.projectImport.discoveryAdded')
                      : t('dialog.projectImport.discoveryAdd')}
                  </span>
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
