import type { DatabaseSync } from "node:sqlite";
import { db } from "./core.js";
import {
  IMAGE_STUDIO_DEFAULT_BASE_URLS,
  IMAGE_STUDIO_DEFAULT_MODELS,
  IMAGE_STUDIO_DEFAULT_PARAMS,
  IMAGE_STUDIO_PROVIDERS,
  isImageStudioProviderId,
  type ImageStudioDefaults,
  type ImageStudioProviderId,
  type ImageStudioProviderSettingsStored,
  type ImageStudioSettingsStored,
} from "../imageStudio/types.js";

export interface ImageStudioItemRow {
  id: string;
  userId: string;
  batchId: string;
  provider: ImageStudioProviderId;
  model: string;
  prompt: string;
  negativePrompt: string;
  category: string;
  revisedPrompt: string | null;
  paramsJson: string;
  relPath: string;
  mime: string;
  bytes: number;
  width: number | null;
  height: number | null;
  createdAt: number;
}

export function ensureImageStudioSchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS image_studio_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  active_provider TEXT NOT NULL DEFAULT 'openai-compatible',
  providers_json TEXT NOT NULL DEFAULT '{}',
  defaults_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS image_studio_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  batch_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt TEXT NOT NULL,
  negative_prompt TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  revised_prompt TEXT,
  params_json TEXT NOT NULL DEFAULT '{}',
  rel_path TEXT NOT NULL,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  created_at INTEGER NOT NULL
);
`);

  const columns = database
    .prepare("PRAGMA table_info(image_studio_items)")
    .all() as Array<{ name?: unknown }>;
  const names = new Set(columns.map((column) => String(column.name ?? "")));
  if (!names.has("category")) {
    database.exec(
      "ALTER TABLE image_studio_items ADD COLUMN category TEXT NOT NULL DEFAULT ''",
    );
  }
  if (!names.has("width")) {
    database.exec("ALTER TABLE image_studio_items ADD COLUMN width INTEGER");
  }
  if (!names.has("height")) {
    database.exec("ALTER TABLE image_studio_items ADD COLUMN height INTEGER");
  }
  database.exec(`
CREATE INDEX IF NOT EXISTS idx_image_studio_items_user_time
  ON image_studio_items(user_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_image_studio_items_user_category
  ON image_studio_items(user_id, category, created_at DESC, id DESC);
`);
}

function defaultProvidersStored(): Record<
  ImageStudioProviderId,
  ImageStudioProviderSettingsStored
> {
  return {
    "openai-compatible": {
      apiBaseUrl: IMAGE_STUDIO_DEFAULT_BASE_URLS["openai-compatible"],
      model: IMAGE_STUDIO_DEFAULT_MODELS["openai-compatible"],
      apiKeyEnc: null,
      apiKeyHint: null,
      modelEndpointId: null,
      providerAccountId: null,
    },
    "gemini-imagen": {
      apiBaseUrl: IMAGE_STUDIO_DEFAULT_BASE_URLS["gemini-imagen"],
      model: IMAGE_STUDIO_DEFAULT_MODELS["gemini-imagen"],
      apiKeyEnc: null,
      apiKeyHint: null,
      modelEndpointId: null,
      providerAccountId: null,
    },
    "gemini-generate": {
      apiBaseUrl: IMAGE_STUDIO_DEFAULT_BASE_URLS["gemini-generate"],
      model: IMAGE_STUDIO_DEFAULT_MODELS["gemini-generate"],
      apiKeyEnc: null,
      apiKeyHint: null,
      modelEndpointId: null,
      providerAccountId: null,
    },
  };
}

export function defaultImageStudioSettingsStored(): ImageStudioSettingsStored {
  return {
    activeProvider: "openai-compatible",
    providers: defaultProvidersStored(),
    defaults: { ...IMAGE_STUDIO_DEFAULT_PARAMS },
    updatedAt: null,
  };
}

export function getImageStudioSettingsRow(userId: string): ImageStudioSettingsStored {
  const row = db
    .prepare(
      `SELECT active_provider, providers_json, defaults_json, updated_at
       FROM image_studio_settings
       WHERE user_id = ?`,
    )
    .get(userId) as
    | {
        active_provider?: string;
        providers_json?: string;
        defaults_json?: string;
        updated_at?: number;
      }
    | undefined;

  if (!row) return defaultImageStudioSettingsStored();

  const providers = defaultProvidersStored();
  try {
    const parsedProviders = JSON.parse(row.providers_json ?? "{}") as Partial<
      Record<ImageStudioProviderId, Partial<ImageStudioProviderSettingsStored>>
    >;
    for (const id of IMAGE_STUDIO_PROVIDERS) {
      const entry = parsedProviders[id];
      if (!entry || typeof entry !== "object") continue;
      providers[id] = {
        apiBaseUrl:
          typeof entry.apiBaseUrl === "string" && entry.apiBaseUrl.trim()
            ? entry.apiBaseUrl.trim()
            : IMAGE_STUDIO_DEFAULT_BASE_URLS[id],
        model:
          typeof entry.model === "string" && entry.model.trim()
            ? entry.model.trim()
            : IMAGE_STUDIO_DEFAULT_MODELS[id],
        apiKeyEnc: typeof entry.apiKeyEnc === "string" && entry.apiKeyEnc ? entry.apiKeyEnc : null,
        apiKeyHint:
          typeof entry.apiKeyHint === "string" && entry.apiKeyHint ? entry.apiKeyHint : null,
        modelEndpointId:
          typeof entry.modelEndpointId === "string" && entry.modelEndpointId.trim()
            ? entry.modelEndpointId.trim()
            : null,
        providerAccountId:
          typeof entry.providerAccountId === "string" && entry.providerAccountId.trim()
            ? entry.providerAccountId.trim()
            : null,
      };
    }
  } catch {
    /* keep defaults */
  }

  let defaults: ImageStudioDefaults = { ...IMAGE_STUDIO_DEFAULT_PARAMS };
  try {
    const parsedDefaults = JSON.parse(row.defaults_json ?? "{}") as Partial<ImageStudioDefaults>;
    defaults = { ...defaults, ...parsedDefaults };
  } catch {
    /* keep defaults */
  }

  return {
    activeProvider: isImageStudioProviderId(row.active_provider)
      ? row.active_provider
      : "openai-compatible",
    providers,
    defaults,
    updatedAt: typeof row.updated_at === "number" ? row.updated_at : null,
  };
}

export function saveImageStudioSettingsRow(
  userId: string,
  settings: ImageStudioSettingsStored,
): ImageStudioSettingsStored {
  const updatedAt = Date.now();
  db.prepare(
    `INSERT INTO image_studio_settings
       (user_id, active_provider, providers_json, defaults_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       active_provider = excluded.active_provider,
       providers_json = excluded.providers_json,
       defaults_json = excluded.defaults_json,
       updated_at = excluded.updated_at`,
  ).run(
    userId,
    settings.activeProvider,
    JSON.stringify(settings.providers),
    JSON.stringify(settings.defaults),
    updatedAt,
  );
  return { ...settings, updatedAt };
}

function mapItemRow(row: Record<string, unknown>): ImageStudioItemRow {
  const providerRaw = row.provider;
  return {
    id: String(row.id ?? ""),
    userId: String(row.user_id ?? ""),
    batchId: String(row.batch_id ?? ""),
    provider: isImageStudioProviderId(providerRaw) ? providerRaw : "openai-compatible",
    model: String(row.model ?? ""),
    prompt: String(row.prompt ?? ""),
    negativePrompt: String(row.negative_prompt ?? ""),
    category: String(row.category ?? ""),
    revisedPrompt: typeof row.revised_prompt === "string" ? row.revised_prompt : null,
    paramsJson: String(row.params_json ?? "{}"),
    relPath: String(row.rel_path ?? ""),
    mime: String(row.mime ?? "image/png"),
    bytes: Number(row.bytes ?? 0),
    width: Number.isFinite(Number(row.width)) && Number(row.width) > 0 ? Number(row.width) : null,
    height: Number.isFinite(Number(row.height)) && Number(row.height) > 0 ? Number(row.height) : null,
    createdAt: Number(row.created_at ?? 0),
  };
}

export function insertImageStudioItem(item: ImageStudioItemRow): void {
  db.prepare(
    `INSERT INTO image_studio_items
       (id, user_id, batch_id, provider, model, prompt, negative_prompt,
        category, revised_prompt, params_json, rel_path, mime, bytes, width, height, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    item.id,
    item.userId,
    item.batchId,
    item.provider,
    item.model,
    item.prompt,
    item.negativePrompt,
    item.category,
    item.revisedPrompt,
    item.paramsJson,
    item.relPath,
    item.mime,
    item.bytes,
    item.width,
    item.height,
    item.createdAt,
  );
}

export function getImageStudioItemRow(
  userId: string,
  id: string,
): ImageStudioItemRow | null {
  const row = db
    .prepare(
      `SELECT id, user_id, batch_id, provider, model, prompt, negative_prompt,
              category, revised_prompt, params_json, rel_path, mime, bytes, width, height, created_at
       FROM image_studio_items
       WHERE user_id = ? AND id = ?`,
    )
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? mapItemRow(row) : null;
}

export function listImageStudioItemRows(
  userId: string,
  options: { limit: number; offset: number; search?: string; category?: string },
): { rows: ImageStudioItemRow[]; total: number } {
  const search = (options.search ?? "").trim();
  const category = (options.category ?? "").trim();
  const clauses = ["user_id = ?"];
  const params: Array<string | number | null> = [userId];
  if (search.length > 0) {
    const like = `%${search.replace(/[%_\\]/g, "\\$&")}%`;
    clauses.push(
      `(prompt LIKE ? ESCAPE '\\' OR model LIKE ? ESCAPE '\\' OR negative_prompt LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\')`,
    );
    params.push(like, like, like, like);
  }
  if (category.length > 0) {
    clauses.push("category = ?");
    params.push(category);
  }
  const where = clauses.join(" AND ");

  const countRow = db
    .prepare(`SELECT COUNT(*) AS count FROM image_studio_items WHERE ${where}`)
    .get(...params) as { count?: number } | undefined;

  const rows = db
    .prepare(
      `SELECT id, user_id, batch_id, provider, model, prompt, negative_prompt,
              category, revised_prompt, params_json, rel_path, mime, bytes, width, height, created_at
       FROM image_studio_items
       WHERE ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, options.limit, options.offset) as Array<Record<string, unknown>>;

  return {
    rows: rows.map(mapItemRow),
    total: Number(countRow?.count ?? 0),
  };
}

export function getImageStudioCategoryCounts(
  userId: string,
  options: { search?: string } = {},
): Array<{ category: string; count: number }> {
  const search = (options.search ?? "").trim();
  const clauses = ["user_id = ?", "category <> ''"];
  const params: Array<string | number | null> = [userId];
  if (search.length > 0) {
    const like = `%${search.replace(/[%_\\]/g, "\\$&")}%`;
    clauses.push(
      `(prompt LIKE ? ESCAPE '\\' OR model LIKE ? ESCAPE '\\' OR negative_prompt LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\')`,
    );
    params.push(like, like, like, like);
  }
  const rows = db
    .prepare(
      `SELECT category, COUNT(*) AS count
       FROM image_studio_items
       WHERE ${clauses.join(" AND ")}
       GROUP BY category
       ORDER BY count DESC, category ASC`,
    )
    .all(...params) as Array<{ category?: unknown; count?: unknown }>;
  return rows.map((row) => ({
    category: String(row.category ?? ""),
    count: Number(row.count ?? 0),
  }));
}

export function deleteImageStudioItemRow(
  userId: string,
  id: string,
): ImageStudioItemRow | null {
  const existing = getImageStudioItemRow(userId, id);
  if (!existing) return null;
  db.prepare(`DELETE FROM image_studio_items WHERE user_id = ? AND id = ?`).run(userId, id);
  return existing;
}
