import type { TerminalSignal } from "@sovrel/mobile-contracts";

export const TERMINAL_WRITE_TIMEOUT_MS = 500;
export const AUTHORIZATION_REVOKED_TERMINAL: TerminalSignal = Object.freeze({
  v: 1,
  type: "terminal",
  reason: "authorization_revoked",
  closeCode: 4012,
  messageKey: "mobile.error.authorization_revoked",
  safeToRetrySameOperation: false,
});

export function isAuthorizationRevokedFailure(error: unknown): boolean {
  if (error instanceof Error && error.message === "ssh_authorization_changed") return true;
  if (typeof error !== "object" || error === null) return false;
  const record = error as { readonly code?: unknown; readonly cause?: unknown };
  return record.code === "authorization_revoked" ||
    (record.cause !== undefined && isAuthorizationRevokedFailure(record.cause));
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("ssh_terminal_signal_timeout"));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
