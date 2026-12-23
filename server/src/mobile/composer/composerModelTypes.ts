import type { getMediaRef } from "../../db.js";
import type { MobileIdentityRepository } from "../identity/repository.js";
import type { MobileAttachmentUploadStore } from "./attachmentUploads.js";
import type { GatewayMobileComposerSessionResolver } from "./gatewayComposerSource.js";
import type {
  SessionInputExecutionResult,
  SessionMessageInput,
  SessionInterruptInput,
} from "./sessionInputApplication.js";

export interface MobileComposerSnapshot {
  readonly sessionId: string;
  readonly sessionState:
    | "running"
    | "waiting"
    | "completed"
    | "failed"
    | "idle"
    | "outcome-unknown";
  readonly provider: "codex" | "claude" | "agy";
  readonly providerLabel: string;
  readonly modelId: string;
  readonly modelLabel: string;
  readonly permissionId: string;
  readonly permissionLabel: string;
  readonly models: readonly {
    readonly id: string;
    readonly label: string;
    readonly available: boolean;
  }[];
  readonly permissions: readonly {
    readonly id: string;
    readonly label: string;
    readonly detail: string | null;
  }[];
  readonly capabilities: {
    readonly send: "supported" | "unsupported" | "unknown";
    readonly interrupt: "supported" | "unsupported" | "unknown";
    readonly cancelPending: "supported" | "unsupported" | "unknown";
    readonly attachments: "supported" | "unsupported" | "unknown";
    readonly voice: "supported" | "unsupported" | "unknown";
    readonly modelSelection: "supported" | "unsupported" | "unknown";
    readonly permissionSelection: "supported" | "unsupported" | "unknown";
  };
  readonly limits: {
    readonly maxTextLength: number;
    readonly maxAttachments: number;
    readonly maxAttachmentBytes: number;
    readonly maxRecordingMs: number;
    readonly allowedAttachmentKinds: readonly ("image" | "file")[];
  };
}

export interface MobileComposerSendInput {
  readonly sessionId: string;
  readonly text: string;
  readonly attachmentIds: readonly string[];
  readonly modelId: string | null;
  readonly permissionId: string | null;
}

export interface MobileComposerInterruptInput {
  readonly sessionId: string;
}

export interface MobileComposerBeginUploadInput {
  readonly sessionId: string;
  readonly kind: "image";
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface MobileComposerUploadStatusInput {
  readonly uploadId: string;
}

export interface MobileComposerCompleteUploadInput {
  readonly uploadId: string;
  readonly totalBytes: number;
  readonly sha256: string;
}

export interface MobileComposerCancelUploadInput {
  readonly uploadId: string;
}

export interface GatewayMobileComposerModelOptions {
  readonly resolver?: GatewayMobileComposerSessionResolver;
  readonly executeMessage?: (
    input: SessionMessageInput,
  ) => Promise<SessionInputExecutionResult>;
  readonly executeInterrupt?: (
    input: SessionInterruptInput,
  ) => Promise<SessionInputExecutionResult>;
  readonly uploads?: MobileAttachmentUploadStore;
  readonly identityRepository?: Pick<
    MobileIdentityRepository,
    "findDeviceById" | "listActiveGrants"
  >;
  readonly getMediaRef?: typeof getMediaRef;
  readonly now?: () => number;
}
