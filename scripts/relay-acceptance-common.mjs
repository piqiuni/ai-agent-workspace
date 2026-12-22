import { readdirSync } from "node:fs";
import path from "node:path";

export class AcceptanceError extends Error {}

export function requireSuccessful(condition, message) {
  if (!condition) throw new AcceptanceError(message);
}

const SECRET_LIKE_NAME =
  /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|.*\.(?:pem|key|crt|cer|der|p12|pfx|jks|kdbx|secret|secrets|env))$/iu;

export function findSecretLikeBuildFiles(rootDir) {
  const found = [];
  const walk = (dir, relative = "") => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const nextRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (SECRET_LIKE_NAME.test(nextRelative)) found.push(nextRelative);
      if (entry.isDirectory()) walk(path.join(dir, entry.name), nextRelative);
    }
  };
  walk(rootDir);
  return found;
}

export function containerAppMetadata(info) {
  const labels = Object.fromEntries(
    Object.entries(info?.Config?.Labels ?? {}).filter(
      ([key]) => !key.startsWith("com.docker.compose."),
    ),
  );
  return [...(info?.Config?.Env ?? []), JSON.stringify(labels)];
}
