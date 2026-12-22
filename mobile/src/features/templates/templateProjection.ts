import type {
  MobilePromptTemplate,
  MobileTemplateFilter,
} from './types';

function compareText(left: string, right: string): number {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  return a < b ? -1 : a > b ? 1 : left < right ? -1 : left > right ? 1 : 0;
}

export function promptTemplateCategories(
  templates: readonly MobilePromptTemplate[],
): readonly string[] {
  return Object.freeze(
    [...new Set(
      templates
        .map((template) => template.category)
        .filter((category): category is string => category !== null),
    )].sort(compareText),
  );
}

export function filterPromptTemplates(
  templates: readonly MobilePromptTemplate[],
  filter: MobileTemplateFilter = {},
): readonly MobilePromptTemplate[] {
  const query = (filter.query ?? '').trim().slice(0, 120).toLowerCase();
  const category = (filter.category ?? '').trim().toLowerCase();
  const provider = filter.provider ?? null;
  return Object.freeze(
    templates.filter((template) => {
      if (
        provider !== null &&
        template.targetProvider !== 'any' &&
        template.targetProvider !== provider
      ) {
        return false;
      }
      if (category && category !== 'all' && template.category?.toLowerCase() !== category) {
        return false;
      }
      if (!query) return true;
      return [
        template.title,
        template.description ?? '',
        template.category ?? '',
        template.prompt,
        template.targetProvider,
      ].some((field) => field.toLowerCase().includes(query));
    }),
  );
}

/**
 * Returns only sanitized text for a local draft. This function cannot invoke
 * transport, Composer submission, plugin installation, or any write endpoint.
 */
export function selectTemplatePromptForDraft(
  templates: readonly MobilePromptTemplate[],
  templateId: string,
): string | null {
  const template = templates.find((entry) => entry.id === templateId);
  return template ? template.prompt : null;
}

export function formatTemplateCacheTime(epochMs: number | null): string {
  if (epochMs === null || !Number.isFinite(epochMs)) return '--';
  const date = new Date(epochMs);
  if (!Number.isFinite(date.getTime())) return '--';
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  const hour = String(date.getUTCHours()).padStart(2, '0');
  const minute = String(date.getUTCMinutes()).padStart(2, '0');
  return `${year}-${month}-${day} ${hour}:${minute} UTC`;
}
