# eda-alarm-watch

Live Nokia EDA alarm monitor for continuous OSS feeds — WebSocket event stream + `current-alarms` EQL registration.

## Scripts

| File | Runtime |
|------|---------|
| `alarm_watch.mjs` | Node.js 18+ (no npm dependencies) |
| `eda_alarm_watch.py` | Python 3.11+ (`httpx`, `websockets`, `python-dotenv`) |

## Quick start

1. Copy `.env.example` to `.env` and set `EDA_HOST`, client credentials, and password-grant user.
2. Run:

```bash
node alarm_watch.mjs
```

3. Optional: `node alarm_watch.mjs --test-auth` to verify Keycloak password grant.

Authentication uses **password grant with automatic token renewal** (`refresh_token` when available). `EDA_TOKEN` from other tools is ignored unless `EDA_USE_STATIC_TOKEN=true`.

## Documentation

| Doc | Audience |
|-----|----------|
| **[TECH_NOTE.md](TECH_NOTE.md)** | Integrators / customers — architecture, auth, reliability, troubleshooting |
| **[README.md](README.md)** | This file — quick orientation |

Agent skill: `~/.cursor/skills/eda-alarm-watch/SKILL.md`

EDA ClusterNotifier → Discord is **not** this repo. Zscaler TLS on `eda-notifier` is skill **eda-mcp** (`fix_eda_proxy_ca_trust.sh` + mutating webhook). Do not patch that Deployment.

## Reliability (OSS)

Designed for unattended operation: token refresh, WebSocket auto-reconnect, periodic `next` keepalive, stale-connection watchdog. See `TECH_NOTE.md` § Long-running operation and `.env.example` for tunables.

## WSL

Prefer native path `/home/clab/eda-alarm-watch` (not `/mnt/c/...`). Use `install_to_wsl.sh` from Windows project copy.
