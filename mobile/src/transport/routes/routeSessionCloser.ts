import type { RetainedRouteSession } from './routeManagerGuards';
import type { RouteSession } from './types';
import {
  closeDiagnosticCode,
  withRouteTimeout,
} from './routeManagerGuards';

type CloseDiagnosticReporter = (code: string, routeKey?: string) => void;

export class RouteSessionCloser {
  private readonly closePromises = new WeakMap<RouteSession, Promise<void>>();
  private readonly registeredSessions = new Map<RouteSession, RetainedRouteSession>();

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

  register(entry: RetainedRouteSession): void {
    if (!this.registeredSessions.has(entry.session)) {
      this.registeredSessions.set(entry.session, entry);
    }
  }

  release(session: RouteSession): void {
    this.registeredSessions.delete(session);
  }

  async closeRegistered(): Promise<boolean> {
    let allClosed = true;
    for (const entry of [...this.registeredSessions.values()]) {
      try {
        await this.close(entry.session);
        this.registeredSessions.delete(entry.session);
      } catch (error) {
        allClosed = false;
        this.report(closeDiagnosticCode(error), entry.routeKey);
      }
    }
    return allClosed;
  }
}
