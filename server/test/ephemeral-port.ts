import { once } from "node:events";
import { createServer, type Server } from "node:net";

interface ListenOptions {
  attempts?: number;
  host?: string;
}

export interface EphemeralListener {
  server: Server;
  port: number;
  url: string;
}

function validPort(server: Server): number | null {
  const address = server.address();
  if (!address || typeof address === "string") return null;
  return Number.isInteger(address.port) && address.port >= 1 && address.port <= 65_535
    ? address.port
    : null;
}

async function closeListener(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * Start an in-process test listener and return only after its address has a
 * usable port. A failed or zero-port attempt is closed before the bounded retry.
 */
export async function listenOnEphemeralPort(
  create: () => Server,
  options: ListenOptions = {},
): Promise<EphemeralListener> {
  const host = options.host ?? "127.0.0.1";
  const attempts = options.attempts ?? 5;
  let lastError: unknown = new Error("listener was not started");

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let server: Server | null = null;
    try {
      server = create();
      server.listen(0, host);
      await once(server, "listening");
      const port = validPort(server);
      if (port === null) {
        const address = server.address();
        const observed =
          address && typeof address === "object" ? `port ${address.port}` : String(address);
        throw new Error(`listener returned an invalid address: ${observed}`);
      }
      return { server, port, url: `http://${host}:${port}` };
    } catch (error) {
      lastError = error;
      if (server) {
        try {
          await closeListener(server);
        } catch (closeError) {
          lastError = new Error(
            `${describeError(error)}; failed to close listener: ${describeError(closeError)}`,
            { cause: error },
          );
        }
      }
    }
  }

  throw new Error(
    `could not start a test listener after ${attempts} attempts: ${describeError(lastError)}`,
    { cause: lastError },
  );
}

/**
 * Reserve an OS-assigned port for a spawned test server.
 *
 * Fixed high ports fall inside Windows excluded port ranges (listen fails with
 * EACCES) and can collide with another checkout's test process. Ask the OS for
 * an ephemeral port instead, then close the placeholder listener so the child
 * can bind it.
 */
export async function ephemeralPort(): Promise<number> {
  const { server, port } = await listenOnEphemeralPort(createServer);
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return port;
}
