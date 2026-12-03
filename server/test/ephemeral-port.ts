import { once } from "node:events";
import { createServer } from "node:net";

/**
 * Reserve an OS-assigned port for a spawned test server.
 *
 * Fixed high ports fall inside Windows excluded port ranges (listen fails with
 * EACCES) and can collide with another checkout's test process. Ask the OS for
 * an ephemeral port instead, then close the placeholder listener so the child
 * can bind it.
 */
export async function ephemeralPort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  if (!port) throw new Error("could not allocate an ephemeral port");
  return port;
}
