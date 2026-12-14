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

// WHATWG Fetch "bad port" table, also enforced by Node's built-in fetch.
// Keep this local: test setup must not depend on private Node/Undici exports.
const fetchBlockedPorts = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

function validPort(server: Server): number | null {
  const address = server.address();
  if (!address || typeof address === "string") return null;
  return Number.isInteger(address.port) && address.port >= 1 && address.port <= 65_535
    && !fetchBlockedPorts.has(address.port)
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
 * Fetch-compatible port. Keep rejected listeners bound until retries finish:
 * Windows can immediately reassign a just-released Fetch-blocked port.
 */
export async function listenOnEphemeralPort(
  create: () => Server,
  options: ListenOptions = {},
): Promise<EphemeralListener> {
  const host = options.host ?? "127.0.0.1";
  const attempts = options.attempts ?? 5;
  let lastError: unknown = new Error("listener was not started");
  const rejected: Server[] = [];

  try {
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
        throw new Error(`listener returned an invalid or Fetch-blocked address: ${observed}`);
      }
      return { server, port, url: `http://${host}:${port}` };
    } catch (error) {
      lastError = error;
      if (server) {
        if (server.listening) {
          rejected.push(server);
          continue;
        }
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
  } finally {
    await Promise.all(rejected.map(closeListener));
  }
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
