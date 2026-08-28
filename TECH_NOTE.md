# EDA Live Alarm Monitor — Technical Note

## Purpose

This utility connects to a Nokia Event-Driven Automation (EDA) API server and prints **live alarm activity** to the terminal as alarms are raised and cleared. It is intended for operators, integrators, and support engineers who want a lightweight, scriptable view of alarm state without opening the full EDA UI.

Two implementations are provided:

| Script | Runtime | Notes |
|--------|---------|--------|
| `alarm_watch.mjs` | Node.js 18+ | No npm dependencies; recommended for quick deployment |
| `eda_alarm_watch.py` | Python 3.11+ | Requires `httpx`, `websockets`, `python-dotenv` |

Both scripts use the same EDA streaming model and produce equivalent console output.

**Documentation:** [README.md](README.md) (quick start) · agent skill `~/.cursor/skills/eda-alarm-watch/`

---

## What the script does

1. **Authenticates** to the EDA Keycloak realm and obtains a bearer access token.
2. **Opens an event WebSocket** to the EDA API (`/events`).
3. **Registers an alarm stream** over HTTP using the EDA Query (EQL) API.
4. **Receives alarm updates** on the WebSocket as JSON messages.
5. **Prints human-readable lines** for each alarm raise and clear, including severity, type, namespace, name, resource, and description.

Example output (timestamp is the alarm's `lastChanged` / original raise from `history`, not connection time):

```text
[2026-08-11 10:15:22] RAISED CRITICAL DefaultInterfaceDown ns=my-namespace name=... resource=...
  This alarm is raised when a Default Interface operational state is in the "down" state

[2026-08-11 10:18:47] CLEARED MAJOR ISLDown ns=my-namespace name=... resource=...
```

By default, only **live** changes are printed after the initial connection. Use `--verbose` to include the initial synchronization snapshot.

---

## Architecture overview

EDA uses a **two-channel streaming pattern**:

```text
┌─────────────┐     HTTPS (register)      ┌──────────────┐
│  Monitor    │ ─────────────────────────►│  EDA API     │
│  script     │     EQL stream setup      │              │
│             │                           │              │
│             │     WSS /events           │              │
│             │ ◄────────────────────────►│  Event bus   │
│             │     control + alarm data  │              │
└─────────────┘                           └──────────────┘
```

| Channel | Protocol | Role |
|---------|----------|------|
| Event WebSocket | `wss://<host>/events` | Session registration, flow control (`next` / `close`), alarm JSON payloads |
| Stream registration | `GET /core/query/v1/eql?...` | Binds the alarm EQL query to the WebSocket session |

Alarm payloads are delivered on the **WebSocket**. The HTTP registration call establishes the subscription; depending on EDA version, it may return a short JSON acknowledgment rather than a long-lived HTTP stream.

---

## WebSocket logic

### 1. Connect

```text
wss://<eda-host>/events
Authorization: Bearer <access_token>
```

TLS verification should match your environment (see [TLS configuration](#tls-configuration)).

### 2. Registration

On connect, the server sends a JSON **register** message containing an `eventclient` identifier:

```json
{
  "type": "register",
  "msg": { "client": "<eventclient-id>" }
}
```

The script stores this ID for all subsequent stream operations.

### 3. Register the alarm stream (HTTP)

After registration, the script opens:

```text
GET /core/query/v1/eql
  ?eventclient=<eventclient-id>
  &stream=current-alarms
  &query=.namespace.alarms.v1.current-alarm
```

| Parameter | Value | Description |
|-----------|--------|-------------|
| `eventclient` | From register message | Links the query stream to the WebSocket session |
| `stream` | `current-alarms` | Logical stream name used in WebSocket `next` / `close` messages |
| `query` | `.namespace.alarms.v1.current-alarm` | EQL table for active (current) alarms |

### 4. Flow control (`next`)

The client must request data by sending **next** messages on the WebSocket:

```json
{ "type": "next", "stream": "current-alarms" }
```

The script sends `next` after processing each update (with a small throttle, default 25 ms) to avoid overwhelming the client or server.

### 5. Unsubscribe (`close`)

To stop a stream:

```json
{ "type": "close", "stream": "current-alarms" }
```

The monitor script keeps the session open until you exit (Ctrl+C).

### 6. Alarm update messages

Typical WebSocket payloads:

```json
{
  "type": "update",
  "stream": "current-alarms",
  "state": "synced",
  "msg": {
    "op": [
      {
        "insert_or_modify": {
          "rows": [
            {
              "id": 42,
              "data": {
                "name": "InterfaceDown-leaf-1-ethernet-1-1",
                "severity": "major",
                "type": "InterfaceDown",
                "namespace": "my-namespace",
                "resource": "leaf-1-ethernet-1-1",
                "description": "...",
                "cleared": false,
                "lastChanged": "2026-08-11T10:15:22Z"
              }
            }
          ]
        }
      }
    ]
  }
}
```

Clears may appear as:

- An **update** row with `"cleared": true` and full alarm fields, or
- A **delete** operation listing row IDs only (the script resolves these using a local cache built from prior raise events).

The script labels events as **RAISED**, **CLEARED**, or (with `--verbose`) **SYNC RAISE** / **SYNC CLEAR** during the initial snapshot.

**Timestamps:** The bracketed time comes from the alarm payload — `lastChanged` for clears, and the earliest non-cleared `history[].lastChanged` for raises (falls back to `lastChanged`). This preserves the original raise time on reconnect sync instead of the connection time.

---

## Authentication

### Method

The scripts use the EDA Keycloak **Resource Owner Password Credentials** grant (OAuth2 password grant):

```text
POST /core/httpproxy/v1/keycloak/realms/eda/protocol/openid-connect/token
Content-Type: application/x-www-form-urlencoded

grant_type=password
client_id=<client-id>
client_secret=<client-secret>
username=<username>
password=<password>
scope=openid
```

A successful response includes `access_token`, which is used for:

- WebSocket connection (`Authorization: Bearer …`)
- EQL stream registration (`Authorization: Bearer …`)

### Required credentials

You need a Keycloak **client** in the `eda` realm with:

- Client ID and client secret
- Password grant enabled (Direct Access Grants / Resource Owner Password Credentials, depending on Keycloak configuration)
- A **user** whose username and password are valid for that client

The user must have EDA RBAC permissions to query alarms in the namespaces you care about.

### Environment variables

Create a `.env` file in the same directory as the script (see `.env.example`):

| Variable | Required | Description |
|----------|----------|-------------|
| `EDA_HOST` | Yes | EDA API base URL, e.g. `https://eda.example.com:9443` (no trailing slash) |
| `EDA_CLIENT_ID` | Yes* | Keycloak client ID |
| `EDA_CLIENT_SECRET` | Yes* | Keycloak client secret |
| `EDA_USERNAME` | Yes* | Username for password grant |
| `EDA_PASSWORD` | Yes* | Password for password grant |
| `EDA_SKIP_TLS_VERIFY` | No | Set `true` for lab clusters with self-signed certificates |
| `EDA_VERIFY_SSL` | No | Set `false` to skip TLS verification (alternative to `EDA_SKIP_TLS_VERIFY`) |
| `EDA_STREAM_NEXT_INTERVAL_MS` | No | Minimum milliseconds between WebSocket `next` messages (default: `25`) |
| `EDA_TOKEN_REFRESH_BUFFER_SECONDS` | No | Re-authenticate this many seconds before JWT expiry (default: `60`) |
| `EDA_WS_RECONNECT_DELAY_MS` | No | Delay before WebSocket reconnect after disconnect (default: `2000`) |
| `EDA_STREAM_KEEPALIVE_SEC` | No | Send periodic `next` on idle streams to keep flow control alive (default: `30`; `0` disables) |
| `EDA_STREAM_STALE_SEC` | No | Reconnect if no WebSocket activity for this many seconds (default: `300`; `0` disables) |
| `EDA_HEALTH_LOG_SEC` | No | Log a `[health]` line every N seconds for external monitoring (default: `0` = disabled) |
| `EDA_WS_PING_INTERVAL_SEC` | No | WebSocket ping interval for Python client only (default: `20`; `0` disables) |
| `EDA_USE_STATIC_TOKEN` | No | Set `true` with `EDA_TOKEN` to use a fixed bearer token instead of password grant (not recommended for OSS) |
| `EDA_TOKEN` | No | Only used when `EDA_USE_STATIC_TOKEN=true`; otherwise ignored so password grant can auto-renew |

\*Alternatively, the scripts accept `EDA_MCP_CLIENT_ID`, `EDA_MCP_CLIENT_SECRET`, `EDA_MCP_USER`, and `EDA_MCP_PASS` if you already use those names in another tool.

Optional overrides for password grant (without changing client credentials):

| Variable | Description |
|----------|-------------|
| `EDA_ALARM_USERNAME` | Username used for alarm monitor authentication |
| `EDA_ALARM_PASSWORD` | Password used for alarm monitor authentication |

### Verifying authentication

Before running the full monitor, test credentials:

```bash
node alarm_watch.mjs --test-auth
```

This probes configured credential profiles against the token endpoint and reports which combination succeeds. Fix `.env` based on the result.

### OAuth vs password grant

This monitor uses **Keycloak password grant** for headless, long-running operation. Tokens are renewed automatically:

1. On first connect via password grant (`grant_type=password`).
2. Before JWT expiry via Keycloak `refresh_token` when the server returns one.
3. If refresh fails, via password grant again.

EDA web applications often use **browser OAuth** (redirect login). Settings such as `EDA_WEB_AUTH=true` in a copied `.env` do not affect this script — only client ID, client secret, and a password-grant user are used.

If `EDA_TOKEN` is present in `.env` (for example copied from another tool), it is **ignored** unless you set `EDA_USE_STATIC_TOKEN=true`. Static tokens cannot auto-renew and are not suitable for continuous OSS feeds.

---

## Prerequisites

- Network access to the EDA API ingress (HTTPS and WSS on the same host)
- Keycloak client credentials and a user authorized to read alarm data
- One of:
  - **Node.js 18+** (for `alarm_watch.mjs`), or
  - **Python 3.11+** with pip (for `eda_alarm_watch.py`)

---

## Installation

### Node.js (recommended)

1. Copy the script bundle to a directory on the client machine:
   - `alarm_watch.mjs`
   - `.env.example`
2. Create `.env` from the example and set your environment values.
3. No `npm install` is required.

### Python

1. Copy the script bundle:
   - `eda_alarm_watch.py`
   - `requirements.txt`
   - `.env.example`
2. Create a virtual environment and install dependencies:

```bash
python3 -m venv .venv
source .venv/bin/activate   # Linux/macOS
pip install -r requirements.txt
```

3. Create `.env` from `.env.example`.

---

## Running the monitor

### Node.js

```bash
node alarm_watch.mjs              # live raises/clears only
node alarm_watch.mjs --verbose    # include initial snapshot
node alarm_watch.mjs --test-auth  # verify credentials only
```

### Python

```bash
python eda_alarm_watch.py
python eda_alarm_watch.py --verbose
```

Stop the monitor with **Ctrl+C**.

---

## Long-running operation and OSS integration

The monitor is designed to run continuously as an alarm feed for OSS correlation and automation. It does not exit on transient network or auth failures.

### What keeps the connection healthy

EDA event streaming uses **application-level flow control**, not passive listening:

1. After each alarm update, the client sends `{ "type": "next", "stream": "current-alarms" }` to request the next batch (throttled by `EDA_STREAM_NEXT_INTERVAL_MS`).
2. When no alarms change for a long time, a **keepalive** timer still sends `next` periodically (`EDA_STREAM_KEEPALIVE_SEC`, default 30 seconds). This prevents idle streams from stalling.
3. The WebSocket session receives a new `eventclient` on each connect; the HTTP EQL registration must be repeated after every reconnect.

### Automatic recovery

| Mechanism | Behaviour |
|-----------|-----------|
| Token refresh | JWT expiry is decoded; Keycloak `refresh_token` or password grant runs before expiry. The **WebSocket stays open** — bearer auth is only used at handshake; renewing in memory avoids re-syncing `current-alarms` on reconnect. HTTP registration retries use the new token on 401. |
| WebSocket reconnect | On close or error, the client waits (`EDA_WS_RECONNECT_DELAY_MS`) and reconnects, re-registers `current-alarms`, and resumes listening. |
| Stale watchdog | If no WebSocket message arrives for `EDA_STREAM_STALE_SEC` (default 5 minutes), the connection is closed and re-established. |
| Registration retry | HTTP 401 on stream registration triggers token refresh and one retry; persistent failure closes the socket for reconnect instead of exiting the process. |

### Health visibility for external monitors

Set `EDA_HEALTH_LOG_SEC=300` to emit a periodic line such as:

```text
[health] ws=open eventclient=abc123 idle=12s cached=4
```

Pipe stdout to your log aggregator or wrap the process with a supervisor (systemd, Kubernetes sidecar, etc.) that restarts the container only if the process itself exits.

### WebSocket ping vs EDA `next`

The Python client optionally sends standard WebSocket pings (`EDA_WS_PING_INTERVAL_SEC`). The Node.js client relies on EDA `next` keepalive and stale detection. Both approaches align with how the EDA VS Code extension maintains stream sessions.

### Static `EDA_TOKEN` (not recommended)

Only set `EDA_USE_STATIC_TOKEN=true` with `EDA_TOKEN` for short manual tests. For unattended OSS operation, use password grant credentials in `.env` and leave `EDA_TOKEN` unset (or ignored).

---

## TLS configuration

Lab and PoC clusters frequently use certificates that are not trusted by default OS trust stores.

| Setting | Effect |
|---------|--------|
| `EDA_SKIP_TLS_VERIFY=true` | Disables TLS certificate verification for HTTPS and WSS |
| `EDA_VERIFY_SSL=false` | Same behavior (compatible with other EDA tooling) |

Production deployments should use properly trusted certificates and leave verification enabled.

---

## Troubleshooting

| Symptom | Likely cause | Action |
|---------|----------------|--------|
| `fetch failed` | API unreachable or TLS rejection | Confirm `EDA_HOST`, firewall, and TLS settings |
| `HTTP 401 invalid_grant` | Wrong username/password for password grant | Run `--test-auth`; verify Keycloak user and client |
| `HTTP 401 unauthorized_client` | Wrong client ID or secret | Confirm client credentials in Keycloak |
| WebSocket connects but no alarms | No active alarms, or RBAC limits namespace visibility | Generate a test alarm; verify user namespace permissions |
| Connection drops every ~5 minutes | Server closed WebSocket on auth expiry | Password grant auto-renew runs in background; reconnect only if server closes the socket |
| Frequent reconnects with `stale` | Very quiet alarm environment and low keepalive | Increase `EDA_STREAM_STALE_SEC` or confirm keepalive is enabled |
| Duplicate or sparse CLEARED lines | Normal stream behavior (update + delete for same alarm) | Recent script versions cache row IDs to reduce noise |

---

## EQL reference

| Use | EQL path |
|-----|----------|
| WebSocket stream (this tool) | `.namespace.alarms.v1.current-alarm` |
| General alarm query (EQL API) | `.namespace.alarms.v1.alarm` with filters, e.g. `where (cleared = "false")` |

The stream name `current-alarms` is the logical channel name on the event WebSocket, not the EQL path itself.

---

## Security notes

- Store `.env` securely; it contains client secrets and passwords.
- Do not commit `.env` to source control.
- Bearer tokens are short-lived; this tool renews them automatically via password grant and Keycloak refresh tokens.
- Use least-privilege Keycloak users and EDA RBAC roles for monitoring accounts.

---

## Related EDA interfaces

This monitor follows the same event streaming model used by the EDA VS Code extension and other EDA API clients: WebSocket session at `/events`, stream registration via OpenAPI-discovered endpoints, and EQL-backed operational queries.

For full API details, refer to the OpenAPI specifications published by your EDA installation (`/openapi/v3`) and the Nokia EDA product documentation for alarms and the EDA Query Language (EQL).

---

## File reference

| File | Description |
|------|-------------|
| `alarm_watch.mjs` | Node.js live alarm monitor |
| `eda_alarm_watch.py` | Python live alarm monitor |
| `.env.example` | Template environment configuration |
| `requirements.txt` | Python dependencies |
| `TECH_NOTE.md` | This document |
