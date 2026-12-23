import type { DatabaseSync } from "node:sqlite";

export function ensureGatewayP2pRouteStateSchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS mobile_gateway_p2p_route_generations (
  route_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  updated_at INTEGER NOT NULL
);
`);
}

export class SqliteGatewayP2pRouteGenerations {
  readonly #database: DatabaseSync;
  readonly #now: () => number;

  constructor(database: DatabaseSync, now: () => number) {
    this.#database = database;
    this.#now = now;
    ensureGatewayP2pRouteStateSchema(database);
  }

  next(routeId: string): number {
    if (typeof routeId !== "string" || routeId.length < 1 || routeId.length > 128) {
      throw new Error("gateway_p2p_route_id_invalid");
    }
    const row = this.#database.prepare(
      `INSERT INTO mobile_gateway_p2p_route_generations (route_id, generation, updated_at)
       VALUES (?, 1, ?)
       ON CONFLICT(route_id) DO UPDATE SET
         generation = generation + 1,
         updated_at = excluded.updated_at
       RETURNING generation`,
    ).get(routeId, this.#now()) as { readonly generation?: unknown } | undefined;
    const generation = Number(row?.generation);
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw new Error("gateway_p2p_route_generation_invalid");
    }
    return generation;
  }
}
