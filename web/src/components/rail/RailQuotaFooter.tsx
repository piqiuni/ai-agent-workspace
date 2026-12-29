import { useEffect, useState } from 'react';
import { Gauge } from 'lucide-react';
import { api, type ProviderAccountsSnapshot } from '../../lib/api';
import type {
  RelayQuotaListResponse,
  UsageOverviewResponse,
  UsageQuotaWindowView,
} from '../../lib/api/types/usage';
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

function windowRemainingPct(win: UsageQuotaWindowView | null | undefined): number | null {
  if (!win) return null;
  if (typeof win.remainingPercent === 'number' && Number.isFinite(win.remainingPercent)) {
    return Math.max(0, Math.min(100, Math.round(win.remainingPercent)));
  }
  if (typeof win.usedPercent === 'number' && Number.isFinite(win.usedPercent)) {
    return Math.max(0, Math.min(100, Math.round(100 - win.usedPercent)));
  }
  return null;
}

function liveWindowTag(win: UsageQuotaWindowView): string {
  if (win.windowMinutes === 10080) return 'wk';
  if (win.windowMinutes === 300) return '5h';
  if (win.windowMinutes === 1440) return '1d';
  return shortWindowLabel(win.label);
}

/**
 * Projects live usage quotas (preferred), falling back to active AGY account
 * snapshots, Codex rate limits, and relay quotas, into at most 3 compact pills.
 */
export function buildRailQuotaPills(
  accounts: ProviderAccountsSnapshot | null | undefined,
  relays?: RelayQuotaListResponse | null,
  liveUsage?: Pick<UsageOverviewResponse, 'quotas'> | null,
): RailQuotaPill[] {
  const agyPills: RailQuotaPill[] = [];
  const codexPills: RailQuotaPill[] = [];

  for (const quota of liveUsage?.quotas ?? []) {
    if (quota.provider === 'agy') {
      const idText = `${quota.limitId} ${quota.limitName ?? ''}`.toLowerCase();
      const groupShort = idText.includes('gemini') ? 'Gemini' : 'Claude/GPT';
      const windows: UsageQuotaWindowView[] =
        quota.buckets && quota.buckets.length > 0
          ? quota.buckets
          : [
              ...(quota.secondary ? [{ ...quota.secondary, label: quota.secondary.label ?? 'Weekly' }] : []),
              ...(quota.primary ? [{ ...quota.primary, label: quota.primary.label ?? '5h' }] : []),
            ];
      for (const win of windows) {
        const pct = windowRemainingPct(win);
        if (pct === null) continue;
        const winTag = liveWindowTag(win);
        const resetPart =
          typeof win.resetsAt === 'number' && Number.isFinite(win.resetsAt)
            ? ` · reset ${new Date(win.resetsAt).toLocaleString()}`
            : '';
        agyPills.push({
          id: `live-agy:${quota.limitId}:${win.bucketId ?? (winTag || 'win')}`,
          label: `${pct}% ${groupShort}${winTag ? ` ${winTag}` : ''}`,
          remainingPercent: pct,
          tone: toneForRemaining(pct),
          tooltip: `${quota.limitName ?? groupShort} ${winTag || win.label || ''} (${pct}% remaining${resetPart})`,
        });
      }
    } else if (quota.provider === 'codex') {
      const primaryPct = windowRemainingPct(quota.primary);
      if (primaryPct !== null) {
        codexPills.push({
          id: `live-codex:${quota.limitId}:primary`,
          label: `${primaryPct}% Codex 5h`,
          remainingPercent: primaryPct,
          tone: toneForRemaining(primaryPct),
          tooltip: `${quota.hostName}: Codex 5h (${primaryPct}% remaining)`,
        });
      }
      const secondaryPct = windowRemainingPct(quota.secondary);
      if (secondaryPct !== null) {
        codexPills.push({
          id: `live-codex:${quota.limitId}:secondary`,
          label: `${secondaryPct}% Codex wk`,
          remainingPercent: secondaryPct,
          tone: toneForRemaining(secondaryPct),
          tooltip: `${quota.hostName}: Codex weekly (${secondaryPct}% remaining)`,
        });
      }
    }
  }

  if (agyPills.length === 0) {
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
          agyPills.push({
            id: `agy:${group.groupKey}:${bucket.bucketId}`,
            label,
            remainingPercent: pct,
            tone: toneForRemaining(pct),
            tooltip: `${activeAgy.email}: ${group.displayName} ${win || bucket.window} (${pct}% remaining${resetPart})`,
          });
        }
      }
    }
  }

  if (codexPills.length === 0) {
    const activeCodex =
      accounts?.codex?.accounts?.find((entry) => entry.isActive && entry.rateLimits) ??
      accounts?.codex?.accounts?.find((entry) => entry.rateLimits) ??
      null;
    if (activeCodex?.rateLimits) {
      const primary = activeCodex.rateLimits.primaryRemainingPercent;
      if (typeof primary === 'number' && Number.isFinite(primary)) {
        const pct = Math.max(0, Math.min(100, Math.round(primary)));
        codexPills.push({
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
        codexPills.push({
          id: 'codex:secondary',
          label: `${pct}% Codex wk`,
          remainingPercent: pct,
          tone: toneForRemaining(pct),
          tooltip: `${activeCodex.label}: Codex weekly limit (${pct}% remaining)`,
        });
      }
    }
  }

  const pills: RailQuotaPill[] = [...agyPills, ...codexPills];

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
    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
    const schedule = () => {
      clearTimer();
      if (cancelled || (typeof document !== 'undefined' && document.hidden)) return;
      timer = window.setTimeout(() => void load(), 120_000);
    };
    const load = async () => {
      clearTimer();
      if (cancelled || (typeof document !== 'undefined' && document.hidden)) return;
      try {
        const [usageRes, accountsRes, relaysRes] = await Promise.allSettled([
          api.usageOverview({ range: 'today' }),
          api.providerAccounts(),
          api.relayQuotas(),
        ]);
        if (cancelled) return;
        const liveUsage = usageRes.status === 'fulfilled' ? usageRes.value : null;
        const accounts = accountsRes.status === 'fulfilled' ? accountsRes.value : null;
        const relays = relaysRes.status === 'fulfilled' ? relaysRes.value : null;
        setPills(buildRailQuotaPills(accounts, relays, liveUsage));
      } catch {
        /* best-effort compact footer */
      }
      schedule();
    };
    const onVisibilityChange = () => {
      if (cancelled) return;
      if (document.hidden) clearTimer();
      else void load();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    void load();
    return () => {
      cancelled = true;
      clearTimer();
      document.removeEventListener('visibilitychange', onVisibilityChange);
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
