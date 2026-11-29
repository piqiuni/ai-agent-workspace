import { spawnSync } from "node:child_process";
import process from "node:process";

import {
  assessTier2Preflight,
} from "./tier2-preflight.mjs";
import {
  buildObserverSshArgs,
  configFromEnv,
  loadTier2Profile,
} from "./tier2-ssh-config.mjs";

const profileAlias = process.env.CODEX_SSH_TIER2_PROFILE?.trim() ?? "";
const profile = profileAlias ? await loadTier2Profile(profileAlias) : { alias: null, path: null, values: {}, issues: [] };
const assessment = await assessTier2Preflight({ profileAlias, profileDir: undefined });

if (process.env.CODEX_SSH_TIER2_OBSERVER_ALLOW !== "1") {
  console.error("Refusing observer network access: set CODEX_SSH_TIER2_OBSERVER_ALLOW=1 explicitly.");
  console.error("This smoke is read-only and does not start app-server or perform protocol initialization.");
  process.exit(1);
}

if (!assessment.ready) {
  console.error("Refusing observer smoke: isolation contract is incomplete or unsafe.");
  for (const issue of assessment.issues) console.error(`- ${issue.field} [${issue.code}]: ${issue.message}`);
  process.exit(1);
}

const config = configFromEnv(process.env, profile);
const result = spawnSync("ssh", buildObserverSshArgs(config), {
  encoding: "utf8",
  timeout: 20_000,
  windowsHide: true,
  maxBuffer: 256 * 1024,
});

if (result.error || result.status !== 0) {
  console.error(`Codex CLI observer preflight failed (exit ${result.status ?? "unknown"}).`);
  if (result.error) console.error(result.error.message);
  if (result.stderr) console.error(result.stderr.trim().slice(-4000));
  process.exit(1);
}

const values = Object.fromEntries(
  String(result.stdout).split(/\r?\n/)
    .map((line) => line.match(/^([a-z_]+)=(.*)$/))
    .filter(Boolean)
    .map(([, key, value]) => [key, value]),
);

if (values.observer_protocol !== "unavailable"
  || values.observer_read_only !== "true"
  || values.observer_model !== "false"
  || values.observer_shell !== "false"
  || values.observer_session !== "false") {
  console.error("Observer boundary mismatch; refusing to report success.");
  process.exit(1);
}

console.log(JSON.stringify({
  ok: true,
  tier: "tier2",
  observer: "cli-preflight",
  protocol: "unavailable",
  readOnly: true,
  model: false,
  shell: false,
  session: false,
  user: values.observer_user ?? null,
  workspace: values.observer_workspace ?? null,
  codexHome: values.observer_codex_home ?? null,
  codexBin: values.observer_codex_bin || null,
  codexVersion: values.observer_codex_version || null,
}, null, 2));
