import { isSafeOpaqueId } from './composerValidation';

const INJECTED_ATTEMPTS = 3;
let fallbackSequence = 0;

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
    for (;;) {
      const fallback = `mobile-op-${Date.now().toString(36)}-${++fallbackSequence}`;
      if (this.isAvailable(fallback)) return this.record(fallback);
    }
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
    return isSafeOpaqueId(value) && !this.used.has(value);
  }

  private record(operationId: string): string {
    this.used.add(operationId);
    return operationId;
  }
}
