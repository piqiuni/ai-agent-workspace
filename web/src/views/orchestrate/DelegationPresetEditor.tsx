import * as React from 'react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowDown, ArrowUp, Plus, Save, Trash2, X } from 'lucide-react';
import {
  api,
  ApiError,
  type AgentInfo,
  type Host,
  type ProviderId,
  type Workspace,
} from '../../lib/api';
import {
  DELEGATION_PERMISSIONS,
  MAX_DELEGATION_TASK_PROMPT_LENGTH,
  type DelegationPermission,
} from '../../../../server/src/contracts.js';
import {
  MAX_DELEGATION_PRESET_STEPS,
  MAX_DELEGATION_PRESET_ROUNDS,
  presetStepRounds,
  validatePresetSteps,
  type DelegationPreset,
  type DelegationPresetError,
  type DelegationPresetStep,
} from '../../lib/delegationPresets/model';
import {
  saveDelegationPresetForUser,
} from '../../lib/delegationPresets/store';
import {
  advertisedProvidersForHost,
  DELEGATION_DIALOG_TAB_STOP_SELECTOR,
  nextTabStopIndex,
  verifiedWorkspacesOnHost,
} from '../../lib/delegationCompose';
import { loadInputReuseState } from '../../lib/inputReuse/store';
import { FieldError, IconButton, Spinner } from '../../components/ui';
import { tNow, useT, type Translator } from '../../i18n/store';
import {
  isWorkspaceScopeError,
  localizedWorkspaceError,
} from '../../lib/workspaceVerification';
import {
  mergeWorkspaceState,
  refreshWorkspaceState,
  subscribeWorkspaceState,
} from '../../lib/workspaceState';

const PROVIDER_LABELS: Record<ProviderId, string> = {
  codex: 'Codex',
  agy: 'AGY',
  'claude-code': 'Claude Code',
};
const PERMISSION_LABELS = {
  readonly: 'dialog.delegation.permissionReadonly',
  workspace: 'dialog.delegation.permissionWorkspace',
  full: 'dialog.delegation.permissionFull',
} as const satisfies Record<DelegationPermission, string>;

function messageForError(code: DelegationPresetError | null, t: Translator['t']): string {
  if (code === 'invalid_title') return t('shell.orchestrate.personalPresets.errorTitle');
  if (code === 'invalid_steps') return t('shell.orchestrate.personalPresets.errorStepCount');
  if (code === 'duplicate_step') return t('shell.orchestrate.personalPresets.errorDuplicateStep');
  if (code === 'unknown_dependency') return t('shell.orchestrate.personalPresets.errorUnknownDependency');
  if (code === 'dependency_cycle') return t('shell.orchestrate.personalPresets.errorCycle');
  if (code === 'round_limit') return t('shell.orchestrate.personalPresets.errorRoundLimit');
  if (code === 'preset_limit') return t('shell.orchestrate.personalPresets.errorPresetLimit');
  if (code === 'byte_limit') return t('shell.orchestrate.personalPresets.errorByteLimit');
  if (code === 'storage_failure') return t('shell.orchestrate.personalPresets.errorStorage');
  return t('shell.orchestrate.personalPresets.errorStep');
}

function nextStepId(steps: readonly DelegationPresetStep[]): string {
  const ids = new Set(steps.map((step) => step.stepId));
  let index = 1;
  while (ids.has(`step-${index}`)) index += 1;
  return `step-${index}`;
}

export function DelegationPresetEditor({
  userId,
  hosts,
  mode,
  preset,
  onClose,
  onSaved,
  onCreated,
}: {
  userId: string | null;
  hosts: Host[];
  mode: 'edit' | 'preview';
  preset: DelegationPreset | null;
  onClose: () => void;
  onSaved: (preset: DelegationPreset) => void;
  onCreated: (reviewId: string) => void;
}) {
  const { t } = useT();
  const dialogRef = useRef<HTMLElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const operationId = useRef(globalThis.crypto.randomUUID());
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [sourceAgentId, setSourceAgentId] = useState('');
  const [title, setTitle] = useState(preset?.title ?? '');
  const [steps, setSteps] = useState<DelegationPresetStep[]>(
    () => preset?.steps ?? [
      {
        stepId: 'step-1',
        target: { hostId: '', workspaceId: '', providerId: 'codex' },
        taskText: '',
        permission: 'readonly',
        dependsOnStepIds: [],
      },
      {
        stepId: 'step-2',
        target: { hostId: '', workspaceId: '', providerId: 'codex' },
        taskText: '',
        permission: 'readonly',
        dependsOnStepIds: ['step-1'],
      },
    ],
  );
  const [savedInputs, setSavedInputs] = useState(
    () => loadInputReuseState(userId ?? '').entries.filter((entry) => entry.favorite),
  );
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const initializedSteps = useRef(new Set<string>());

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previous = document.activeElement;
    restoreFocusRef.current =
      previous instanceof HTMLElement && !dialog.contains(previous) ? previous : null;
    const first = dialog.querySelector<HTMLElement>(
      '#delegation-preset-title, #delegation-preset-source-agent',
    );
    (first ?? dialog.querySelector<HTMLElement>('#delegation-preset-title-heading'))?.focus();
  }, []);

  useEffect(() => {
    let active = true;
    void refreshWorkspaceState()
      .then((result) => {
        if (active && result.published) setWorkspaces(result.workspaces);
      })
      .catch((cause) => {
        if (active) {
          setError(
            localizedWorkspaceError(
              cause,
              t,
              'shell.orchestrate.personalPresets.loadError',
            ),
          );
        }
      });
    void api.agents()
      .then(({ agents: result }) => {
        if (!active) return;
        setAgents(result);
      })
      .catch(() => {
        /* source Agent is selected explicitly in preview */
      });
    return () => {
      active = false;
    };
  }, [hosts, t]);

  useEffect(() => {
    setSteps((current) => {
      let changed = false;
      const next = current.map((step) => {
        if (initializedSteps.current.has(step.stepId)) return step;
        if (step.target.hostId && step.target.workspaceId) {
          initializedSteps.current.add(step.stepId);
          return step;
        }
        const host =
          hosts.find((item) => item.id === step.target.hostId && item.enabled !== false) ??
          hosts.find((item) => item.enabled !== false);
        const workspace = verifiedWorkspacesOnHost(workspaces, host?.id ?? '')[0];
        if (!workspace) return step;
        initializedSteps.current.add(step.stepId);
        changed = true;
        const providerId =
          advertisedProvidersForHost(host ?? null)[0] ?? step.target.providerId;
        return {
          ...step,
          target: {
            hostId: host?.id ?? '',
            workspaceId: workspace?.id ?? '',
            providerId,
          },
        };
      });
      return changed ? next : current;
    });
  }, [hosts, workspaces]);

  useEffect(
    () =>
      subscribeWorkspaceState((detail) =>
        setWorkspaces((current) => mergeWorkspaceState(current, detail)),
      ),
    [],
  );

  const hostById = useMemo(() => new Map(hosts.map((host) => [host.id, host])), [hosts]);
  const workspaceById = useMemo(
    () => new Map(workspaces.map((workspace) => [workspace.id, workspace])),
    [workspaces],
  );

  const graphError = validatePresetSteps(steps);
  const editorError =
    !title.trim() ? t('shell.orchestrate.personalPresets.errorTitle') : graphError
      ? messageForError(graphError, t)
      : '';

  const changeStep = (index: number, next: DelegationPresetStep) => {
    initializedSteps.current.add(next.stepId);
    setSteps((current) => current.map((step, item) => item === index ? next : step));
  };

  const changeTargetHost = (index: number, hostId: string) => {
    const current = steps[index];
    if (!current) return;
    const host = hostById.get(hostId) ?? null;
    const workspace = verifiedWorkspacesOnHost(workspaces, hostId)[0];
    changeStep(index, {
      ...current,
      target: {
        hostId,
        workspaceId: workspace?.id ?? '',
        providerId: advertisedProvidersForHost(host ?? null)[0] ?? 'codex',
      },
    });
  };

  const addStep = () => {
    if (steps.length >= MAX_DELEGATION_PRESET_STEPS) {
      setError(t('shell.orchestrate.personalPresets.errorStepCount'));
      return;
    }
    const host = hosts.find((item) => item.enabled !== false);
    const workspace = verifiedWorkspacesOnHost(workspaces, host?.id ?? '')[0];
    setSteps((current) => {
      const stepId = nextStepId(current);
      initializedSteps.current.add(stepId);
      return [
        ...current,
        {
          stepId,
          target: {
            hostId: host?.id ?? '',
            workspaceId: workspace?.id ?? '',
            providerId: advertisedProvidersForHost(host ?? null)[0] ?? 'codex',
          },
          taskText: '',
          permission: 'readonly',
          dependsOnStepIds: [],
        },
      ];
    });
  };

  const removeStep = (stepId: string) => {
    setSteps((current) =>
      current
        .filter((step) => step.stepId !== stepId)
        .map((step) => ({
          ...step,
          dependsOnStepIds: step.dependsOnStepIds.filter((id) => id !== stepId),
        })),
    );
  };

  const moveStep = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= steps.length) return;
    setSteps((current) => {
      const next = [...current];
      const left = next[index];
      const right = next[target];
      if (!left || !right) return current;
      next[index] = right;
      next[target] = left;
      return next;
    });
  };

  const save = () => {
    if (!userId || editorError) {
      setError(userId ? editorError : t('shell.orchestrate.personalPresets.unknownUser'));
      return;
    }
    setBusy(true);
    setError('');
    const result = saveDelegationPresetForUser(
      userId,
      { id: preset?.id, title, steps },
    );
    setBusy(false);
    if (!result.ok || !result.preset) {
      setError(messageForError(result.code ?? null, t));
      return;
    }
    onSaved(result.preset);
    restoreFocus();
  };

  const previewIssues = useMemo(() => {
    if (!preset) return [];
    const issues: string[] = [];
    if (!sourceAgentId) issues.push(t('shell.orchestrate.personalPresets.chooseSource'));
    const rounds = presetStepRounds(preset.steps);
    if (rounds > MAX_DELEGATION_PRESET_ROUNDS) {
      issues.push(t('shell.orchestrate.personalPresets.roundLimit', { rounds }));
    }
    for (const step of preset.steps) {
      const host = hosts.find((item) => item.id === step.target.hostId);
      if (!host || host.enabled === false) {
        issues.push(t('shell.orchestrate.personalPresets.missingHost', { step: step.stepId }));
        continue;
      }
      const workspace = workspaceById.get(step.target.workspaceId);
      if (
        !workspace ||
        workspace.hostId !== host.id ||
        workspace.verification?.state !== 'verified'
      ) {
        issues.push(t('shell.orchestrate.personalPresets.missingWorkspace', { step: step.stepId }));
      }
      if (!advertisedProvidersForHost(host).includes(step.target.providerId)) {
        issues.push(t('shell.orchestrate.personalPresets.missingProvider', { step: step.stepId }));
      }
    }
    return issues;
  }, [hosts, preset, sourceAgentId, t, workspaceById]);

  const createBatch = async () => {
    if (!preset || !userId || previewIssues.length > 0) return;
    setBusy(true);
    setError('');
    try {
      const response = await api.createDelegationBatch(
        {
          sourceAgentId,
          maxRounds: presetStepRounds(preset.steps),
          steps: preset.steps.map((step) => ({
            stepId: step.stepId,
            target: {
              hostId: step.target.hostId,
              workspaceId: step.target.workspaceId,
              providerId: step.target.providerId,
            },
            taskText: step.taskText,
            permission: step.permission,
            dependsOnStepIds: step.dependsOnStepIds,
          })),
        },
        operationId.current,
      );
      if (!response.review?.id) {
        setError(t('shell.orchestrate.personalPresets.inProgress'));
        return;
      }
      onCreated(response.review.id);
    } catch (cause) {
      setError(messageOf(cause, t('shell.orchestrate.personalPresets.createError')));
    } finally {
      setBusy(false);
    }
  };

  const restoreFocus = () => {
    const target = restoreFocusRef.current;
    if (target?.isConnected) target.focus();
  };

  const close = () => {
    if (busy) return;
    onClose();
    restoreFocus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!busy) close();
      return;
    }
    if (event.key !== 'Tab') return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const stops = Array.from(
      dialog.querySelectorAll<HTMLElement>(DELEGATION_DIALOG_TAB_STOP_SELECTOR),
    );
    const activeIndex = stops.findIndex((stop) => stop === document.activeElement);
    const next = nextTabStopIndex(activeIndex, stops.length, event.shiftKey);
    event.preventDefault();
    stops[next]?.focus();
  };

  if (mode === 'preview') {
    if (!preset) return null;
    return (
      <div className="dialog-layer" role="presentation" onKeyDown={onKeyDown}>
        <section
          className="dialog delegation-preset-dialog"
          role="dialog"
          aria-modal="true"
          ref={dialogRef}
          data-testid="delegation-preset-dialog"
          data-mode="preview"
        >
          <header className="dialog-head">
            <h2 id="delegation-preset-title-heading">{preset.title}</h2>
            <span className="chip">{t('shell.orchestrate.personalPresets.previewChip')}</span>
            <IconButton
              icon={X}
              label={t('common.action.close')}
              data-testid="delegation-preset-close"
              disabled={busy}
              onClick={close}
            />
          </header>
          <div className="dialog-body">
            <p className="field-hint">{t('shell.orchestrate.personalPresets.previewHint')}</p>
            <label className="field">
              <span>{t('shell.orchestrate.personalPresets.sourceAgent')}</span>
              <select
                id="delegation-preset-source-agent"
                data-testid="delegation-preset-source-agent"
                value={sourceAgentId}
                disabled={busy}
                onChange={(event) => {
                  setSourceAgentId(event.target.value);
                  operationId.current = globalThis.crypto.randomUUID();
                }}
              >
                <option value="">{t('shell.orchestrate.personalPresets.chooseSource')}</option>
                {agents.map((agent) => (
                  <option value={agent.id} key={agent.id}>
                    {agent.name} · {agent.online ? t('common.state.online') : t('common.state.offline')}
                  </option>
                ))}
              </select>
            </label>
            <div className="delegation-preset-preview">
              {preset.steps.map((step) => (
              <div
                className="delegation-preset-preview__step"
                key={step.stepId}
                data-preset-step={step.stepId}
              >
                  <strong>{step.stepId}</strong>
                  <span>{hostById.get(step.target.hostId)?.name ?? step.target.hostId}</span>
                  <span>{workspaceById.get(step.target.workspaceId)?.cwd ?? step.target.workspaceId}</span>
                  <span>{PROVIDER_LABELS[step.target.providerId]}</span>
                  <span>{t(PERMISSION_LABELS[step.permission])}</span>
                  <p>{step.taskText}</p>
                  {step.dependsOnStepIds.length > 0 ? (
                    <small>{t('shell.orchestrate.personalPresets.dependsOn', {
                      steps: step.dependsOnStepIds.join(', '),
                    })}</small>
                  ) : null}
                </div>
              ))}
            </div>
            {previewIssues.map((issue) => <FieldError key={issue}>{issue}</FieldError>)}
            {error ? <FieldError>{error}</FieldError> : null}
            <p className="field-hint">{t('shell.orchestrate.personalPresets.noExecutionHint')}</p>
          </div>
          <footer className="dialog-foot">
            <button type="button" className="button button--small" disabled={busy} onClick={close}>
              {t('common.action.cancel')}
            </button>
            <button
              type="button"
              className="button button--small button--accent"
              data-testid="delegation-preset-create"
              disabled={busy || previewIssues.length > 0}
              onClick={() => void createBatch()}
            >
              {busy ? <Spinner /> : null}
              {t('shell.orchestrate.personalPresets.createReview')}
            </button>
          </footer>
        </section>
      </div>
    );
  }

  return (
    <div className="dialog-layer" role="presentation" onKeyDown={onKeyDown}>
      <section
        className="dialog delegation-preset-dialog"
        role="dialog"
        aria-modal="true"
        ref={dialogRef}
        data-testid="delegation-preset-dialog"
        data-mode="edit"
      >
        <header className="dialog-head">
          <h2 id="delegation-preset-title-heading">
            {preset ? t('shell.orchestrate.personalPresets.editTitle') : t('shell.orchestrate.personalPresets.newTitle')}
          </h2>
          <span className="chip">{t('shell.orchestrate.personalPresets.localChip')}</span>
          <IconButton
            icon={X}
            label={t('common.action.close')}
            data-testid="delegation-preset-close"
            disabled={busy}
            onClick={close}
          />
        </header>
        <div className="dialog-body">
          <label className="field">
            <span>{t('shell.orchestrate.personalPresets.name')}</span>
            <input
              id="delegation-preset-title"
              value={title}
              maxLength={120}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          {steps.map((step, index) => {
            const host = hostById.get(step.target.hostId) ?? null;
            const targetWorkspaces = verifiedWorkspacesOnHost(workspaces, step.target.hostId);
            const providers = advertisedProvidersForHost(host);
            return (
              <div
                className="delegation-preset-step"
                key={step.stepId}
                data-preset-step={step.stepId}
              >
                <header className="delegation-preset-step__head">
                  <strong>{step.stepId}</strong>
                  <div className="delegation-preset-step__head-actions">
                    <IconButton
                      icon={ArrowUp}
                      label={t('shell.orchestrate.personalPresets.moveStepUp')}
                      disabled={index === 0}
                      onClick={() => moveStep(index, -1)}
                    />
                    <IconButton
                      icon={ArrowDown}
                      label={t('shell.orchestrate.personalPresets.moveStepDown')}
                      disabled={index === steps.length - 1}
                      onClick={() => moveStep(index, 1)}
                    />
                    <IconButton
                      icon={Trash2}
                      label={t('shell.orchestrate.personalPresets.removeStep')}
                      onClick={() => removeStep(step.stepId)}
                    />
                  </div>
                </header>
                <div className="delegation-preset-step__grid">
                  <label className="field">
                    <span>{t('shell.orchestrate.personalPresets.host')}</span>
                    <select
                      data-preset-host={step.stepId}
                      value={step.target.hostId}
                      onChange={(event) => changeTargetHost(index, event.target.value)}
                    >
                      {hosts.filter((item) => item.enabled !== false).map((item) => (
                        <option value={item.id} key={item.id}>{item.name}</option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>{t('shell.orchestrate.personalPresets.workspace')}</span>
                    <select
                      data-preset-workspace={step.stepId}
                      value={step.target.workspaceId}
                      onChange={(event) =>
                        changeStep(index, {
                          ...step,
                          target: { ...step.target, workspaceId: event.target.value },
                        })}
                    >
                      {targetWorkspaces.length === 0 ? (
                        <option value="">{t('shell.orchestrate.personalPresets.noWorkspace')}</option>
                      ) : null}
                      {targetWorkspaces.map((workspace) => (
                        <option
                          value={workspace.id}
                          key={workspace.id}
                          data-workspace-verification-state="verified"
                        >
                          {workspace.cwd}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>{t('shell.orchestrate.personalPresets.provider')}</span>
                    <select
                      data-preset-provider={step.stepId}
                      value={step.target.providerId}
                      onChange={(event) =>
                        changeStep(index, {
                          ...step,
                          target: {
                            ...step.target,
                            providerId: event.target.value as ProviderId,
                          },
                        })}
                    >
                      {providers.map((providerId) => (
                        <option value={providerId} key={providerId}>{PROVIDER_LABELS[providerId]}</option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>{t('shell.orchestrate.personalPresets.permission')}</span>
                    <select
                      data-preset-permission={step.stepId}
                      value={step.permission}
                      onChange={(event) =>
                        changeStep(index, {
                          ...step,
                          permission: event.target.value as DelegationPermission,
                        })}
                    >
                      {DELEGATION_PERMISSIONS.map((permission) => (
                        <option value={permission} key={permission}>
                          {t(PERMISSION_LABELS[permission])}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="field">
                  <span>{t('shell.orchestrate.personalPresets.task')}</span>
                  <textarea
                    data-preset-task={step.stepId}
                    rows={3}
                    maxLength={MAX_DELEGATION_TASK_PROMPT_LENGTH}
                    value={step.taskText}
                    onChange={(event) =>
                      changeStep(index, { ...step, taskText: event.target.value })}
                  />
                </label>
                {savedInputs.length > 0 ? (
                  <label className="field">
                    <span>{t('shell.orchestrate.personalPresets.useSavedInput')}</span>
                    <select
                      data-preset-saved-input={step.stepId}
                      value=""
                      onChange={(event) => {
                        const entry = savedInputs.find((item) => item.id === event.target.value);
                        if (entry) changeStep(index, { ...step, taskText: entry.text });
                      }}
                    >
                      <option value="">{t('shell.orchestrate.personalPresets.chooseSavedInput')}</option>
                      {savedInputs.map((entry) => (
                        <option value={entry.id} key={entry.id}>{entry.title || entry.text.slice(0, 60)}</option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {steps.length > 1 ? (
                  <div className="delegation-preset-step__deps">
                    <span>{t('shell.orchestrate.personalPresets.dependencies')}</span>
                    {steps.filter((item) => item.stepId !== step.stepId).map((item) => (
                      <label key={item.stepId}>
                        <input
                          type="checkbox"
                          checked={step.dependsOnStepIds.includes(item.stepId)}
                          onChange={(event) =>
                            changeStep(index, {
                              ...step,
                              dependsOnStepIds: event.target.checked
                                ? [...step.dependsOnStepIds, item.stepId]
                                : step.dependsOnStepIds.filter((id) => id !== item.stepId),
                            })}
                        />
                        {item.stepId}
                      </label>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
          <button
            type="button"
            className="button button--small"
            disabled={steps.length >= MAX_DELEGATION_PRESET_STEPS}
            onClick={addStep}
          >
            <Plus size={12} aria-hidden="true" />
            {t('shell.orchestrate.personalPresets.addStep')}
          </button>
          {error ? <FieldError>{error}</FieldError> : null}
          {!error && editorError ? (
            <p
              className="field-error delegation-preset-validation-hint"
              role="status"
              data-testid="delegation-preset-validation-hint"
            >
              {editorError}
            </p>
          ) : null}
          <p className="field-hint">{t('shell.orchestrate.personalPresets.saveHint')}</p>
        </div>
        <footer className="dialog-foot">
          <button type="button" className="button button--small" disabled={busy} onClick={close}>
            {t('common.action.cancel')}
          </button>
          <button
            type="button"
            className="button button--small button--accent"
              data-testid="delegation-preset-save"
            disabled={busy || Boolean(editorError)}
            onClick={save}
          >
            {busy ? <Spinner /> : <Save size={12} aria-hidden="true" />}
            {t('common.action.save')}
          </button>
        </footer>
      </section>
    </div>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  if (isWorkspaceScopeError(cause)) return localizedWorkspaceError(cause, tNow);
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
