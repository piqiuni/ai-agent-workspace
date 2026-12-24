import type { MobileAuthContext } from "../protocol/types.js";

export const MOBILE_TEMPLATE_PROVIDERS = ["any", "codex", "claude", "agy"] as const;
export type MobileTemplateProvider = (typeof MOBILE_TEMPLATE_PROVIDERS)[number];

export const MOBILE_TEMPLATES_MAX_ITEMS = 200;
export const MOBILE_TEMPLATES_MAX_CONTROL_BYTES = 64 * 1024;

/**
 * Sanitized, public prompt template projection. Plugin manifests, install
 * directories, plugin IDs, permissions, links, workflow presets, status
 * widgets, and diagnostics are intentionally excluded.
 */
export interface MobilePromptTemplate {
  readonly id: string;
  readonly title: string;
  readonly description: string | null;
  readonly category: string | null;
  readonly prompt: string;
  readonly targetProvider: MobileTemplateProvider;
}

export interface MobileTemplatesListResult {
  readonly templates: readonly MobilePromptTemplate[];
  readonly truncated: boolean;
}

export interface MobileTemplatesReadModel {
  listTemplates(
    auth: MobileAuthContext,
    signal?: AbortSignal,
  ): Promise<MobileTemplatesListResult>;
}

export class MobileTemplatesProjectionError extends Error {
  readonly code = "templates_projection_invalid";

  constructor() {
    super("templates_projection_invalid");
    this.name = "MobileTemplatesProjectionError";
  }
}
