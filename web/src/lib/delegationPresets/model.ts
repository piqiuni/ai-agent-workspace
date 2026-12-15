import {
  DELEGATION_PERMISSIONS,
  MAX_DELEGATION_TASK_PROMPT_LENGTH,
  PROVIDER_IDS,
  type DelegationPermission,
  type ProviderId,
} from '../../../../server/src/contracts.js';

export const DELEGATION_PRESET_SCHEMA_VERSION = 1;
export const MAX_DELEGATION_PRESETS = 20;
export const MIN_DELEGATION_PRESET_STEPS = 2;
export const MAX_DELEGATION_PRESET_STEPS = 20;
export const MAX_DELEGATION_PRESET_TITLE_CHARS = 120;
export const MAX_DELEGATION_PRESET_BYTES = 2 * 1024 * 1024;
export const MAX_DELEGATION_PRESET_ROUNDS = 3;
export const DELEGATION_PRESET_STEP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface DelegationPresetTarget {
  hostId: string;
  workspaceId: string;
  providerId: ProviderId;
}

export interface DelegationPresetStep {
  stepId: string;
  target: DelegationPresetTarget;
  taskText: string;
  permission: DelegationPermission;
  dependsOnStepIds: string[];
}

export interface DelegationPreset {
  id: string;
  title: string;
  revision: number;
  steps: DelegationPresetStep[];
  createdAt: number;
  updatedAt: number;
}

export interface DelegationPresetState {
  version: typeof DELEGATION_PRESET_SCHEMA_VERSION;
  userId: string;
  presets: DelegationPreset[];
}

export type DelegationPresetError =
  | 'invalid_user'
  | 'invalid_title'
  | 'invalid_steps'
  | 'invalid_step'
  | 'duplicate_step'
  | 'unknown_dependency'
  | 'dependency_cycle'
  | 'round_limit'
  | 'preset_limit'
  | 'byte_limit'
  | 'storage_failure'
  | 'not_found';

export interface DelegationPresetMutation {
  ok: boolean;
  state: DelegationPresetState;
  preset?: DelegationPreset;
  code?: DelegationPresetError;
}

const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

export function emptyDelegationPresetState(userId: string): DelegationPresetState {
  return {
    version: DELEGATION_PRESET_SCHEMA_VERSION,
    userId: String(userId || '').trim(),
    presets: [],
  };
}

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function normalizePresetTitle(value: unknown): string {
  return String(value ?? '')
    .replace(CONTROL_RE, '')
    .trim()
    .slice(0, MAX_DELEGATION_PRESET_TITLE_CHARS);
}

function normalizeTarget(value: unknown): DelegationPresetTarget | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const target = value as Record<string, unknown>;
  const hostId = typeof target.hostId === 'string' ? target.hostId.trim() : '';
  const workspaceId = typeof target.workspaceId === 'string' ? target.workspaceId.trim() : '';
  const providerId = typeof target.providerId === 'string' ? target.providerId : '';
  if (
    !hostId ||
    hostId.length > 500 ||
    !workspaceId ||
    workspaceId.length > 500 ||
    CONTROL_RE.test(hostId + workspaceId) ||
    !PROVIDER_IDS.includes(providerId as ProviderId)
  ) {
    return null;
  }
  return { hostId, workspaceId, providerId: providerId as ProviderId };
}

function normalizeStep(value: unknown): DelegationPresetStep | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const stepId = typeof raw.stepId === 'string' ? raw.stepId.trim() : '';
  const target = normalizeTarget(raw.target);
  const taskText = typeof raw.taskText === 'string' ? raw.taskText : '';
  const permission = typeof raw.permission === 'string' ? raw.permission : '';
  const rawDependencies = raw.dependsOnStepIds ?? [];
  if (
    !DELEGATION_PRESET_STEP_ID_RE.test(stepId) ||
    !target ||
    !taskText.trim() ||
    taskText.length > MAX_DELEGATION_TASK_PROMPT_LENGTH ||
    CONTROL_RE.test(taskText) ||
    !DELEGATION_PERMISSIONS.includes(permission as DelegationPermission) ||
    !Array.isArray(rawDependencies)
  ) {
    return null;
  }
  const dependencies: string[] = [];
  for (const value of rawDependencies) {
    const dependencyId = typeof value === 'string' ? value.trim() : '';
    if (!DELEGATION_PRESET_STEP_ID_RE.test(dependencyId)) return null;
    if (dependencies.includes(dependencyId)) return null;
    dependencies.push(dependencyId);
  }
  return {
    stepId,
    target,
    taskText,
    permission: permission as DelegationPermission,
    dependsOnStepIds: dependencies,
  };
}

export function validatePresetSteps(
  values: readonly DelegationPresetStep[],
): DelegationPresetError | null {
  if (
    values.length < MIN_DELEGATION_PRESET_STEPS ||
    values.length > MAX_DELEGATION_PRESET_STEPS
  ) {
    return 'invalid_steps';
  }
  const ids = new Set<string>();
  for (const value of values) {
    if (ids.has(value.stepId)) return 'duplicate_step';
    ids.add(value.stepId);
  }
  const byId = new Map(values.map((value) => [value.stepId, value]));
  for (const value of values) {
    for (const dependencyId of value.dependsOnStepIds) {
      if (!byId.has(dependencyId)) return 'unknown_dependency';
    }
  }
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): boolean => {
    const current = state.get(id) ?? 0;
    if (current === 1) return true;
    if (current === 2) return false;
    state.set(id, 1);
    for (const dependency of byId.get(id)?.dependsOnStepIds ?? []) {
      if (visit(dependency)) return true;
    }
    state.set(id, 2);
    return false;
  };
  for (const id of ids) {
    if (visit(id)) return 'dependency_cycle';
  }
  if (presetStepRounds(values) > MAX_DELEGATION_PRESET_ROUNDS) return 'round_limit';
  return null;
}

function normalizeSteps(values: readonly unknown[]): DelegationPresetStep[] | null {
  if (
    values.length < MIN_DELEGATION_PRESET_STEPS ||
    values.length > MAX_DELEGATION_PRESET_STEPS
  ) {
    return null;
  }
  const steps: DelegationPresetStep[] = [];
  for (const value of values) {
    const step = normalizeStep(value);
    if (!step) return null;
    steps.push(step);
  }
  return validatePresetSteps(steps) ? null : steps;
}

function normalizePreset(value: unknown): DelegationPreset | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const title = normalizePresetTitle(raw.title);
  const revision = Number(raw.revision);
  const createdAt = Number(raw.createdAt);
  const updatedAt = Number(raw.updatedAt);
  if (
    !/^preset-[0-9a-f-]{36}$/i.test(id) ||
    !title ||
    !Number.isInteger(revision) ||
    revision < 1 ||
    !Number.isFinite(createdAt) ||
    createdAt < 0 ||
    !Number.isFinite(updatedAt) ||
    updatedAt < createdAt ||
    !Array.isArray(raw.steps)
  ) {
    return null;
  }
  const steps = normalizeSteps(raw.steps);
  if (!steps) return null;
  return { id, title, revision, steps, createdAt, updatedAt };
}

export function parseDelegationPresetState(
  raw: string | null,
  userId: string,
): DelegationPresetState {
  const normalizedUser = String(userId || '').trim();
  const empty = emptyDelegationPresetState(normalizedUser);
  if (!raw || !normalizedUser || utf8ByteLength(raw) > MAX_DELEGATION_PRESET_BYTES) {
    return empty;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (
      !parsed ||
      parsed.version !== DELEGATION_PRESET_SCHEMA_VERSION ||
      parsed.userId !== normalizedUser ||
      !Array.isArray(parsed.presets) ||
      parsed.presets.length > MAX_DELEGATION_PRESETS
    ) {
      return empty;
    }
    const presets: DelegationPreset[] = [];
    const ids = new Set<string>();
    for (const value of parsed.presets) {
      const preset = normalizePreset(value);
      if (!preset || ids.has(preset.id)) return empty;
      ids.add(preset.id);
      presets.push(preset);
    }
    return {
      version: DELEGATION_PRESET_SCHEMA_VERSION,
      userId: normalizedUser,
      presets,
    };
  } catch {
    return empty;
  }
}

export function serializeDelegationPresetState(state: DelegationPresetState): string | null {
  if (state.version !== DELEGATION_PRESET_SCHEMA_VERSION || !state.userId) return null;
  if (state.presets.length > MAX_DELEGATION_PRESETS) return null;
  const payload = JSON.stringify(state);
  return utf8ByteLength(payload) <= MAX_DELEGATION_PRESET_BYTES ? payload : null;
}

export function saveDelegationPreset(
  state: DelegationPresetState,
  input: {
    id?: string;
    title: string;
    steps: DelegationPresetStep[];
  },
  now = Date.now(),
): DelegationPresetMutation {
  if (!state.userId) return { ok: false, state, code: 'invalid_user' };
  const title = normalizePresetTitle(input.title);
  if (!title) return { ok: false, state, code: 'invalid_title' };
  const steps = normalizeSteps(input.steps);
  if (!steps) {
    const graphError = validatePresetSteps(input.steps);
    return { ok: false, state, code: graphError ?? 'invalid_step' };
  }
  const existing = input.id
    ? state.presets.find((preset) => preset.id === input.id)
    : undefined;
  if (input.id && !existing) return { ok: false, state, code: 'not_found' };
  if (!existing && state.presets.length >= MAX_DELEGATION_PRESETS) {
    return { ok: false, state, code: 'preset_limit' };
  }
  const preset: DelegationPreset = {
    id: existing?.id ?? `preset-${globalThis.crypto.randomUUID()}`,
    title,
    revision: (existing?.revision ?? 0) + 1,
    steps: steps.map((step) => ({ ...step, dependsOnStepIds: [...step.dependsOnStepIds] })),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  const next: DelegationPresetState = {
    ...state,
    presets: [preset, ...state.presets.filter((entry) => entry.id !== preset.id)],
  };
  if (!serializeDelegationPresetState(next)) {
    return { ok: false, state, code: 'byte_limit' };
  }
  return { ok: true, state: next, preset };
}

export function removeDelegationPreset(
  state: DelegationPresetState,
  id: string,
): DelegationPresetMutation {
  if (!state.presets.some((preset) => preset.id === id)) {
    return { ok: false, state, code: 'not_found' };
  }
  return {
    ok: true,
    state: { ...state, presets: state.presets.filter((preset) => preset.id !== id) },
  };
}

export function presetStepRounds(steps: readonly DelegationPresetStep[]): number {
  const byId = new Map(steps.map((step) => [step.stepId, step]));
  const memo = new Map<string, number>();
  const depth = (id: string): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const step = byId.get(id);
    const value = step
      ? 1 + Math.max(0, ...step.dependsOnStepIds.map((dependency) => depth(dependency)))
      : 0;
    memo.set(id, value);
    return value;
  };
  return Math.max(1, ...steps.map((step) => depth(step.stepId)));
}
