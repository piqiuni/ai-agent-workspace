export class AcceptanceError extends Error {}

export function requireSuccessful(condition, message) {
  if (!condition) throw new AcceptanceError(message);
}
