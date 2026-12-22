import {
  createMobileOperationId,
  isMobileOperationId,
} from '../../shared/mobileOperationIds';

const INJECTED_ATTEMPTS = 3;
const GENERATED_ATTEMPTS = 8;

export class ComposerOperationIdAllocator {
  private readonly used = new Set<string>();

  constructor(private readonly injectedFactory?: () => string) {}

  next(): string {
    if (this.injectedFactory) {
      for (let attempt = 0; attempt < INJECTED_ATTEMPTS; attempt += 1) {
        const candidate = this.callInjectedFactory();
        if (this.isAvailable(candidate)) return this.record(candidate);
      }
    }
    for (let attempt = 0; attempt < GENERATED_ATTEMPTS; attempt += 1) {
      const candidate = createMobileOperationId();
      if (this.isAvailable(candidate)) return this.record(candidate);
    }
    throw new Error('mobile_operation_id_exhausted');
  }

  private callInjectedFactory(): unknown {
    if (!this.injectedFactory) return null;
    try {
      return this.injectedFactory();
    } catch {
      return null;
    }
  }

  private isAvailable(value: unknown): value is string {
    return isMobileOperationId(value) && !this.used.has(value);
  }

  private record(operationId: string): string {
    this.used.add(operationId);
    return operationId;
  }
}
