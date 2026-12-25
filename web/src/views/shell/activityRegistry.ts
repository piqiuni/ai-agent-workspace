import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  AudioLines,
  BarChart3,
  Bot,
  CalendarClock,
  ClipboardList,
  FolderKanban,
  ImagePlus,
  MessageSquare,
  NotebookPen,
  Puzzle,
  Server,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import type { MessageKey } from '../../i18n/types';
import {
  DEFAULT_PINNED_ACTIVITY_IDS,
  PINNED_ACTIVITIES_STORAGE_KEY,
  loadActivityOrderPref,
  loadPinnedActivitiesPref,
  moveIdByStep,
  saveActivityOrderPref,
  savePinnedActivitiesPref,
  togglePinnedActivityPref,
} from '../../lib/pluginPrefs';

export type ChatLayoutMode = 'native' | 'workspace';

export type BuiltInActivityId =
  | 'sessions'
  | 'workspaces'
  | 'plan'
  | 'orchestrate'
  | 'nodes'
  | 'extensions'
  | 'usage'
  | 'schedules'
  | 'recap'
  | 'image-studio'
  | 'models';

export const BUILT_IN_ACTIVITY_IDS: readonly BuiltInActivityId[] = Object.freeze([
  'sessions',
  'workspaces',
  'plan',
  'orchestrate',
  'nodes',
  'extensions',
  'usage',
  'schedules',
  'recap',
  'image-studio',
  'models',
]);

export function isBuiltInActivityId(id: string): id is BuiltInActivityId {
  return (BUILT_IN_ACTIVITY_IDS as readonly string[]).includes(id);
}

export function isChatActivityId(id: ActivityId): boolean {
  return id === 'sessions' || id === 'workspaces';
}

export function chatLayoutModeForActivity(id: ActivityId): ChatLayoutMode {
  return id === 'workspaces' ? 'workspace' : 'native';
}

export type ActivityId = BuiltInActivityId | (string & {});

export interface ActivityRegistration {
  id: ActivityId;
  icon: LucideIcon;
  order: number;
  labelKey?: MessageKey;
  label?: string;
  shortLabelKey?: MessageKey;
  shortLabel?: string;
  descriptionKey?: MessageKey;
  description?: string;
  builtIn?: boolean;
  keepAlive?: boolean;
  /** Optional renderer for dynamically registered third-party activities. */
  render?: () => ReactNode;
}

export const DEFAULT_ACTIVITY_ID: BuiltInActivityId = 'sessions';

export const BUILT_IN_ACTIVITIES: readonly ActivityRegistration[] = Object.freeze([
  {
    id: 'sessions',
    icon: MessageSquare,
    order: 10,
    labelKey: 'shell.activity.sessions',
    shortLabelKey: 'shell.activity.sessionsShort',
    descriptionKey: 'shell.activity.sessionsDesc',
    builtIn: true,
    keepAlive: true,
  },
  {
    id: 'workspaces',
    icon: FolderKanban,
    order: 15,
    labelKey: 'shell.activity.workspaces',
    shortLabelKey: 'shell.activity.workspacesShort',
    descriptionKey: 'shell.activity.workspacesDesc',
    builtIn: true,
    keepAlive: true,
  },
  {
    id: 'plan',
    icon: ClipboardList,
    order: 18,
    labelKey: 'shell.activity.plan',
    shortLabelKey: 'shell.activity.planShort',
    descriptionKey: 'shell.activity.planDesc',
    builtIn: true,
  },
  {
    id: 'orchestrate',
    icon: Workflow,
    order: 20,
    labelKey: 'shell.activity.orchestrate',
    shortLabelKey: 'shell.activity.orchestrateShort',
    descriptionKey: 'shell.activity.orchestrateDesc',
    builtIn: true,
  },
  {
    id: 'nodes',
    icon: Server,
    order: 30,
    labelKey: 'shell.activity.nodes',
    shortLabelKey: 'shell.activity.nodesShort',
    descriptionKey: 'shell.activity.nodesDesc',
    builtIn: true,
  },
  {
    id: 'extensions',
    icon: Puzzle,
    order: 40,
    labelKey: 'shell.activity.extensions',
    shortLabelKey: 'shell.activity.extensionsShort',
    descriptionKey: 'shell.activity.extensionsDesc',
    builtIn: true,
  },
  {
    id: 'usage',
    icon: BarChart3,
    order: 50,
    labelKey: 'shell.activity.usage',
    shortLabelKey: 'shell.activity.usageShort',
    descriptionKey: 'shell.activity.usageDesc',
    builtIn: true,
  },
  {
    id: 'schedules',
    icon: CalendarClock,
    order: 60,
    labelKey: 'shell.activity.schedules',
    shortLabelKey: 'shell.activity.schedulesShort',
    descriptionKey: 'shell.activity.schedulesDesc',
    builtIn: true,
  },
  {
    id: 'recap',
    icon: NotebookPen,
    order: 65,
    labelKey: 'shell.activity.recap',
    shortLabelKey: 'shell.activity.recapShort',
    descriptionKey: 'shell.activity.recapDesc',
    builtIn: true,
  },
  {
    id: 'image-studio',
    icon: ImagePlus,
    order: 70,
    // Keys registered in shell.ts.
    labelKey: 'shell.activity.imageStudio',
    shortLabelKey: 'shell.activity.imageStudioShort',
    descriptionKey: 'shell.activity.imageStudioDesc',
    builtIn: true,
  },
  {
    id: 'models',
    icon: Bot,
    order: 80,
    labelKey: 'shell.activity.models',
    shortLabelKey: 'shell.activity.modelsShort',
    descriptionKey: 'shell.activity.modelsDesc',
    builtIn: true,
  },
]);

export const MEETINGS_ACTIVITY_ID = 'meetings' as const;

export const MEETINGS_ACTIVITY_REGISTRATION: ActivityRegistration = Object.freeze({
  id: MEETINGS_ACTIVITY_ID,
  icon: AudioLines,
  order: 85,
  labelKey: 'shell.activity.meetings',
  shortLabelKey: 'shell.activity.meetingsShort',
  descriptionKey: 'shell.activity.meetingsDesc',
  builtIn: false,
});

function sortActivities(
  items: Iterable<ActivityRegistration>,
): readonly ActivityRegistration[] {
  return Object.freeze(
    [...items].sort((left, right) => {
      if (left.order !== right.order) return left.order - right.order;
      return String(left.id).localeCompare(String(right.id));
    }),
  );
}

/**
 * Declarative registry for top-level Activity Bar domains. Built-in domains
 * stay immutable; future plugins can register and unregister extension slots
 * without editing ConsoleView branches.
 */
export class ActivityRegistry {
  private readonly items = new Map<ActivityId, ActivityRegistration>();
  private readonly listeners = new Set<() => void>();
  private snapshot: readonly ActivityRegistration[];

  constructor(initial: readonly ActivityRegistration[] = BUILT_IN_ACTIVITIES) {
    for (const item of initial) {
      this.items.set(item.id, item);
    }
    this.snapshot = sortActivities(this.items.values());
  }

  list(): readonly ActivityRegistration[] {
    return this.snapshot;
  }

  get(id: ActivityId): ActivityRegistration | undefined {
    return this.items.get(id);
  }

  register(item: ActivityRegistration): () => void {
    const id = String(item.id).trim();
    if (!id) {
      throw new Error('Activity registration requires a non-empty id');
    }
    const existing = this.items.get(id);
    if (existing?.builtIn) {
      throw new Error(`Cannot overwrite built-in activity "${id}"`);
    }
    this.items.set(id, { ...item, id, builtIn: false });
    this.commit();
    return () => {
      this.unregister(id);
    };
  }

  unregister(id: ActivityId): boolean {
    const existing = this.items.get(id);
    if (!existing || existing.builtIn) return false;
    this.items.delete(id);
    this.commit();
    return true;
  }

  reorder(orderedIds: readonly ActivityId[], persist = true): readonly ActivityRegistration[] {
    const current = this.snapshot.map((item) => item.id);
    const seen = new Set<ActivityId>();
    const nextIds: ActivityId[] = [];
    for (const id of orderedIds) {
      if (this.items.has(id) && !seen.has(id)) {
        seen.add(id);
        nextIds.push(id);
      }
    }
    for (const id of current) {
      if (!seen.has(id)) {
        seen.add(id);
        nextIds.push(id);
      }
    }
    nextIds.forEach((id, idx) => {
      const existing = this.items.get(id);
      if (existing) {
        this.items.set(id, { ...existing, order: (idx + 1) * 10 });
      }
    });
    this.commit();
    if (persist) {
      saveActivityOrderPref(nextIds.map(String));
    }
    return this.snapshot;
  }

  move(id: ActivityId, direction: 'up' | 'down', persist = true): readonly ActivityRegistration[] {
    const ids = this.snapshot.map((item) => String(item.id));
    const nextIds = moveIdByStep(ids, String(id), direction) as ActivityId[];
    return this.reorder(nextIds, persist);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): readonly ActivityRegistration[] => this.snapshot;

  private commit(): void {
    this.snapshot = sortActivities(this.items.values());
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}

export function createActivityRegistry(
  initial: readonly ActivityRegistration[] = BUILT_IN_ACTIVITIES,
): ActivityRegistry {
  return new ActivityRegistry(initial);
}

export const activityRegistry = createActivityRegistry();
const savedActivityOrder = loadActivityOrderPref();
if (savedActivityOrder.length > 0) {
  activityRegistry.reorder(savedActivityOrder as ActivityId[], false);
}

export function useActivityRegistry(
  registry: ActivityRegistry = activityRegistry,
): readonly ActivityRegistration[] {
  return useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  );
}

export const PINNED_ACTIVITIES_CHANGE_EVENT = 'sovrel:pinned-activities-change';

export interface PartitionedActivities {
  pinned: ActivityRegistration[];
  overflow: ActivityRegistration[];
  activeOverflow: ActivityRegistration | null;
}

/**
 * Split registered activities into pinned primary bar icons and secondary
 * overflow items while keeping any active unpinned activity clearly surfaced.
 */
export function partitionActivitiesByPinned(
  activities: readonly ActivityRegistration[],
  pinnedIds: readonly string[] = DEFAULT_PINNED_ACTIVITY_IDS,
  activeActivity?: ActivityId,
): PartitionedActivities {
  const pinnedSet = new Set(pinnedIds.map((id) => String(id).trim()).filter(Boolean));
  const pinned: ActivityRegistration[] = [];
  const overflow: ActivityRegistration[] = [];
  let activeOverflow: ActivityRegistration | null = null;

  for (const item of activities) {
    if (pinnedSet.has(String(item.id))) {
      pinned.push(item);
    } else {
      overflow.push(item);
      if (activeActivity !== undefined && item.id === activeActivity) {
        activeOverflow = item;
      }
    }
  }
  return { pinned, overflow, activeOverflow };
}

/** Order activities so Alt+1..Alt+9 / Ctrl+1..Ctrl+9 follow pinned icons first, then overflow. */
export function orderActivitiesForShortcuts(
  activities: readonly ActivityRegistration[],
  pinnedIds: readonly string[] = DEFAULT_PINNED_ACTIVITY_IDS,
): ActivityRegistration[] {
  const { pinned, overflow } = partitionActivitiesByPinned(activities, pinnedIds);
  return [...pinned, ...overflow];
}

function notifyPinnedActivitiesChange(next: readonly string[]): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<string[]>(PINNED_ACTIVITIES_CHANGE_EVENT, { detail: [...next] }),
  );
}

/**
 * Add or remove an activity ID from `sovrel.ui.pinnedActivities` and broadcast
 * the update so ActivityBar updates immediately across shell components.
 */
export function setPinnedActivityPref(id: ActivityId, pinned: boolean): string[] {
  const key = String(id).trim();
  const current = loadPinnedActivitiesPref();
  if (!key) return current;
  const has = current.includes(key);
  if (pinned === has) return current;
  const next = pinned ? [...current, key] : current.filter((entry) => entry !== key);
  const saved = savePinnedActivitiesPref(next);
  notifyPinnedActivitiesChange(saved);
  return saved;
}

/**
 * Dynamically register or unregister the optional Meetings activity entry in
 * ActivityRegistry based on plugin enablement and Activity Bar pin choice.
 */
export function syncMeetingsActivityRegistration(
  enabled: boolean,
  pinned: boolean,
  registry: ActivityRegistry = activityRegistry,
): boolean {
  if (enabled && pinned) {
    if (!registry.get(MEETINGS_ACTIVITY_ID)) {
      registry.register(MEETINGS_ACTIVITY_REGISTRATION);
    }
    return true;
  }
  registry.unregister(MEETINGS_ACTIVITY_ID);
  return false;
}

/** Resolve metadata for an active view even when an optional plugin is unpinned. */
export function resolveActivityRegistration(
  activities: readonly ActivityRegistration[],
  activeActivity: ActivityId,
): ActivityRegistration | null {
  return (
    activities.find((entry) => entry.id === activeActivity) ??
    (activeActivity === MEETINGS_ACTIVITY_ID ? MEETINGS_ACTIVITY_REGISTRATION : null)
  );
}

/**
 * Shared client-side pinned activity preferences persisted under
 * `sovrel.ui.pinnedActivities` and synced across shell components & tabs.
 */
export function usePinnedActivities(): [
  string[],
  (id: ActivityId) => string[],
  (nextIds: readonly string[]) => string[],
] {
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => loadPinnedActivitiesPref());

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onLocalChange = (event: Event) => {
      const detail = (event as CustomEvent<string[]>).detail;
      setPinnedIds(Array.isArray(detail) ? [...detail] : loadPinnedActivitiesPref());
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === PINNED_ACTIVITIES_STORAGE_KEY) {
        setPinnedIds(loadPinnedActivitiesPref());
      }
    };
    window.addEventListener(PINNED_ACTIVITIES_CHANGE_EVENT, onLocalChange);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(PINNED_ACTIVITIES_CHANGE_EVENT, onLocalChange);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const togglePin = useCallback((id: ActivityId): string[] => {
    const next = togglePinnedActivityPref(String(id));
    setPinnedIds(next);
    notifyPinnedActivitiesChange(next);
    return next;
  }, []);

  const replacePinned = useCallback((nextIds: readonly string[]): string[] => {
    const next = savePinnedActivitiesPref(nextIds);
    setPinnedIds(next);
    notifyPinnedActivitiesChange(next);
    return next;
  }, []);

  return [pinnedIds, togglePin, replacePinned];
}
