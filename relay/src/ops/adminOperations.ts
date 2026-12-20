import { PublicRelayControlPlane } from "../control/controlPlane.js";
import type { PublicRelayStateSnapshot } from "../control/types.js";
import {
  BackupError,
  assertDistinctPublicRelayPaths,
  createPublicRelayBackup,
  readPublicRelayBackupFile,
  type PublicRelayBackupEnvelope,
  writePublicRelayBackupFile,
} from "./backup.js";
import { rotatePublicPushEncryptionKey } from "./keyRotation.js";
import {
  loadPublicRelayConfig,
  loadPublicRelayRuntimeMaterial,
  readPublicSecretKeyFile,
  summarizePublicRelayConfig,
  type PublicRelayConfig,
  type PublicRelayConfigSummary,
  type PublicRelayRuntimeMaterial,
} from "./publicConfig.js";
import {
  publicRelayStateFileExists,
  PublicStateStoreError,
  readPublicRelayStateFile,
  writePublicRelayStateFile,
} from "./stateStore.js";

export interface PublicRelayStateCounts {
  readonly accounts: number;
  readonly devices: number;
  readonly routes: number;
  readonly credentials: number;
  readonly pushCredentials: number;
  readonly audit: number;
  readonly accessMetadata: number;
}

export interface PublicRelayBackupSummary {
  readonly schemaVersion: number;
  readonly createdAt: number;
  readonly counts: PublicRelayStateCounts;
}

export interface PublicRelayRestoreSummary extends PublicRelayBackupSummary {
  readonly replaced: boolean;
}

export interface PublicRelayKeyRotationSummary {
  readonly schemaVersion: number;
  readonly rotatedPushCredentials: number;
  readonly counts: PublicRelayStateCounts;
}

export interface PublicAdminOperationOptions {
  readonly now?: () => number;
}

function stateCounts(snapshot: PublicRelayStateSnapshot): PublicRelayStateCounts {
  return Object.freeze({
    accounts: snapshot.accounts.length,
    devices: snapshot.devices.length,
    routes: snapshot.routes.length,
    credentials: snapshot.credentials.length,
    pushCredentials: snapshot.pushCredentials.length,
    audit: snapshot.audit.length,
    accessMetadata: snapshot.accessMetadata.length,
  });
}

function backupSummary(envelope: PublicRelayBackupEnvelope): PublicRelayBackupSummary {
  return Object.freeze({
    schemaVersion: envelope.schemaVersion,
    createdAt: envelope.createdAt,
    counts: stateCounts(envelope.snapshot),
  });
}

function validateSnapshotWithConfig(
  config: PublicRelayConfig,
  material: PublicRelayRuntimeMaterial,
  snapshot: PublicRelayStateSnapshot,
  now: () => number,
  pushKey?: Uint8Array,
): void {
  const selectedPushKey =
    pushKey !== undefined
      ? Buffer.from(pushKey)
      : material.pushEncryptionKey !== undefined
        ? Buffer.from(material.pushEncryptionKey)
        : undefined;
  new PublicRelayControlPlane({
    now,
    policy: config.policy,
    retention: config.retention,
    metadataHmacKey: material.metadataHmacKey,
    ...(selectedPushKey ? { pushEncryptionKey: selectedPushKey } : {}),
    state: snapshot,
  });
}

export function validatePublicRelayDeployment(
  configFile: string,
  options: PublicAdminOperationOptions = {},
): PublicRelayConfigSummary {
  const config = loadPublicRelayConfig(configFile);
  const material = loadPublicRelayRuntimeMaterial(config);
  try {
    const snapshot = readPublicRelayStateFile(config.stateFile);
    validateSnapshotWithConfig(config, material, snapshot, options.now ?? Date.now);
  } catch (error) {
    if (!(error instanceof PublicStateStoreError) || error.code !== "state_file_missing") {
      throw error;
    }
  }
  return summarizePublicRelayConfig(config);
}

export function backupPublicRelayState(
  configFile: string,
  outputFile: string,
  options: PublicAdminOperationOptions = {},
): PublicRelayBackupSummary {
  const config = loadPublicRelayConfig(configFile);
  const material = loadPublicRelayRuntimeMaterial(config);
  const now = options.now ?? Date.now;
  assertDistinctPublicRelayPaths(config.stateFile, outputFile);
  const snapshot = readPublicRelayStateFile(config.stateFile);
  validateSnapshotWithConfig(config, material, snapshot, now);
  const envelope = createPublicRelayBackup(snapshot, {
    rootKey: material.metadataHmacKey,
    createdAt: now(),
  });
  writePublicRelayBackupFile(outputFile, envelope, { overwrite: false });
  return backupSummary(envelope);
}

export function restorePublicRelayState(
  configFile: string,
  backupFile: string,
  targetFile: string,
  options: PublicAdminOperationOptions & { readonly replace?: boolean } = {},
): PublicRelayRestoreSummary {
  const config = loadPublicRelayConfig(configFile);
  const material = loadPublicRelayRuntimeMaterial(config);
  const now = options.now ?? Date.now;
  assertDistinctPublicRelayPaths(targetFile, backupFile, "restore target");
  const exists = publicRelayStateFileExists(targetFile);
  const replace = options.replace ?? false;
  if (exists && !replace) {
    throw new BackupError("restore_target_exists", "restore target already exists; use --replace");
  }
  let envelope: PublicRelayBackupEnvelope;
  try {
    envelope = readPublicRelayBackupFile(backupFile, {
      rootKey: material.metadataHmacKey,
    });
    validateSnapshotWithConfig(config, material, envelope.snapshot, now);
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError(
      "backup_restore_failed",
      "backup state does not match the configured public Relay material",
    );
  }
  try {
    writePublicRelayStateFile(targetFile, envelope.snapshot, { overwrite: replace });
  } catch (error) {
    if (error instanceof PublicStateStoreError && error.code === "state_file_exists") {
      throw new BackupError("restore_target_exists", "restore target already exists; use --replace");
    }
    throw new BackupError("backup_restore_failed", "backup could not be restored to state");
  }
  return Object.freeze({
    ...backupSummary(envelope),
    replaced: exists,
  });
}

export function rotatePublicRelayPushKey(
  configFile: string,
  oldKeyFile: string,
  newKeyFile: string,
  options: PublicAdminOperationOptions & { readonly replace?: boolean } = {},
): PublicRelayKeyRotationSummary {
  const config = loadPublicRelayConfig(configFile);
  const material = loadPublicRelayRuntimeMaterial(config);
  const now = options.now ?? Date.now;
  const oldKey = readPublicSecretKeyFile(oldKeyFile, "oldKeyFile");
  const newKey = readPublicSecretKeyFile(newKeyFile, "newKeyFile");
  if (!publicRelayStateFileExists(config.stateFile)) {
    throw new PublicStateStoreError("state_file_missing", "state file does not exist");
  }
  if (!(options.replace ?? false)) {
    throw new PublicStateStoreError(
      "state_file_exists",
      "state file would be replaced; use --replace",
    );
  }
  const snapshot = readPublicRelayStateFile(config.stateFile);
  const rotated = rotatePublicPushEncryptionKey(snapshot, { oldKey, newKey });
  validateSnapshotWithConfig(config, material, rotated, now, newKey);
  writePublicRelayStateFile(config.stateFile, rotated, { overwrite: true });
  return Object.freeze({
    schemaVersion: rotated.schemaVersion,
    rotatedPushCredentials: rotated.pushCredentials.length,
    counts: stateCounts(rotated),
  });
}
