export type DiffFileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked';

export type DiffNoticeCode =
  | 'binary_diff_unavailable'
  | 'no_text_diff'
  | 'diff_truncated'
  | 'diff_unavailable';

export type DiffTruncationReason =
  | 'gateway'
  | 'byte_limit'
  | 'line_limit'
  | 'total_limit'
  | 'line_length';

export interface DiffTextLine {
  readonly kind: 'add' | 'delete' | 'context' | 'hunk' | 'meta';
  readonly text: string;
  readonly oldLine: number | null;
  readonly newLine: number | null;
}

export interface DiffNoticeLine {
  readonly kind: 'notice';
  readonly code: DiffNoticeCode;
}

export type DiffLine = DiffTextLine | DiffNoticeLine;

export interface DiffFailure {
  readonly reason: 'invalid' | 'unavailable' | 'path';
  readonly code: string;
}

export interface DiffFile {
  readonly id: string;
  readonly name: string;
  readonly displayPath: string;
  readonly relativePath: string | null;
  readonly pathRedacted: boolean;
  readonly status: DiffFileStatus | 'unknown';
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
  readonly truncated: boolean;
  readonly truncationReasons: readonly DiffTruncationReason[];
  readonly lines: readonly DiffLine[];
  readonly failure: DiffFailure | null;
}

export interface DiffFileTreeNode {
  readonly kind: 'file';
  readonly id: string;
  readonly name: string;
  readonly displayPath: string;
  readonly fileId: string;
  readonly status: DiffFileStatus | 'unknown';
  readonly additions: number;
  readonly deletions: number;
  readonly failed: boolean;
}

export interface DiffDirectoryTreeNode {
  readonly kind: 'directory';
  readonly id: string;
  readonly name: string;
  readonly displayPath: string;
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly children: readonly DiffTreeNode[];
}

export type DiffTreeNode = DiffDirectoryTreeNode | DiffFileTreeNode;

export interface DiffModel {
  readonly files: readonly DiffFile[];
  readonly tree: readonly DiffTreeNode[];
  readonly totals: {
    readonly files: number;
    readonly additions: number;
    readonly deletions: number;
  };
  readonly truncated: boolean;
  readonly omittedFiles: number;
}

export type ArtifactFailureReason =
  | 'failed'
  | 'unsupported'
  | 'permission-denied'
  | 'expired'
  | 'too-large'
  | 'invalid';

export interface ImageArtifactProjection {
  readonly kind: 'image';
  readonly id: string;
  readonly title: string | null;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly resource: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly aspectRatio: number | null;
  readonly state: 'ready';
  readonly loading: 'on-demand';
}

export interface DocumentArtifactProjection {
  readonly kind: 'document';
  readonly id: string;
  readonly title: string | null;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly resource: string;
  readonly presentation: 'text' | 'markdown' | 'pdf';
  readonly previewText: string | null;
  readonly textTruncated: boolean;
  readonly requiresIsolatedViewer: boolean;
  readonly state: 'ready';
}

export interface MediaArtifactProjection {
  readonly kind: 'media';
  readonly id: string;
  readonly title: string | null;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly resource: string;
  readonly mediaKind: 'audio' | 'video';
  readonly durationMs: number | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly aspectRatio: number | null;
  readonly loading: 'on-demand';
  readonly autoplay: false;
  readonly state: 'ready';
}

export interface ArtifactFailurePlaceholder {
  readonly kind: 'failure';
  readonly id: string;
  readonly title: string | null;
  readonly reason: ArtifactFailureReason;
  readonly detailCode: string;
  readonly previousKind: 'image' | 'document' | 'media' | null;
  readonly reservedAspectRatio: number | null;
}

export type ProjectedArtifact =
  | ImageArtifactProjection
  | DocumentArtifactProjection
  | MediaArtifactProjection
  | ArtifactFailurePlaceholder;

export interface ArtifactSnapshot {
  readonly sessionId: string;
  readonly revision: number;
  readonly workspaceLabel: string;
  readonly diff: DiffModel;
  readonly artifacts: readonly ProjectedArtifact[];
  readonly services: readonly ProjectedService[];
  readonly truncated: boolean;
  readonly omittedChanges: number;
  readonly omittedArtifacts: number;
  readonly omittedServices: number;
}

export type ServiceState =
  | 'available'
  | 'confirmation-required'
  | 'expired'
  | 'unavailable'
  | 'permission-denied';

export type ServiceOpenMode = 'embedded' | 'host-browser';
export type ServiceEmbedSecurity = 'isolated-origin' | 'unavailable';

export interface ServiceFailure {
  readonly reason: 'invalid' | 'expired' | 'unavailable' | 'permission-denied';
  readonly code: string;
}

export interface ProjectedService {
  readonly id: string;
  readonly label: string | null;
  readonly hostLabel: string | null;
  readonly resource: string | null;
  readonly state: ServiceState;
  readonly modes: readonly ServiceOpenMode[];
  readonly embedSecurity: ServiceEmbedSecurity;
  readonly originLabel: string | null;
  readonly failure: ServiceFailure | null;
}

export interface ArtifactLimits {
  readonly maxDiffFiles: number;
  readonly maxDiffLinesPerFile: number;
  readonly maxDiffLinesTotal: number;
  readonly maxPatchBytesPerFile: number;
  readonly maxPatchBytesTotal: number;
  readonly maxDiffLineCharacters: number;
  readonly maxArtifacts: number;
  readonly maxServices: number;
  readonly maxInlineTextCharacters: number;
  readonly maxImageBytes: number;
  readonly maxDocumentBytes: number;
  readonly maxMediaBytes: number;
  readonly maxTransferBytes: number;
  readonly maxUrlLength: number;
}

export interface ExternalLinkPolicy {
  readonly allowedHosts?: readonly string[];
  readonly maxUrlLength?: number;
}

export interface SafeExternalLink {
  readonly kind: 'external-link';
  readonly url: string;
  readonly displayUrl: string;
  readonly requiresUserConfirmation: true;
  readonly openAutomatically: false;
}

export type ExternalLinkDenyReason =
  | 'invalid_url'
  | 'unsafe_scheme'
  | 'credentials'
  | 'unsupported_port'
  | 'private_network'
  | 'ip_literal'
  | 'invalid_host'
  | 'host_not_allowed'
  | 'control_characters'
  | 'too_long'
  | 'sensitive_query'
  | 'confirmation_required';

export type ExternalLinkEvaluation =
  | { readonly allowed: true; readonly link: SafeExternalLink }
  | {
      readonly allowed: false;
      readonly reason: Exclude<ExternalLinkDenyReason, 'confirmation_required'>;
    };

export type ArtifactEmbedMode =
  | 'native-image'
  | 'native-text'
  | 'isolated-pdf-viewer'
  | 'native-media';

export interface ArtifactEmbedIntent {
  readonly kind: 'artifact-embed';
  readonly artifactId: string;
  readonly resource: string;
  readonly mode: ArtifactEmbedMode;
  readonly autoplay: false;
  readonly allowJavaScript: false;
  readonly externalLinksRequirePolicy: true;
  readonly requiresUserConfirmation: true;
  readonly openAutomatically: false;
}

export interface ServiceOpenIntent {
  readonly kind: 'service-open';
  readonly serviceId: string;
  readonly resource: string;
  readonly mode: ServiceOpenMode;
  readonly embedSecurity: ServiceEmbedSecurity | null;
  readonly transport: 'gateway-resolved';
  readonly requiresUserConfirmation: true;
  readonly openAutomatically: false;
}

export interface DownloadArtifactIntent {
  readonly kind: 'download-artifact';
  readonly artifactId: string;
  readonly resource: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly transport: 'gateway-transfer';
  readonly requiresUserConfirmation: true;
  readonly openAutomatically: false;
}

export interface DownloadedArtifactReceipt {
  readonly artifactId: string;
  readonly status: 'in-progress' | 'ready' | 'failed';
  readonly localHandle: string | null;
  readonly mimeType: string | null;
  readonly byteLength: number | null;
  readonly sha256: string | null;
}

export interface ShareArtifactIntent {
  readonly kind: 'share-artifact';
  readonly artifactId: string;
  readonly localHandle: string;
  readonly mimeType: string;
  readonly fileName: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly requiresUserConfirmation: true;
  readonly openAutomatically: false;
}

export type ArtifactIntent =
  | SafeExternalLink
  | ArtifactEmbedIntent
  | ServiceOpenIntent
  | DownloadArtifactIntent
  | ShareArtifactIntent;

export type ArtifactIntentDenyReason =
  | 'confirmation_required'
  | 'offline'
  | 'not_ready'
  | 'artifact_missing'
  | 'service_missing'
  | 'artifact_unavailable'
  | 'service_unavailable'
  | 'service_expired'
  | 'permission_denied'
  | 'mode_unavailable'
  | 'embed_not_isolated'
  | 'too_large'
  | 'transfer_not_ready'
  | 'transfer_mismatch'
  | 'invalid_receipt'
  | Exclude<ExternalLinkDenyReason, 'confirmation_required'>;

export type ArtifactIntentResult =
  | { readonly ok: true; readonly intent: ArtifactIntent }
  | { readonly ok: false; readonly reason: ArtifactIntentDenyReason };

export type ArtifactPhase =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'empty'
  | 'offline'
  | 'error'
  | 'disposed';

export interface ArtifactState {
  readonly phase: ArtifactPhase;
  readonly snapshot: ArtifactSnapshot | null;
  readonly selectedFileId: string | null;
  readonly selectedArtifactId: string | null;
  readonly errorCode: string | null;
  readonly revision: number;
}

export interface ArtifactGatewayClient {
  readSnapshot(input: { readonly sessionId: string }): Promise<unknown>;
}

export const EMPTY_ARTIFACT_STATE: ArtifactState = Object.freeze({
  phase: 'idle',
  snapshot: null,
  selectedFileId: null,
  selectedArtifactId: null,
  errorCode: null,
  revision: 0,
});
