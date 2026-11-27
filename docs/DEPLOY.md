# Deploying codex-hub on tencent

The hub runs as a systemd service on the SSH host alias `tencent`
(`ubuntu@49.233.81.107`) and listens on **port 8060**. It lives entirely
in `/opt/codex-hub`; nginx continues to serve its existing sites and is
not part of the direct-port deployment.

| Item | Value |
| --- | --- |
| App root | `/opt/codex-hub` |
| Data / SQLite | `/opt/codex-hub/data` (mode 700) |
| Unit | `/etc/systemd/system/codex-hub.service` |
| Env file | `/opt/codex-hub/.env` (mode 600, optional) |
| Node | `/usr/bin/node` (v22) |
| Bind | `0.0.0.0:8060` |

## Deploy

From the repository root on Windows:

```powershell
pwsh -NoProfile -File scripts/deploy-tencent.ps1
```

The script:

1. checks node, npm, curl, passwordless sudo, systemd and `/opt` over SSH;
2. streams the repo as a tar archive to `/opt/codex-hub`, excluding
   `node_modules`, `data`, `.git`, `dist`, `.env` and `*.log`;
3. deletes only the generated `server/dist` and `web/dist` before extraction;
4. runs `npm ci` when a lockfile exists, otherwise `npm install` (and falls
   back to `npm install` if `npm ci` fails);
5. runs `npm run build`;
6. creates `/opt/codex-hub/data` with mode 700 and creates an empty `.env`
   (mode 600) only if one is missing - an existing `.env` is never overwritten;
7. installs the unit, enables it, restarts it, and polls
   `http://127.0.0.1:8060/api/health` for up to 90 seconds.

Every step fails fast. The script never removes `/opt/codex-hub`, never removes
`data`, and never edits nginx. Re-running it is safe: data, `.env` and the
admin account survive.

Useful options:

```powershell
pwsh -NoProfile -File scripts/deploy-tencent.ps1 -HealthTimeoutSeconds 120
```

## Service hardening

The unit runs as `ubuntu` with `NoNewPrivileges=yes` and
`ProtectSystem=strict`; the writable paths are `/opt/codex-hub/data` and
`/home/ubuntu` (`ReadWritePaths`). `ProtectHome` is deliberately set to `no`,
and home stays writable because the hub spawns `ssh` clients and needs
`~/.ssh` (including `known_hosts`) plus `~/.codex`. `PrivateTmp` provides a
writable `/tmp`, and stdout/stderr go to journald.

## First admin account

On boot the server creates an admin user from these variables when no admin
exists yet:

```ini
CODEX_HUB_ADMIN_USER=admin
CODEX_HUB_ADMIN_PASSWORD=change-me-to-something-long
```

Put them in `/opt/codex-hub/.env`, then restart:

```bash
ssh tencent
nano /opt/codex-hub/.env
sudo systemctl restart codex-hub
```

The boot bootstrap only creates the account when `CODEX_HUB_ADMIN_USER` does
not exist yet; it never updates an existing account's password. Changing only
the password later therefore has no effect, and changing the username creates
another admin. After the first successful login, remove both variables from
`.env` so the plaintext password is no longer on disk. Change the password
later through the admin API (`POST /api/users/<id>/password`) or create
additional users with `POST /api/users`.

`.env` is read as a systemd `EnvironmentFile`: use plain `KEY=value` lines,
no `export`, and avoid shell expansion.

## Session secret

Session cookies are HMAC-signed. `CODEX_HUB_SECRET` sets the signing key:

```ini
CODEX_HUB_SECRET=replace-with-32-or-more-random-bytes
```

If it is unset, the server generates a random secret on first boot and stores
it in `/opt/codex-hub/data/secret.key` (mode 600). Both approaches are stable
across restarts. Setting the variable explicitly is useful when managing
secrets outside the data directory. Changing it invalidates every existing
session cookie, so users must log in again.

## Reaching the hub

Directly, if the cloud firewall or security group allows inbound 8060:

```
http://49.233.81.107:8060/
```

From the server itself: `http://127.0.0.1:8060/`.

If inbound 8060 is closed, tunnel over SSH instead:

```powershell
ssh -N -L 18060:127.0.0.1:8060 tencent
```

then open `http://127.0.0.1:18060/`. The deploy script does not change cloud
firewall rules.

Run diagnostics with:

```powershell
pwsh -NoProfile -File scripts/check-tencent.ps1
```

It reports node version, port listeners, service state, HTTP health and the
last 40 journal lines. It is read-only. Live logs:

```bash
ssh tencent 'sudo journalctl -u codex-hub -f'
```

## Behind nginx (optional, later)

The hub works fine on its own port. To expose it through the existing nginx,
add a **new** vhost and leave the `travel-plans` site untouched:

```nginx
# /etc/nginx/sites-available/codex-hub
server {
    listen 80;
    server_name hub.example.com;

    location / {
        proxy_pass http://127.0.0.1:8060;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "";

        # SSE session streams need unbuffered, long-lived responses.
        proxy_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

Enable and reload:

```bash
sudo ln -s /etc/nginx/sites-available/codex-hub /etc/nginx/sites-enabled/codex-hub
sudo nginx -t
sudo systemctl reload nginx
```

Point `server_name` at a real DNS name or use nginx's default server. Do not
change the unit's port or `HOST`; nginx proxies to `127.0.0.1:8060`. If you
serve over HTTPS, reuse the existing certificate setup for the new hostname.

## Updating

Re-run the deploy script. It rebuilds in place, preserves `data` and `.env`,
and keeps the current admin account. If `npm ci` reports a missing lockfile,
the script has already used `npm install`.

## Uninstall

Stop and remove the unit, then the app directory that the deploy created:

```bash
sudo systemctl disable --now codex-hub
sudo rm -f /etc/systemd/system/codex-hub.service
sudo systemctl daemon-reload
sudo systemctl reset-failed codex-hub 2>/dev/null || true
sudo rm -rf /opt/codex-hub
```

`/opt/codex-hub` contains the database, `secret.key` and `.env`; back those up
first if needed. If you added the nginx vhost, also remove
`/etc/nginx/sites-enabled/codex-hub`, `/etc/nginx/sites-available/codex-hub`
and reload nginx. The `travel-plans` site is not affected by any of this.

## Troubleshooting

- **Port already in use**: `ss -lntp | grep 8060` and stop the old process.
- **Service fails immediately**: `journalctl -u codex-hub -n 40`. A common
  cause is a missing `server/dist/index.js` after a failed build.
- **`ReadWritePaths` mount error**: `/home/ubuntu` and the app tree must
  exist, and `/opt/codex-hub/data` is created by the deploy script. A manual
  unit install needs `install -d -m 700 /opt/codex-hub/data`.
- **Lost admin password**: back up `data/hub.db`, stop the service, remove the
  admin row (`sqlite3 data/hub.db "delete from users where role='admin'"`),
  then restart with `CODEX_HUB_ADMIN_USER` / `CODEX_HUB_ADMIN_PASSWORD` set so
  the boot path recreates the admin. Restoring a backup also works.

## Attaching developer machines

The hub reads sessions from an app-server on each machine. Three connection
kinds cover the practical cases:

1. `local` — the hub starts its own app-server on the hub machine. Use it when
   the hub runs next to Codex; it needs a non-elevated terminal because the
   Codex daemon refuses to run elevated on Windows.
2. `ssh` — the hub runs `ssh <target> codex app-server proxy`. The hub machine
   needs reachability and an SSH key for that target (its own `~/.ssh/config`
   applies). Nothing beyond Codex is installed on the target.
3. `ws` — the hub connects to an existing `ws://` endpoint. Use it for a Codex
   daemon started with `--listen`, for Codex desktop remote control, or for a
   machine that reaches the hub through a tunnel.

### Reverse tunnel for a machine that cannot be reached from the hub

If the hub cannot SSH into a workstation (no routable address, firewall), run
the tunnel from that workstation instead:

```powershell
pwsh -NoProfile -File scripts/windows-host-tunnel.ps1 -Hub tencent -RemotePort 8902
```

It starts a private app-server and an `ssh -N -R 8902:127.0.0.1:8816 tencent`
forward. Add a `ws` host in the hub with `wsUrl = ws://127.0.0.1:8902`. The
tunnel exists only while that terminal is open.

### Preferred: one local agent

For a fleet of dev machines, use `agent/install-agent.ps1` instead of one tunnel
per host. It keeps a private app-server per SSH alias, forwards the ports
locally, and talks to the hub over authenticated HTTPS. Add the agent token
under Settings -> Agents; hosts appear automatically and are removed when the
agent is deleted. Re-run the installer whenever the host list or token changes.

### What stays read-only

The desktop app and the CLI each own an in-process app-server over stdio. Their
live turns can be observed through the rollout file (the hub does this), but a
second app-server cannot interrupt them: `thread/resume` reports `already has
an active writer`. To make desktop sessions controllable, start a daemon with
remote control on that machine and point the desktop app at it:

```bash
codex app-server daemon bootstrap --remote-control
```

Sessions the hub itself creates or resumes are fully controllable: send, steer,
interrupt and approvals.
