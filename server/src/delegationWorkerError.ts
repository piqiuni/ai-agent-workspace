export class DelegationWorkerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DelegationWorkerError";
  }
}

export function fail(status: number, code: string, message: string): never {
  throw new DelegationWorkerError(status, code, message);
}
