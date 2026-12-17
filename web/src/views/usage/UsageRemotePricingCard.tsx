import { useEffect, useRef, useState } from 'react';
import { CloudDownload, Link2, Plus, RotateCcw, Trash2 } from 'lucide-react';
import type {
  UsageModelPrice,
  UsagePricingCatalogEntry,
  UsageRemotePricingMeta,
} from '../../lib/api';
import { formatRelative } from '../../lib/format';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';

export interface UsageRemotePricingCardProps {
  remotePricingUrl: string | null;
  remotePricing: UsageRemotePricingMeta | null;
  refreshing: boolean;
  onRemoteUrlChange: (url: string | null) => void;
  onRefreshNow: () => void;
  modelAliases: Record<string, string>;
  onAddAlias: (from: string, to: string) => void;
  onRemoveAlias: (from: string) => void;
  pricingOverrides: Record<string, UsageModelPrice>;
  onAddOverride: (model: string, price: UsageModelPrice) => void;
  onRemoveOverride: (model: string) => void;
  defaultPricing: readonly UsagePricingCatalogEntry[];
  unpricedModels: readonly string[];
  quickAction?: { mode: 'override' | 'alias'; model: string; nonce: number } | null;
  onError: (message: string) => void;
}

const DEFAULT_SUB2API_URL =
  'https://raw.githubusercontent.com/Wei-Shaw/model-price-repo/main/model_prices_and_context_window.json';

function isValidPrice(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 10000;
}

export function UsageRemotePricingCard({
  remotePricingUrl,
  remotePricing,
  refreshing,
  onRemoteUrlChange,
  onRefreshNow,
  modelAliases,
  onAddAlias,
  onRemoveAlias,
  pricingOverrides,
  onAddOverride,
  onRemoveOverride,
  defaultPricing,
  unpricedModels,
  quickAction = null,
  onError,
}: UsageRemotePricingCardProps) {
  const { t } = useT();
  const aliasField = useRef<HTMLInputElement>(null);
  const overrideField = useRef<HTMLInputElement>(null);
  const [aliasDraft, setAliasDraft] = useState({
    from: quickAction?.mode === 'alias' ? quickAction.model : '',
    to: '',
  });
  const [overrideDraft, setOverrideDraft] = useState({
    model: quickAction?.mode === 'override' ? quickAction.model : '',
    input: '0',
    cached: '0',
    cacheWrite: '0',
    output: '0',
  });

  useEffect(() => {
    if (!quickAction) return;
    const field = quickAction.mode === 'alias' ? aliasField.current : overrideField.current;
    field?.focus({ preventScroll: true });
    field?.scrollIntoView({ block: 'center' });
    if (quickAction.mode === 'alias') {
      setAliasDraft((cur) => ({ ...cur, from: quickAction.model }));
    } else {
      setOverrideDraft((cur) => ({ ...cur, model: quickAction.model }));
    }
  }, [quickAction]);

  const defaultUrl = remotePricing?.defaultUrl || DEFAULT_SUB2API_URL;
  const displayedUrl = remotePricingUrl ?? '';
  const aliasEntries = Object.entries(modelAliases);
  const overrideEntries = Object.entries(pricingOverrides);

  const handleAddAlias = () => {
    const from = aliasDraft.from.trim().toLowerCase();
    const to = aliasDraft.to.trim().toLowerCase();
    if (!from || !to || from === to) {
      onError(t('usage.settings.invalidAlias'));
      return;
    }
    onError('');
    onAddAlias(from, to);
    setAliasDraft({ from: '', to: '' });
  };

  const handleAddOverride = () => {
    const key = overrideDraft.model.trim().toLowerCase();
    if (!key) {
      onError(t('usage.settings.invalidModel'));
      return;
    }
    const price: UsageModelPrice = {
      inputPer1M: Number(overrideDraft.input),
      cachedInputPer1M: Number(overrideDraft.cached),
      cacheWritePer1M: Number(overrideDraft.cacheWrite),
      outputPer1M: Number(overrideDraft.output),
    };
    if (
      !isValidPrice(price.inputPer1M) ||
      !isValidPrice(price.cachedInputPer1M) ||
      !isValidPrice(price.cacheWritePer1M) ||
      !isValidPrice(price.outputPer1M)
    ) {
      onError(t('usage.settings.invalidPrice'));
      return;
    }
    onError('');
    onAddOverride(key, price);
    setOverrideDraft((cur) => ({ ...cur, model: '' }));
  };

  const prefillFromCatalog = (entry: UsagePricingCatalogEntry) => {
    setOverrideDraft({
      model: entry.model,
      input: String(entry.price.inputPer1M),
      cached: String(entry.price.cachedInputPer1M),
      cacheWrite: String(entry.price.cacheWritePer1M),
      output: String(entry.price.outputPer1M),
    });
  };

  return (
    <>
      <div
        className="usage-settings-block usage-remote-card"
        data-testid="usage-remote-pricing-card"
      >
        <div className="usage-remote-card__head">
          <div className="usage-remote-card__title-wrap">
            <h3 className="usage-settings-block__title">
              {t('usage.settings.sectionRemotePricing')}
            </h3>
            <p className="canvas-note">{t('usage.settings.remotePricingSubtitle')}</p>
          </div>
          <button
            type="button"
            className="button button--small button--primary"
            data-testid="usage-pricing-refresh-btn"
            disabled={refreshing}
            onClick={onRefreshNow}
          >
            {refreshing ? <Spinner size={12} /> : <CloudDownload size={12} aria-hidden="true" />}
            <span>
              {refreshing ? t('usage.settings.remoteFetching') : t('usage.settings.remoteFetchNow')}
            </span>
          </button>
        </div>

        <div className="usage-remote-url-row">
          <input
            type="url"
            className="usage-input usage-input--wide"
            aria-label={t('usage.settings.remoteUrlLabel')}
            placeholder={defaultUrl}
            value={displayedUrl}
            onChange={(e) => {
              const next = e.target.value.trim();
              onRemoteUrlChange(next ? next : null);
            }}
          />
          {displayedUrl ? (
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={() => onRemoteUrlChange(null)}
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>{t('usage.settings.remoteUrlReset')}</span>
            </button>
          ) : null}
        </div>

        <div className="usage-remote-status" data-testid="usage-remote-pricing-status">
          {remotePricing && remotePricing.fetchedAt ? (
            <span className="canvas-chip canvas-chip--ok">
              {t('usage.settings.remoteStatusSynced', {
                count: remotePricing.modelCount,
                time: formatRelative(remotePricing.fetchedAt) || '—',
              })}
            </span>
          ) : (
            <span className="canvas-note">{t('usage.settings.remoteStatusNever')}</span>
          )}
          {remotePricing?.lastError ? (
            <span className="canvas-chip canvas-chip--warn">
              {t('usage.settings.remoteFallbackWarn', { reason: remotePricing.lastError })}
            </span>
          ) : null}
        </div>
      </div>

      {unpricedModels.length > 0 ? (
        <div
          className="usage-settings-block usage-unpriced-card"
          data-testid="usage-unpriced-quick-actions"
        >
          <h3 className="usage-settings-block__title">
            {t('usage.settings.sectionUnpriced', { count: unpricedModels.length })}
          </h3>
          <p className="canvas-note">{t('usage.settings.unpricedHint')}</p>
          <div className="usage-unpriced-list">
            {unpricedModels.map((modelName) => (
              <div key={modelName} className="usage-unpriced-item" data-unpriced-model={modelName}>
                <code className="canvas-code">{modelName}</code>
                <div className="usage-unpriced-item__actions">
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    onClick={() => setOverrideDraft((cur) => ({ ...cur, model: modelName }))}
                  >
                    {t('usage.settings.quickOverride')}
                  </button>
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    onClick={() => setAliasDraft((cur) => ({ ...cur, from: modelName }))}
                  >
                    <Link2 size={11} aria-hidden="true" />
                    <span>{t('usage.settings.quickAlias')}</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <div className="usage-settings-block" data-testid="usage-model-aliases-section">
        <h3 className="usage-settings-block__title">{t('usage.settings.sectionAliases')}</h3>
        <p className="canvas-note">{t('usage.settings.aliasSubtitle')}</p>
        <div className="usage-alias-form">
          <input
            ref={aliasField}
            type="text"
            className="usage-input usage-input--alias"
            aria-label={t('usage.settings.aliasFrom')}
            placeholder={t('usage.settings.aliasFromPlaceholder')}
            value={aliasDraft.from}
            onChange={(e) => setAliasDraft((cur) => ({ ...cur, from: e.target.value }))}
          />
          <span className="usage-alias-arrow" aria-hidden="true">→</span>
          <input
            type="text"
            className="usage-input usage-input--alias"
            aria-label={t('usage.settings.aliasTo')}
            placeholder={t('usage.settings.aliasToPlaceholder')}
            value={aliasDraft.to}
            onChange={(e) => setAliasDraft((cur) => ({ ...cur, to: e.target.value }))}
          />
          <button type="button" className="button button--small button--ghost" onClick={handleAddAlias}>
            <Plus size={12} aria-hidden="true" />
            <span>{t('usage.settings.addAlias')}</span>
          </button>
        </div>

        {aliasEntries.length === 0 ? (
          <p className="canvas-note">{t('usage.settings.aliasEmpty')}</p>
        ) : (
          <div className="usage-table-scroll">
            <table className="usage-table">
              <thead>
                <tr>
                  <th>{t('usage.settings.aliasFrom')}</th>
                  <th>{t('usage.settings.aliasTo')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {aliasEntries.map(([from, to]) => (
                  <tr key={from}>
                    <td><code className="canvas-code">{from}</code></td>
                    <td><code className="canvas-code">{to}</code></td>
                    <td>
                      <button
                        type="button"
                        className="button button--small button--ghost"
                        onClick={() => onRemoveAlias(from)}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        <span>{t('usage.settings.removeAlias')}</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="usage-settings-block">
        <h3 className="usage-settings-block__title">{t('usage.settings.sectionOverrides')}</h3>
        <div className="usage-override-form">
          <input
            ref={overrideField}
            type="text"
            className="usage-input"
            placeholder={t('usage.settings.modelPlaceholder')}
            aria-label={t('usage.settings.modelName')}
            value={overrideDraft.model}
            onChange={(e) => setOverrideDraft((c) => ({ ...c, model: e.target.value }))}
          />
          {(['input', 'cached', 'cacheWrite', 'output'] as const).map((field) => {
            const labelKey =
              field === 'input'
                ? 'usage.settings.priceInput'
                : field === 'cached'
                  ? 'usage.settings.priceCached'
                  : field === 'cacheWrite'
                    ? 'usage.settings.priceCacheWrite'
                    : 'usage.settings.priceOutput';
            return (
              <input
                key={field}
                type="number"
                min="0"
                max="10000"
                step="any"
                className="usage-input usage-input--narrow"
                aria-label={t(labelKey)}
                placeholder={t(labelKey)}
                value={overrideDraft[field]}
                onChange={(e) => setOverrideDraft((c) => ({ ...c, [field]: e.target.value }))}
              />
            );
          })}
          <button type="button" className="button button--small button--ghost" onClick={handleAddOverride}>
            <Plus size={12} aria-hidden="true" />
            <span>{t('usage.settings.addOverride')}</span>
          </button>
        </div>

        {overrideEntries.length === 0 ? (
          <p className="canvas-note">{t('usage.settings.overrideEmpty')}</p>
        ) : (
          <div className="usage-table-scroll">
            <table className="usage-table">
              <thead>
                <tr>
                  <th>{t('usage.settings.modelName')}</th>
                  <th className="usage-table__num">{t('usage.settings.priceInput')}</th>
                  <th className="usage-table__num">{t('usage.settings.priceCached')}</th>
                  <th className="usage-table__num">{t('usage.settings.priceCacheWrite')}</th>
                  <th className="usage-table__num">{t('usage.settings.priceOutput')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {overrideEntries.map(([model, price]) => (
                  <tr key={model}>
                    <td><code className="canvas-code">{model}</code></td>
                    <td className="usage-table__num">{price.inputPer1M}</td>
                    <td className="usage-table__num">{price.cachedInputPer1M}</td>
                    <td className="usage-table__num">{price.cacheWritePer1M}</td>
                    <td className="usage-table__num">{price.outputPer1M}</td>
                    <td>
                      <button
                        type="button"
                        className="button button--small button--ghost"
                        onClick={() => onRemoveOverride(model)}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        <span>{t('usage.settings.removeOverride')}</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {defaultPricing.length > 0 ? (
        <div className="usage-settings-block">
          <h3 className="usage-settings-block__title">{t('usage.settings.sectionDefaultCatalog')}</h3>
          <div className="usage-table-scroll">
            <table className="usage-table">
              <thead>
                <tr>
                  <th>{t('usage.settings.modelName')}</th>
                  <th className="usage-table__num">{t('usage.settings.priceInput')}</th>
                  <th className="usage-table__num">{t('usage.settings.priceCached')}</th>
                  <th className="usage-table__num">{t('usage.settings.priceCacheWrite')}</th>
                  <th className="usage-table__num">{t('usage.settings.priceOutput')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {defaultPricing.map((entry) => (
                  <tr key={`${entry.provider}:${entry.model}`}>
                    <td><code className="canvas-code">{entry.model}</code></td>
                    <td className="usage-table__num">{entry.price.inputPer1M}</td>
                    <td className="usage-table__num">{entry.price.cachedInputPer1M}</td>
                    <td className="usage-table__num">{entry.price.cacheWritePer1M}</td>
                    <td className="usage-table__num">{entry.price.outputPer1M}</td>
                    <td>
                      <button
                        type="button"
                        className="button button--small button--ghost"
                        onClick={() => prefillFromCatalog(entry)}
                      >
                        {t('usage.settings.overrideFromCatalog')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </>
  );
}
