export interface RouteCapabilitySnapshot {
  readonly digest: string | null;
  readonly ready: boolean;
  readonly revision: number;
}

export class RouteCapabilityTracker {
  private digest: string | null = null;
  private ready = false;
  private revision = 0;
  private lastPublishedDigest: string | null = null;

  snapshot(): RouteCapabilitySnapshot {
    return {
      digest: this.digest,
      ready: this.ready,
      revision: this.revision,
    };
  }

  invalidate(): void {
    this.digest = null;
    this.ready = false;
  }

  publish(digest: string): boolean {
    const previous = this.lastPublishedDigest;
    this.digest = digest;
    this.ready = true;
    if (previous === digest) return false;
    this.lastPublishedDigest = digest;
    this.revision += 1;
    return previous !== null;
  }
}
