import { useEffect, useState } from 'react';
import { Gauge } from 'lucide-react';
import { api, type ProviderAccountsSnapshot } from '../../lib/api';
import type { RelayQuotaListResponse } from '../../lib/api/types/usage';
import { useT } from '../../i18n/store';

export interface RailQuotaPill {
  id: string;
  label: string;
  remainingPercent: number;
  tone: 'normal' | 'warn' | 'danger';
  tooltip: string;
}

function toneForRemaining(remaining: number): 'normal' | 'warn' | 'danger' {
  if (remaining < 10) return 'danger';
  if (remaining < 25) return 'warn';
  return 'normal';
}

function shortWindowLabel(raw: string | null | undefined): string {
  const lower = (raw ?? '').trim().toLowerCase();
  if (!lower) return '';
  if (lower.includes('week') || lower === 'wk' || lower === '10080m' || lower === '7d') return 'wk';
  if (lower.includes('5h') || lower === '300m') return '5h';
  if (lower.includes('day') || lower === '24h' || lower === '1d') return '1d';
  return raw!.trim().slice(0, 6);
}

/**
 * Projects active AGY quota buckets, Codex rate limits, and relay quotas into
 * at most 3 ultra-compact pills for the left-rail footer (Paseo style).
 */
export function buildRailQuotaPills(
  accounts: ProviderAccountsSnapshot | null | undefined,
  relays?: RelayQuotaListResponse | null,
): RailQuotaPill[] {
  const pills: RailQuotaPill[] = [];

  const activeAgy =
    accounts?.agy?.accounts?.find((entry) => entry.isActive) ??
    accounts?.agy?.accounts?.[0] ??
    null;
  if (activeAgy) {
    for (const group of activeAgy.quotaGroups ?? []) {
      const groupShort = group.groupKey === 'gemini' ? 'Gemini' : 'Claude/GPT';
      for (const bucket of group.buckets ?? []) {
        if (typeof bucket.remainingPercent !== 'number' || !Number.isFinite(bucket.remainingPercent)) {
          continue;
        }
        const pct = Math.max(0, Math.min(100, Math.round(bucket.remainingPercent)));
        const win = shortWindowLabel(bucket.window);
        const label = `${pct}% ${groupShort}${win ? ` ${win}` : ''}`;
        const resetPart = bucket.resetsAt ? ` · reset ${bucket.resetsAt}` : '';
        pills.push({
          id: `agy:${group.groupKey}:${bucket.bucketId}`,
          label,
          remainingPercent: pct,
          tone: toneForRemaining(pct),
          tooltip: `${activeAgy.email}: ${group.displayName} ${win || bucket.window} (${pct}% remaining${resetPart})`,
        });
      }
    }
  }

  const activeCodex =
    accounts?.codex?.accounts?.find((entry) => entry.isActive && entry.rateLimits) ??
    accounts?.codex?.accounts?.find((entry) => entry.rateLimits) ??
    null;
  if (activeCodex?.rateLimits) {
    const primary = activeCodex.rateLimits.primaryRemainingPercent;
    if (typeof primary === 'number' && Number.isFinite(primary)) {
      const pct = Math.max(0, Math.min(100, Math.round(primary)));
      pills.push({
        id: 'codex:primary',
        label: `${pct}% Codex 5h`,
        remainingPercent: pct,
        tone: toneForRemaining(pct),
        tooltip: `${activeCodex.label}: Codex primary limit (${pct}% remaining)`,
      });
    }
    const secondary = activeCodex.rateLimits.secondaryRemainingPercent;
    if (typeof secondary === 'number' && Number.isFinite(secondary)) {
      const pct = Math.max(0, Math.min(100, Math.round(secondary)));
      pills.push({
        id: 'codex:secondary',
        label: `${pct}% Codex wk`,
        remainingPercent: pct,
        tone: toneForRemaining(pct),
        tooltip: `${activeCodex.label}: Codex weekly limit (${pct}% remaining)`,
      });
    }
  }

  if (pills.length === 0 && relays?.snapshots?.length) {
    const monitorById = new Map((relays.monitors ?? []).map((m) => [m.id, m]));
    for (const snap of relays.snapshots) {
      if (snap.status !== 'ok') continue;
      const limit = snap.limit;
      const remaining =
        typeof snap.remaining === 'number' && Number.isFinite(snap.remaining)
          ? snap.remaining
          : typeof limit === 'number' && typeof snap.used === 'number'
            ? Math.max(0, limit - snap.used)
            : null;
      if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) continue;
      if (remaining === null || !Number.isFinite(remaining)) continue;
      const pct = Math.max(0, Math.min(100, Math.round((remaining / limit) * 100)));
      const monitor = monitorById.get(snap.configId);
      const name = (monitor?.name || snap.account || 'Relay').slice(0, 12);
      const currency = snap.currency ? `${snap.currency} ` : '';
      pills.push({
        id: `relay:${snap.configId}`,
        label: `${pct}% ${name}`,
        remainingPercent: pct,
        tone: toneForRemaining(pct),
        tooltip: `${monitor?.name || name}: ${pct}% remaining (${currency}${remaining.toFixed(2)} / ${limit.toFixed(2)})`,
      });
    }
  }

  return pills.slice(0, 3);
}

export interface RailQuotaFooterProps {
  onOpenUsage?: () => void;
  autoLoad?: boolean;
  initialPills?: readonly RailQuotaPill[];
}

/**
 * Compact Paseo-style quota strip docked above `.rail-foot.rail-hostbar`.
 * Clicking opens Usage & Quota; hides gracefully when no quota data exists.
 */
export function RailQuotaFooter({
  onOpenUsage,
  autoLoad = true,
  initialPills,
}: RailQuotaFooterProps) {
  const { t } = useT();
  const [pills, setPills] = useState<readonly RailQuotaPill[]>(initialPills ?? []);

  useEffect(() => {
    if (!autoLoad || initialPills !== undefined) return;
    let cancelled = false;
    let timer: number | null = null;
    const load = async () => {
      if (cancelled || (typeof document !== 'undefined' && document.hidden)) return;
      try {
        const [accountsRes, relaysRes] = await Promise.allSettled([
          api.providerAccounts(),
          api.relayQuotas(),
        ]);
        if (cancelled) return;
        const accounts = accountsRes.status === 'fulfilled' ? accountsRes.value : null;
        const relays = relaysRes.status === 'fulfilled' ? relaysRes.value : null;
        setPills(buildRailQuotaPills(accounts, relays));
      } catch {
        /* best-effort compact footer */
      }
      if (!cancelled) {
        timer = window.setTimeout(() => void load(), 120_000);
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [autoLoad, initialPills]);

  if (pills.length === 0) return null;

  return (
    <button
      type="button"
      className="rail-quota-footer"
      data-testid="rail-quota-footer"
      aria-label={t('rail.quota.openUsage')}
      title={pills.map((pill) => pill.tooltip).join('\n') || t('rail.quota.openUsage')}
      onClick={() => onOpenUsage?.()}
    >
      <Gauge size={12} className="rail-quota-footer__icon" aria-hidden="true" />
      <span className="rail-quota-footer__items">
        {pills.map((pill, idx) => (
          <span
            key={pill.id}
            className={`rail-quota-footer__pill${pill.tone !== 'normal' ? ` is-${pill.tone}` : ''}`}
            data-quota-tone={pill.tone}
          >
            {idx > 0 ? (
              <span className="rail-quota-footer__sep" aria-hidden="true">·</span>
            ) : null}
            <span>{pill.label}</span>
          </span>
        ))}
      </span>
    </button>
  );
}
