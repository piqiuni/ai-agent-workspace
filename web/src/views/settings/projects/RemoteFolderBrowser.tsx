import * as React from 'react';
import { useCallback, useEffect, useState } from 'react';
import { ArrowUp, Check, Folder, Home, X } from 'lucide-react';
import { api, type HostDirectoryListing } from '../../../lib/api';
import { Spinner } from '../../../components/ui';
import { useT } from '../../../i18n/store';
import '../../../i18n/settingsCatalogs';

export interface RemoteFolderBrowserProps {
  hostId: string;
  initialPath?: string;
  onSelect: (selectedPath: string) => void;
  onClose: () => void;
}

export function RemoteFolderBrowser({
  hostId,
  initialPath,
  onSelect,
  onClose,
}: RemoteFolderBrowserProps) {
  const { t } = useT();
  const [listing, setListing] = useState<HostDirectoryListing | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const browseTo = useCallback(
    async (targetPath?: string) => {
      setLoading(true);
      setError('');
      try {
        const res = await api.listHostFiles(hostId, targetPath, undefined, 250);
        setListing(res);
      } catch (err) {
        setError((err as Error).message || 'Failed to browse directory');
      } finally {
        setLoading(false);
      }
    },
    [hostId],
  );

  useEffect(() => {
    void browseTo(initialPath?.trim() || undefined);
  }, [browseTo, initialPath]);

  const dirEntries = (listing?.entries ?? []).filter((e) => e.kind === 'dir');

  return (
    <div className="host-folder-browser workspace-settings-full" data-testid="host-folder-browser">
      <div className="host-folder-browser__head">
        <span className="host-folder-browser__path" title={listing?.path ?? ''}>
          {listing?.path ?? '…'}
        </span>
        <div className="host-folder-browser__actions">
          {listing?.parentPath ? (
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={loading}
              onClick={() => void browseTo(listing.parentPath!)}
            >
              <ArrowUp size={12} aria-hidden="true" />
              <span>{t('settings.projects.browseUp')}</span>
            </button>
          ) : null}
          {listing?.homePath ? (
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={loading}
              onClick={() => void browseTo(listing.homePath!)}
            >
              <Home size={12} aria-hidden="true" />
              <span>{t('settings.projects.browseHome')}</span>
            </button>
          ) : null}
          {listing?.path ? (
            <button
              type="button"
              className="button button--small button--accent"
              data-testid="host-folder-select-current"
              onClick={() => onSelect(listing.path)}
            >
              <Check size={12} aria-hidden="true" />
              <span>{t('settings.projects.browseSelectCurrent')}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={onClose}
            aria-label={t('settings.projects.browseClose')}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      </div>
      {error ? (
        <div className="host-folder-browser__error" role="alert">
          {error}
        </div>
      ) : null}
      {loading ? (
        <div className="host-folder-browser__empty">
          <Spinner size={12} />
          <span>{t('settings.projects.browseLoading')}</span>
        </div>
      ) : dirEntries.length === 0 ? (
        <div className="host-folder-browser__empty">{t('settings.projects.browseEmpty')}</div>
      ) : (
        <div className="host-folder-browser__list" role="listbox" aria-label={t('settings.projects.browseFolder')}>
          {dirEntries.map((entry) => (
            <div className="host-folder-browser__row" key={entry.path}>
              <button
                type="button"
                className="host-folder-browser__dir-btn"
                onClick={() => void browseTo(entry.path)}
              >
                <Folder size={13} aria-hidden="true" />
                <span>{entry.name}</span>
              </button>
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={() => onSelect(entry.path)}
              >
                <Check size={11} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
