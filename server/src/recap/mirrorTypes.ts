export type MirrorPeriodKind = "daily" | "weekly" | "monthly" | "yearly";

export interface MirrorDocumentInput {
  periodKind: MirrorPeriodKind;
  periodKey: string;
  fullMarkdown: string;
  generatedMarkdown?: string;
  notesMarkdown?: string;
}

export interface RecapMirrorConfig {
  enabled: boolean;
  rootDir: string | null;
  updatedAt: number | null;
}

export type MirrorRootValidationResult =
  | { valid: true; rootDir: string; realRootDir: string }
  | { valid: false; code: string; error: string };

export interface MirrorSyncEntry {
  status: "synced" | "skipped";
  periodKind: MirrorPeriodKind;
  periodKey: string;
  relativePath: string;
  path: string;
  reason?: string;
}

export interface MirrorConflictEntry {
  status: "conflict";
  code: "marker_conflict";
  periodKind: MirrorPeriodKind;
  periodKey: string;
  relativePath: string;
  path: string;
  existingDigest: string;
  reason: string;
}

export interface MirrorErrorEntry {
  status: "error";
  code: string;
  periodKind: MirrorPeriodKind;
  periodKey: string;
  relativePath?: string;
  error: string;
}

export type MirrorSyncResult = MirrorSyncEntry | MirrorConflictEntry | MirrorErrorEntry;

export interface MirrorSyncAllResult {
  rootDir: string;
  synced: MirrorSyncEntry[];
  skipped: MirrorSyncEntry[];
  conflicts: MirrorConflictEntry[];
  errors: MirrorErrorEntry[];
  totals: {
    synced: number;
    skipped: number;
    conflicts: number;
    errors: number;
  };
}
