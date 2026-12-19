<h1 align="center">
  <img src="web/public/logos/bitsocial.webp" alt="" width="52" align="middle">
  <img src="docs/readme/wordmark.svg" alt="Bitsocial Stats" width="232" align="middle">
</h1>

<p align="center">See which communities are online and compare posting activity across 5chan and Seedit.</p>

<p align="center">
  <strong><a href="https://stats.bitsocial.net/">Live dashboard</a></strong> ·
  <a href="https://stats.bitsocial.net/5chan">5chan</a> ·
  <a href="https://stats.bitsocial.net/seedit">Seedit</a> ·
  <a href="https://stats.bitsocial.net/downloads">Data</a> ·
  <a href="web/README.md">API</a>
</p>

<a href="https://stats.bitsocial.net/?range=30d">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/readme/network-dark.png">
    <img src="docs/readme/network-light.png" width="100%" alt="The 30-day Bitsocial dashboard compares 5chan and Seedit posts, active users and community availability.">
  </picture>
</a>

Select a board or community to see its uptime, peers and posts over time. The monitor checks each listed community and the services the apps depend on. You can explore the same data offline by restoring a public archive.

## Restore the public dashboard

Start Docker with Compose v2 and install Git and Python 3.10+. From a fresh directory, run

```sh
git clone https://github.com/bitsocialnet/bitsocial-stats.git
cd bitsocial-stats
python3 deploy/import_history.py
```

Open [All time](http://127.0.0.1:3302/?range=all). The importer verifies the latest ZIP against
the [public index](https://stats.bitsocial.net/api/v1/archives), checks each file and starts a
read-only dashboard on loopback. The first build needs internet access. After that the viewer
uses only local data. No Cloudflare account, API key, Prometheus or Grafana is required.
Stop it with `python3 deploy/import_history.py --stop`.

### Keep an independent copy

Save the [full ZIP](https://stats.bitsocial.net/downloads/all.zip), its
[SHA-256 checksum](https://stats.bitsocial.net/downloads/SHA256SUMS) and a copy of this repository.
For offline recovery also save the built image with
`docker save -o viewer.tar stats-archive-web`. On a compatible machine run
`docker load -i viewer.tar`, import with `--no-start`, then
`docker compose -p stats-archive -f compose.archive.yaml up -d --no-build --wait`.

```sh
# Use the digest saved with your ZIP, since the full export changes daily.
python3 deploy/import_history.py /path/to/bitsocial-stats-all.zip --sha256 YOUR_SAVED_DIGEST
# Or add individual months from the site, then restart from the local data.
python3 deploy/import_history.py --month 2026-11 --month 2026-12 --no-start
python3 deploy/import_history.py --existing
```

The importer accepts multiple local ZIPs and one `--sha256` per ZIP in the same order.
It leaves identical days alone and refuses to overwrite conflicting days. Use `--data PATH`
for a separate copy. The default `.stats-archive/` contains hourly charts in `history/`
and higher-resolution counts for analysis in `minutes/`. Each gzip file holds one UTC day
named by midnight in Unix seconds. Hourly columns have 24 slots. Minute files pair
`timestamps` in milliseconds with equal-length arrays in `series`. Missing readings are
absent or null. The dashboard shows the last recorded hour. Live-only details such as
peer locations and probe diagnostics are excluded. A ZIP preserves the public measurements,
without private monitor files, raw Prometheus blocks or operator configuration.

### Continue collecting

Stop the viewer first. Run `python3 deploy/import_history.py --existing --live` to start
the local IPFS node, monitor, Prometheus, web server and an hourly chart writer. This mode
needs network access and free loopback ports 3301, 3302 and 9091. The long ranges combine
imported history with local measurements. Recent ranges fill as this monitor collects
data. The first new hourly entry is written after the hour closes. Keep backups of the data
directory and Docker volumes. The local stack does not publish new ZIPs or back up to R2.
Stop with `python3 deploy/import_history.py --live --stop` to keep the data.

To fill gaps after collecting your own readings, stop the live stack, run
`python3 deploy/import_history.py --keep-existing --no-start`, then restart with
`python3 deploy/import_history.py --existing --live`. This imports missing files from the
latest archive and reports any differing local files kept. Each existing day stays intact,
including gaps within that day. Use `--data` with a new directory for an exact mirror.

## What Lives Here

This stack moved here with its history from the `stats/` directory of the [`bitsocial-web`](https://github.com/bitsocialnet/bitsocial-web) monorepo.

```text
web/         Public stats dashboard (Vite + React) and its read-only API server
monitor/     Network monitor feeding Prometheus, Grafana and the dashboard
shared/      PromQL shared by the dashboard and the Grafana dashboard generator
grafana/     Operator dashboards, provisioning and the dashboard generator
prometheus/  Prometheus scrape configuration
deploy/      Production Compose file, Caddy block and the VPS deploy receiver
compose.yaml Local Docker Compose stack
scripts/     Local launchers, build checks and agent tooling
```

The monitor and the dashboard server are built into one Docker image ([`monitor/Dockerfile`](./monitor/Dockerfile)). Public traffic reaches the dashboard, which queries Prometheus with a fixed set of queries; Grafana runs on the VPS loopback for operators only. See [`web/README.md`](./web/README.md), [`monitor/README.md`](./monitor/README.md) and [`grafana/README.md`](./grafana/README.md) for each part.

## Getting Started

Use the pinned Node.js version from [`.nvmrc`](./.nvmrc), Yarn 4 via Corepack, and Docker for the full stack.

```bash
nvm install && nvm use
corepack enable
corepack yarn install
corepack yarn start
```

`yarn start` brings up the local Compose stack, waits for the dashboard and serves it at `https://stats.bitsocial.localhost` through Portless (`PORTLESS=0` skips Portless). It creates `.env` from [`.env.example`](./.env.example) on first run. Ctrl+C stops the containers; their data stays in Docker volumes.

## Common Commands

```bash
corepack yarn start                  # Docker stack + dashboard on a Portless URL
corepack yarn start:stats-web        # dashboard with hot reload, API proxied to STATS_API_URL
corepack yarn start:stats-monitor    # the monitor alone
corepack yarn stats:up               # docker compose up --build
corepack yarn stats:down
corepack yarn stats:logs
corepack yarn build:verify           # checks selected from the current diff
corepack yarn build:stats-web        # typecheck + dashboard build
corepack yarn build:stats-monitor    # syntax check of every monitor file
corepack yarn build:stats-dashboards # regenerate Grafana dashboards and monitor snapshots
corepack yarn test
corepack yarn lint
corepack yarn typecheck
corepack yarn format:check
corepack yarn deps:check-pinned
corepack yarn deps:check-hardened
```

## Deployment

Every push to `master` deploys to the VPS through [`.github/workflows/deploy-stats.yml`](./.github/workflows/deploy-stats.yml) and the forced-command receiver in [`deploy/deploy-from-github.sh`](./deploy/deploy-from-github.sh), once the `STATS_DEPLOY_ENABLED` repository variable is `true`. Host layout, required secrets, Caddy and Grafana access are in [`deploy/README.md`](./deploy/README.md).

## Contributing

[![Commitizen friendly](https://img.shields.io/badge/commitizen-friendly-brightgreen.svg)](http://commitizen.github.io/cz-cli/)

Agent and contributor workflow rules are in [`AGENTS.md`](./AGENTS.md). Use Conventional Commits (`corepack yarn commit` runs Commitizen).

## License

[![License](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](./LICENSE)

[AGPL-3.0](./LICENSE). [Logo by Bitsocial](https://github.com/bitsocialnet/assets), licensed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
