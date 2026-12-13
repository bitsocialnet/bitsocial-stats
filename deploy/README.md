## Bitsocial VPS Deploy

This deployment layout assumes the repo is synced to `/srv/bitsocial-web/current/stats` on the VPS, where the `bitsocial-web` monorepo used to keep its `stats/` directory. The VPS hosts the stats stack (monitor, Prometheus, the stats dashboard and Grafana) and serves `stats.bitsocial.net` directly; the public apex site and docs stay on Vercel.

### Expected host layout

- repo checkout: `/srv/bitsocial-web/current/stats` (the revision files `.deploy-revision` and `.deploy-verified-revision` stay one level up, in `/srv/bitsocial-web/current`)
- host Caddy config: `/etc/caddy/Caddyfile`
- newsletter/listmonk remains on `newsletter.bitsocial.net` via `127.0.0.1:9000`
- newsletter gateway API traffic under `/api/bitsocial/*` goes to `127.0.0.1:9011`
- `stats.bitsocial.net` is served directly by VPS Caddy with automatic HTTPS (A record → this host)
- Caddy proxies `stats.bitsocial.net` to the stats dashboard service on `127.0.0.1:3302` ([`web`](../web)), which serves `/`, `/5chan`, `/seedit`, its read-only `/api/v1/` API, and redirects for the old Grafana shared-dashboard links
- Grafana is no longer exposed publicly; it listens on `127.0.0.1:3300` for operators (see [Grafana access](#grafana-access))
- Compose binds Grafana, the monitor and the dashboard to the fixed loopback ports `3300`, `3301` and `3302`. The Caddyfile and the deploy receiver's health checks use these ports, so `deploy/.env` cannot change them
- legacy `bitsocial.net/stats/*` URLs are 308-redirected by Vercel to `stats.bitsocial.net/*`; the old `:8080` origin is retired

### Automatic GitHub deployment

Every push to `master` runs [`.github/workflows/deploy-stats.yml`](../.github/workflows/deploy-stats.yml). The workflow uses the protected `stats-production` environment and a forced-command SSH key that can only request deployment of an exact commit SHA.

The server-side receiver is installed at `/usr/local/sbin/bitsocial-stats-deploy` from [`deploy-from-github.sh`](./deploy-from-github.sh). It downloads the matching public GitHub archive of `bitsocialnet/bitsocial-stats`, synchronizes it to `/srv/bitsocial-web/current/stats`, preserves `deploy/.env` there, writes the synced SHA to `/srv/bitsocial-web/current/.deploy-revision`, rebuilds the Docker Compose stack (the `web` service runs from the monitor image, which also builds the dashboard), refreshes the shared Grafana dashboards, runs health checks against the monitor, Grafana and the dashboard, installs the host Caddyfile when it changed (see [Activating Caddy](#activating-caddy)), and writes the SHA to `/srv/bitsocial-web/current/.deploy-verified-revision` once all of that passed. There is no automatic rollback: after a failed deploy `/srv/bitsocial-web/current/stats` holds the revision named in `/srv/bitsocial-web/current/.deploy-revision` (the containers run it too if the deploy got past `docker compose up`), and `.deploy-verified-revision` still names the last one that passed its checks. An empty `.deploy-verified-revision` means no deploy has passed yet.

Required configuration:

- repository variable: `STATS_DEPLOY_ENABLED` set to `true` (any other value, or none, skips the deploy job)
- `stats-production` environment variable: `STATS_DEPLOY_HOST`
- `stats-production` environment secret: `STATS_DEPLOY_SSH_KEY`
- `stats-production` environment secret: `STATS_DEPLOY_KNOWN_HOSTS`

The SSH public key on the server must use this forced command and restrictions:

```text
command="/usr/local/sbin/bitsocial-stats-deploy",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty,no-user-rc ssh-ed25519 ... github-actions:bitsocial-stats-production
```

### Manual sync fallback

If GitHub Actions is unavailable, regenerate the stats dashboards from the current default community lists and sync the repo from a local checkout. Keep the `/deploy/.env` exclude: without it `--delete` removes the host's protected environment file:

```bash
yarn build:stats-dashboards
```

```bash
rsync -az --delete \
  --exclude '.git' \
  --exclude 'node_modules' \
  --exclude '.yarn' \
  --exclude '.playwright-cli' \
  --exclude '.firecrawl' \
  --exclude 'monitor/scripts' \
  --exclude '/deploy/.env' \
  ./ root@HOST:/srv/bitsocial-web/current/stats/
```

### Starting the stats stack

On the VPS:

```bash
cd /srv/bitsocial-web/current
cp stats/deploy/.env.example stats/deploy/.env
$EDITOR stats/deploy/.env
docker compose -f stats/deploy/compose.yaml up -d --build
```

Set `BITSOCIAL_STATS_TELEGRAM_BOT_TOKEN` and `BITSOCIAL_STATS_TELEGRAM_CHAT_ID` in
`deploy/.env` to enable Telegram alerts for service probes. Leave them blank to keep
dashboard-only monitoring.

### Activating Caddy

On the production VPS, `/etc/caddy/Caddyfile` also serves sites that are not in this repository and holds private configuration, so it must never be replaced with `deploy/Caddyfile`. Apply stats changes by editing only its `stats.bitsocial.net` block to match the repository's, keeping a copy to restore if the reload fails:

```bash
cp /etc/caddy/Caddyfile /root/Caddyfile.before
$EDITOR /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
systemctl reload caddy
```

Do not record the edited file's hash in `/var/lib/bitsocial-stats-deploy/caddyfile.sha256`. A recorded hash marks the file as receiver-managed, and the next deploy would replace it with the repository copy and drop the other sites.

After the stack passes its health checks, the deploy receiver installs `deploy/Caddyfile` to `/etc/caddy/Caddyfile` only on a host whose file it recognizes: one of the Caddyfiles the repository committed for `stats.bitsocial.net` before deploys managed it, or the one it last installed (its hash is kept in `/var/lib/bitsocial-stats-deploy/caddyfile.sha256`). It validates the release's copy, swaps it in, reloads Caddy and restores the previous file if the reload fails. Any other file is left alone, and the deploy log says so with the file's hash. On the production VPS that log line appears on every deploy and is expected.

The receiver installs the release's copy of itself right after syncing the tree, before the health checks, so a change to the receiver takes effect from the following deploy, even when this one fails its checks. The GitHub workflow verifies whichever of the two sites is public.

### Grafana access

Grafana keeps running with the provisioned dashboards for ad-hoc queries, but only on the VPS loopback. Reach it through an SSH tunnel and log in with the admin credentials from `deploy/.env`:

```bash
ssh -L 3300:127.0.0.1:3300 root@HOST
# then open http://127.0.0.1:3300/login
```

### Smoke checks

Verify the public stats subdomain:

```bash
curl -I https://stats.bitsocial.net/
curl -I https://stats.bitsocial.net/5chan
curl -I https://stats.bitsocial.net/seedit
curl -fsS "https://stats.bitsocial.net/api/v1/overview?range=6h" | head -c 300
curl -I https://stats.bitsocial.net/public-dashboards/fa6f2225e0ea98e116fb6f85d84e0186
curl -fsS http://127.0.0.1:9091/api/v1/targets
curl -fsS http://127.0.0.1:3301/metrics/prometheus | grep bitsocial_stats_service_probe_last_success
```

`/`, `/5chan`, and `/seedit` should return `200` with the dashboard, the overview API should return JSON, and the old shared-dashboard link should return a `301` to `/5chan`.

Once the stack is up, verify Grafana bootstrapped its dashboards and left the login-protected app closed off:

```bash
curl -I http://127.0.0.1:3300/login
curl -I http://127.0.0.1:3300/public-dashboards/e9277bcc0c421ddcacd29f591466678c
curl -I http://127.0.0.1:3300/public-dashboards/fa6f2225e0ea98e116fb6f85d84e0186
curl -I http://127.0.0.1:3300/public-dashboards/c770d7565c18df52dd26461c9191e05d
curl -i http://127.0.0.1:3300/api/ds/query
```

The shared dashboard URLs should return `200` on the loopback, while direct Grafana API access without a login should return `401`.

After Vercel deploy (legacy path redirects):

```bash
curl -I https://bitsocial.net/
curl -I https://bitsocial.net/stats/
curl -I https://bitsocial.net/stats/5chan
```

The legacy `/stats` paths on `bitsocial.net` should return `308` redirects to the matching URLs on `stats.bitsocial.net`.

### Long-term history

The private archive runs once per hour on the Docker host. It needs Python 3.12, boto3
(`python3-boto3` on Ubuntu) and `zstd`. Its service reads the monitor volume, closed Prometheus
blocks and cached HTTP documents from the web service on loopback. No R2 credentials enter the
containers. The existing monitor exports volume holds the small chart cache, mounted read-only
in the web service. Only public numeric series appear in the chart files.

Configure a private R2 Standard bucket without expiration and a bucket-scoped Object Read & Write
token. Put `R2_BUCKET`, `R2_ENDPOINT` (S3 account URL), `R2_ACCESS_KEY_ID` and
`R2_SECRET_ACCESS_KEY` in `/etc/bitsocial-stats-archive.env` (root, mode 0600). Keep this file
outside the checkout and Docker build context. On a running deployment, as root:

```sh
cd /srv/bitsocial-web/current/stats/deploy
install -d -m 0700 /var/lib/bitsocial-stats-archive
install -m 0644 bitsocial-stats-archive.{service,timer} /etc/systemd/system/
systemctl daemon-reload
# First deployment only. Import older counters from surviving monitor files.
systemd-run --wait --collect -p EnvironmentFile=/etc/bitsocial-stats-archive.env \
  -p Nice=15 -p IOSchedulingClass=idle /usr/bin/python3 -B "$PWD/archive.py" --bootstrap
systemctl enable --now bitsocial-stats-archive.timer
```

The ordinary GitHub deploy updates the Python source. Reinstall units when changing them.
The timer runs six minutes past the hour. Chart files store the last completed hourly readings.
The initial import also uses two-hour Prometheus charts and monitor snapshots from before hourly
charts were available. Older monitor data cannot establish availability. Chart revisions in
`charts/v1/` and zstd-compressed tar files in `raw/v1/monitor/` (one per completed UTC hour) and
`raw/v1/prometheus/` (normally one per compacted 18-hour block) are write-once. Every new object
is read back and compared by SHA-256 before recording success. Raw data includes internal diagnostics,
so never expose the bucket. No remote expiration or deletion is performed by the job.

On the production host the existing daily monitor pruning service uses
`/etc/systemd/system/bitsocial-stats-monitor-history-prune.service.d/verified-retention.conf`
from this directory. Install this drop-in only after a verified initial run. It retains seven
complete days locally and blocks pruning when the R2 heartbeat is stale or a candidate hour
has no verified receipt. Prometheus still keeps 15 days.

Check `journalctl -u bitsocial-stats-archive` and the timestamps in `charts-ok` (last closed sample)
and `r2-ok` (last verified job) under `/var/lib/bitsocial-stats-archive`. Retry with
`systemctl start bitsocial-stats-archive`. Local capture continues before the remote step if R2 is
unavailable. Repair failures before the shorter of the local retention windows expires.
For a replacement VPS, restore the chart files **before** enabling the timer and avoid reusing
receipt files from a different bucket. Run against an empty staging directory:

```sh
systemd-run --wait --collect -p EnvironmentFile=/etc/bitsocial-stats-archive.env \
  /usr/bin/python3 -B "$PWD/archive.py" --restore /var/lib/bitsocial-stats-archive/restored
```

This checks the newest revision of each day. Install those files in the empty
`/var/lib/docker/volumes/deploy_bitsocial-stats-monitor-exports/_data/history/` directory.
The web server refreshes its cache automatically. To inspect raw data, extract individual objects
with `tar --zstd -xf` in an isolated directory. Never unpack into a live Prometheus volume.
Test locally with `python3 -B -m unittest discover -s deploy` (requires zstd).

## Public downloads

After the private hourly job has verified the chart days and monitor hours, run the following
from the deployed `deploy/` directory as root. Keep the bucket private. The web container
receives a read-only catalog with expiring GET links to individual public ZIPs. It needs no
storage credentials. The scheduled exporter uses the existing bucket credentials.

```sh
install -m 0644 bitsocial-stats-public.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl start bitsocial-stats-public.service
systemctl enable --now bitsocial-stats-public.timer
journalctl -u bitsocial-stats-public.service -n 15
```

At minute 30 UTC the job checks for a completed previous day and retries missed runs.
Only public numeric columns and timestamps are encoded. The first run reads archived
monitor hours. Later runs cache daily projections under `public-minutes/` and assemble
ZIPs under `public-zips/` in the private archive directory. Completed months use
create-only R2 keys. Two alternating slots hold the full and current ZIPs. A failed
verification leaves the previous catalog in place. GET links expire after six days.
If downloads stop advancing, check both archive jobs and the free space for these caches.
The publisher accepts `--prepare` for local assembly and `--force` to refresh links.

Check [the public index](https://stats.bitsocial.net/api/v1/archives) and compare an actual
download against [the sums](https://stats.bitsocial.net/downloads/SHA256SUMS). Keep only the
stable site links in scripts. Redirect targets are temporary. See
[restoring the public dashboard](../README.md#restore-the-public-dashboard) for an independent restore.
