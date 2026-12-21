import type { RetainedRouteSession } from './routeManagerGuards';
import type { RouteSession } from './types';
import {
  closeDiagnosticCode,
  withRouteTimeout,
} from './routeManagerGuards';

type CloseDiagnosticReporter = (code: string, routeKey?: string) => void;

export class RouteSessionCloser {
  private readonly closePromises = new WeakMap<RouteSession, Promise<void>>();
  private readonly retainedSessions: RetainedRouteSession[] = [];

  constructor(
    private readonly timeoutMs: number,
    private readonly report: CloseDiagnosticReporter,
  ) {}

  async close(session: RouteSession): Promise<void> {
    let closing = this.closePromises.get(session);
    if (!closing) {
      closing = Promise.resolve().then(() => session.close());
      this.closePromises.set(session, closing);
    }
    await withRouteTimeout(closing, this.timeoutMs, 'route_close_timeout');
  }

  retain(entry: RetainedRouteSession): void {
    if (!this.retainedSessions.some((current) => current.session === entry.session)) {
      this.retainedSessions.push(entry);
    }
  }

  async closeRetained(): Promise<boolean> {
    let allClosed = true;
    for (const entry of [...this.retainedSessions]) {
      try {
        await this.close(entry.session);
        const index = this.retainedSessions.indexOf(entry);
        if (index >= 0) this.retainedSessions.splice(index, 1);
      } catch (error) {
        allClosed = false;
        this.report(closeDiagnosticCode(error), entry.routeKey);
      }
    }
    return allClosed;
  }
}
