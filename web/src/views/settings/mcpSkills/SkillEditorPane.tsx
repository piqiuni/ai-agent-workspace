import { useState, type FormEvent } from 'react';
import { Edit3, FileCode2, Power, Save, Trash2, X } from 'lucide-react';
import type {
  SkillDetail,
  SkillScope,
  SkillSource,
  VerifiedLocalWorkspaceSummary,
} from '../../../lib/api';
import { EmptyState, FieldError, Spinner } from '../../../components/ui';
import { useT } from '../../../i18n/store';
import {
  buildSkillScaffold,
  formatByteSize,
  SKILL_ID_REGEX,
  SKILL_MAX_BYTES,
  utf8ByteLength,
} from './helpers';

export interface CreateSkillDraftPayload {
  scope: SkillScope;
  source: SkillSource;
  id: string;
  content: string;
}

export function SkillEditorPane({
  creating,
  loadingDetail,
  selected,
  busy,
  activeWorkspaceId,
  workspaces,
  onCancelCreate,
  onCreateSkill,
  onSaveEdit,
  onToggleEnabled,
  onDeleteSkill,
}: {
  creating: boolean;
  loadingDetail: boolean;
  selected: SkillDetail | null;
  busy: boolean;
  activeWorkspaceId: string;
  workspaces: readonly VerifiedLocalWorkspaceSummary[];
  onCancelCreate: () => void;
  onCreateSkill: (payload: CreateSkillDraftPayload) => Promise<void>;
  onSaveEdit: (skill: SkillDetail, content: string) => Promise<void>;
  onToggleEnabled: (skill: SkillDetail) => Promise<void>;
  onDeleteSkill: (skill: SkillDetail) => Promise<void>;
}) {
  const { t } = useT();
  const [editingMode, setEditingMode] = useState(false);
  const [editContent, setEditContent] = useState(selected?.content ?? '');
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Create scaffold state
  const [newScope, setNewScope] = useState<SkillScope>(
    activeWorkspaceId ? 'project' : 'global',
  );
  const [newSource, setNewSource] = useState<SkillSource>('agents');
  const [newId, setNewId] = useState('');
  const [newName, setNewName] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newContent, setNewContent] = useState('');
  const [localError, setLocalError] = useState('');

  if (creating) {
    const resolvedContent =
      newContent ||
      buildSkillScaffold({
        id: newId || 'my-skill',
        name: newName,
        description: newDescription,
        heading: t('mcpSkills.skills.scaffoldHeading'),
        step1: t('mcpSkills.skills.scaffoldStep1'),
        step2: t('mcpSkills.skills.scaffoldStep2'),
      });
    const bytes = utf8ByteLength(resolvedContent);
    const oversized = bytes > SKILL_MAX_BYTES;

    const handleCreate = async (event: FormEvent) => {
      event.preventDefault();
      setLocalError('');
      const cleanId = newId.trim();
      if (!SKILL_ID_REGEX.test(cleanId)) {
        setLocalError(t('mcpSkills.skills.error.idRequired'));
        return;
      }
      if (newScope === 'project' && !activeWorkspaceId) {
        setLocalError(t('mcpSkills.skills.error.workspaceRequired'));
        return;
      }
      if (oversized) {
        setLocalError(t('mcpSkills.skills.sizeExceeded'));
        return;
      }
      const effectiveSource: SkillSource =
        newScope === 'project' && newSource === 'codex' ? 'agents' : newSource;
      try {
        await onCreateSkill({
          scope: newScope,
          source: effectiveSource,
          id: cleanId,
          content: resolvedContent,
        });
      } catch (err) {
        setLocalError(err instanceof Error ? err.message : t('mcpSkills.skills.error.save'));
      }
    };

    return (
      <form className="skill-editor-card" onSubmit={handleCreate}>
        <div className="mcp-form-head">
          <h4>{t('mcpSkills.skills.formNewTitle')}</h4>
          <button
            type="button"
            className="button button--small button--ghost"
            aria-label={t('mcpSkills.action.cancel')}
            onClick={onCancelCreate}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <div className="mcp-form-grid">
          <label className="field">
            <span className="field-label">{t('mcpSkills.skills.fieldScope')}</span>
            <select
              value={newScope}
              disabled={busy}
              onChange={(event) => {
                const next = event.target.value as SkillScope;
                setNewScope(next);
                if (next === 'project' && newSource === 'codex') {
                  setNewSource('agents');
                }
              }}
            >
              <option value="global">{t('mcpSkills.skills.scopeGlobal')}</option>
              <option value="project" disabled={workspaces.length === 0 || !activeWorkspaceId}>
                {t('mcpSkills.skills.scopeProject')}
              </option>
            </select>
          </label>

          <label className="field">
            <span className="field-label">{t('mcpSkills.skills.fieldSource')}</span>
            <select
              value={newScope === 'project' && newSource === 'codex' ? 'agents' : newSource}
              disabled={busy}
              onChange={(event) => setNewSource(event.target.value as SkillSource)}
            >
              <option value="agents">{t('mcpSkills.skills.sourceAgents')}</option>
              {newScope === 'global' ? (
                <option value="codex">{t('mcpSkills.skills.sourceCodex')}</option>
              ) : null}
              <option value="claude">{t('mcpSkills.skills.sourceClaude')}</option>
            </select>
          </label>

          <label className="field">
            <span className="field-label">{t('mcpSkills.skills.fieldId')}</span>
            <input
              type="text"
              value={newId}
              disabled={busy}
              placeholder={t('mcpSkills.skills.fieldIdPlaceholder')}
              onChange={(event) => setNewId(event.target.value)}
            />
          </label>

          <label className="field">
            <span className="field-label">{t('mcpSkills.skills.fieldName')}</span>
            <input
              type="text"
              value={newName}
              disabled={busy}
              placeholder={t('mcpSkills.skills.fieldNamePlaceholder')}
              onChange={(event) => setNewName(event.target.value)}
            />
          </label>
        </div>

        <label className="field">
          <span className="field-label">{t('mcpSkills.skills.fieldDescription')}</span>
          <input
            type="text"
            value={newDescription}
            disabled={busy}
            placeholder={t('mcpSkills.skills.fieldDescriptionPlaceholder')}
            onChange={(event) => setNewDescription(event.target.value)}
          />
        </label>

        <label className="field">
          <div className="skill-editor-label-row">
            <span className="field-label">{t('mcpSkills.skills.fieldContent')}</span>
            <span className={`skill-size-meter${oversized ? ' skill-size-meter--over' : ''}`}>
              {t('mcpSkills.skills.sizeUsage', { used: formatByteSize(bytes) })}
            </span>
          </div>
          <textarea
            className="mcp-textarea skill-markdown-input"
            rows={12}
            value={resolvedContent}
            disabled={busy}
            onChange={(event) => setNewContent(event.target.value)}
          />
        </label>

        <FieldError>{localError}</FieldError>

        <div className="mcp-form-actions">
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={onCancelCreate}
          >
            {t('mcpSkills.action.cancel')}
          </button>
          <button
            type="submit"
            className="button button--small button--primary"
            disabled={busy || oversized}
          >
            <Save size={12} aria-hidden="true" />
            <span>{busy ? t('mcpSkills.action.saving') : t('mcpSkills.action.save')}</span>
          </button>
        </div>
      </form>
    );
  }

  if (loadingDetail) {
    return (
      <div className="skill-editor-card skill-editor-empty">
        <Spinner size={14} />
        <span>{t('mcpSkills.skills.loadingDetail')}</span>
      </div>
    );
  }

  if (!selected) {
    return (
      <div className="skill-editor-card skill-editor-empty">
        <EmptyState>{t('mcpSkills.skills.selectPrompt')}</EmptyState>
      </div>
    );
  }

  const editBytes = utf8ByteLength(editContent);
  const editOversized = editBytes > SKILL_MAX_BYTES;

  const handleSave = async () => {
    setLocalError('');
    if (editOversized) {
      setLocalError(t('mcpSkills.skills.sizeExceeded'));
      return;
    }
    try {
      await onSaveEdit(selected, editContent);
      setEditingMode(false);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : t('mcpSkills.skills.error.save'));
    }
  };

  return (
    <div className="skill-editor-card" data-skill-detail={selected.id}>
      <div className="skill-detail-head">
        <div className="skill-detail-title-col">
          <div className="skill-detail-title-row">
            <FileCode2 size={15} aria-hidden="true" />
            <h4>{selected.name}</h4>
            <span className="mcp-transport-badge">{selected.sourceLabel}</span>
            <span className="skill-size-meter">{formatByteSize(selected.bytes)}</span>
          </div>
          {selected.description ? (
            <p className="skill-detail-desc">{selected.description}</p>
          ) : null}
        </div>

        <div className="skill-detail-actions">
          <button
            type="button"
            className={`button button--small ${
              selected.enabled ? 'button--ghost' : 'button--secondary'
            }`}
            disabled={busy}
            onClick={() => void onToggleEnabled(selected)}
          >
            <Power size={12} aria-hidden="true" />
            <span>
              {selected.enabled ? t('mcpSkills.action.enable') : t('mcpSkills.action.disable')}
            </span>
          </button>
          {!editingMode ? (
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={busy}
              onClick={() => {
                setEditContent(selected.content);
                setLocalError('');
                setEditingMode(true);
              }}
            >
              <Edit3 size={12} aria-hidden="true" />
              <span>{t('mcpSkills.action.edit')}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="button button--small button--ghost mcp-danger-btn"
            disabled={busy}
            onClick={() => setConfirmDelete((prev) => !prev)}
          >
            <Trash2 size={12} aria-hidden="true" />
            <span>{t('mcpSkills.action.delete')}</span>
          </button>
        </div>
      </div>

      {confirmDelete ? (
        <div className="user-inline-form">
          <span>{t('mcpSkills.skills.deleteConfirm', { name: selected.name })}</span>
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={() => setConfirmDelete(false)}
          >
            {t('mcpSkills.action.cancel')}
          </button>
          <button
            type="button"
            className="button button--small button--danger"
            disabled={busy}
            onClick={() => {
              setConfirmDelete(false);
              void onDeleteSkill(selected);
            }}
          >
            {t('mcpSkills.action.confirmDelete')}
          </button>
        </div>
      ) : null}

      {editingMode ? (
        <div className="skill-edit-body">
          <div className="skill-editor-label-row">
            <span className="field-label">{t('mcpSkills.skills.fieldContent')}</span>
            <span className={`skill-size-meter${editOversized ? ' skill-size-meter--over' : ''}`}>
              {t('mcpSkills.skills.sizeUsage', { used: formatByteSize(editBytes) })}
            </span>
          </div>
          <textarea
            className="mcp-textarea skill-markdown-input"
            rows={14}
            value={editContent}
            disabled={busy}
            onChange={(event) => setEditContent(event.target.value)}
          />
          <FieldError>{localError}</FieldError>
          <div className="mcp-form-actions">
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={() => setEditingMode(false)}
            >
              {t('mcpSkills.action.cancel')}
            </button>
            <button
              type="button"
              className="button button--small button--primary"
              disabled={busy || editOversized}
              onClick={() => void handleSave()}
            >
              <Save size={12} aria-hidden="true" />
              <span>{busy ? t('mcpSkills.action.saving') : t('mcpSkills.action.save')}</span>
            </button>
          </div>
        </div>
      ) : (
        <pre className="skill-markdown-preview">{selected.content}</pre>
      )}
    </div>
  );
}
