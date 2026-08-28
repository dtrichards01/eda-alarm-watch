#!/usr/bin/env python3
"""Live EDA alarm monitor via WebSocket + stream registration.

Connects to the EDA event WebSocket (wss://<host>/events), registers the
``current-alarms`` EQL stream, and prints alarm raises and clears as they arrive.

Usage:
  python eda_alarm_watch.py
  python eda_alarm_watch.py --verbose   # include initial sync snapshot lines

Environment (or .env in this directory):
  EDA_HOST, EDA_CLIENT_ID, EDA_CLIENT_SECRET, EDA_USERNAME, EDA_PASSWORD
  EDA_SKIP_TLS_VERIFY=true
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import os
import ssl
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlparse

import httpx
import websockets
from dotenv import load_dotenv

STREAM_CURRENT_ALARMS = "current-alarms"
ALARM_EQL = ".namespace.alarms.v1.current-alarm"

# ANSI colours for terminal output
RESET = "\033[0m"
DIM = "\033[2m"
BOLD = "\033[1m"
RED = "\033[31m"
YELLOW = "\033[33m"
GREEN = "\033[32m"
CYAN = "\033[36m"
MAGENTA = "\033[35m"


def _env_bool(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _severity_colour(severity: str) -> str:
    s = severity.lower()
    if s in {"critical", "major"}:
        return RED
    if s in {"minor", "warning"}:
        return YELLOW
    return CYAN


def _now_local() -> str:
    return datetime.now().astimezone().strftime("%Y-%m-%d %H:%M:%S")


def _parse_alarm_time(raw: Any) -> datetime | None:
    if raw in (None, ""):
        return None
    text = str(raw).strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = f"{text[:-1]}+00:00"
    try:
        return datetime.fromisoformat(text).astimezone()
    except ValueError:
        return None


def _format_alarm_time(dt: datetime) -> str:
    return dt.astimezone().strftime("%Y-%m-%d %H:%M:%S")


def _alarm_event_time(alarm: dict[str, Any], action: str) -> str:
    is_clear = "CLEAR" in action.upper() or bool(alarm.get("cleared"))

    if is_clear:
        cleared_at = _parse_alarm_time(alarm.get("lastChanged"))
        if cleared_at:
            return _format_alarm_time(cleared_at)
        return _now_local()

    history = alarm.get("history")
    if isinstance(history, list) and history:
        earliest: datetime | None = None
        for entry in history:
            if not isinstance(entry, dict) or entry.get("cleared"):
                continue
            ts = _parse_alarm_time(entry.get("lastChanged"))
            if ts and (earliest is None or ts < earliest):
                earliest = ts
        if earliest:
            return _format_alarm_time(earliest)

    last_changed = _parse_alarm_time(alarm.get("lastChanged"))
    if last_changed:
        return _format_alarm_time(last_changed)
    return _now_local()


def _get_ops(msg: dict[str, Any]) -> list[Any]:
    op = msg.get("op") or msg.get("Op")
    return op if isinstance(op, list) else []


def _get_insert_or_modify(op: dict[str, Any]) -> dict[str, Any] | None:
    for key in ("insert_or_modify", "Insert_or_modify", "insertOrModify", "InsertOrModify"):
        val = op.get(key)
        if isinstance(val, dict):
            return val
    return None


def _get_delete(op: dict[str, Any]) -> dict[str, Any] | None:
    for key in ("delete", "Delete"):
        val = op.get(key)
        if isinstance(val, dict):
            return val
    return None


def _get_rows(insert_or_modify: dict[str, Any]) -> list[Any]:
    rows = insert_or_modify.get("rows") or insert_or_modify.get("Rows")
    return rows if isinstance(rows, list) else []


def _get_delete_ids(delete_op: dict[str, Any]) -> list[Any]:
    ids = delete_op.get("ids") or delete_op.get("Ids")
    return ids if isinstance(ids, list) else []


def _decode_jwt_expiry_ms(token: str) -> float | None:
    try:
        part = token.split(".")[1]
        if not part:
            return None
        padding = "=" * (-len(part) % 4)
        payload = json.loads(base64.urlsafe_b64decode(part + padding))
        exp = payload.get("exp")
        if isinstance(exp, (int, float)):
            return float(exp) * 1000.0
    except Exception:
        return None
    return None


def _alarm_namespace(alarm: dict[str, Any]) -> str:
    return (
        str(alarm.get(".namespace.name") or alarm.get("namespace.name") or alarm.get("namespace") or "")
    )


def _use_static_token() -> bool:
    raw = os.getenv("EDA_USE_STATIC_TOKEN", "").strip().lower()
    return raw in {"1", "true", "yes", "on"}


def _apply_token_response(auth: "EdaAuth", data: dict[str, Any], now_ms: float | None = None) -> None:
    token = str(data.get("access_token") or "")
    if not token:
        raise RuntimeError("No access_token in auth response")
    auth.token = token
    refresh = data.get("refresh_token")
    if refresh:
        auth.refresh_token = str(refresh)
    now = now_ms if now_ms is not None else time.time() * 1000.0
    jwt_exp = _decode_jwt_expiry_ms(auth.token)
    if jwt_exp:
        auth.token_expires_at = jwt_exp
    elif isinstance(data.get("expires_in"), (int, float)) and data["expires_in"] > 0:
        auth.token_expires_at = now + float(data["expires_in"]) * 1000.0
    else:
        auth.token_expires_at = now + 5 * 60 * 1000.0


class EdaAuth:
    def __init__(
        self,
        base_url: str,
        client_id: str,
        client_secret: str,
        username: str,
        password: str,
        verify_tls: bool,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.client_id = client_id
        self.client_secret = client_secret
        self.username = username
        self.password = password
        self.verify_tls = verify_tls
        self.token = ""
        self.token_expires_at = 0.0
        self.refresh_token = ""
        self._kc_url = f"{self.base_url}/core/httpproxy/v1/keycloak"

    async def _request_token(self, data: dict[str, str]) -> dict[str, Any]:
        token_url = f"{self._kc_url}/realms/eda/protocol/openid-connect/token"
        async with httpx.AsyncClient(verify=self.verify_tls, timeout=60.0) as client:
            response = await client.post(
                token_url,
                data=data,
                headers={"Content-Type": "application/x-www-form-urlencoded"},
            )
            if response.status_code != 200:
                raise RuntimeError(
                    f"HTTP {response.status_code} — {response.text[:500]}"
                )
            payload = response.json()
            if not payload.get("access_token"):
                raise RuntimeError("Authentication succeeded but no access_token returned")
            return payload

    async def _password_grant(self, username: str, password: str) -> dict[str, Any]:
        return await self._request_token(
            {
                "grant_type": "password",
                "client_id": self.client_id,
                "client_secret": self.client_secret,
                "username": username,
                "password": password,
                "scope": "openid",
            }
        )

    async def _refresh_grant(self) -> dict[str, Any]:
        return await self._request_token(
            {
                "grant_type": "refresh_token",
                "client_id": self.client_id,
                "client_secret": self.client_secret,
                "refresh_token": self.refresh_token,
            }
        )

    async def authenticate(self, quiet: bool = False, renewal: bool = False) -> None:
        if _use_static_token() and os.getenv("EDA_TOKEN", "").strip():
            if not quiet:
                print(f"{CYAN}Using static EDA_TOKEN (EDA_USE_STATIC_TOKEN=true){RESET}")
            _apply_token_response(
                self,
                {"access_token": os.getenv("EDA_TOKEN", "").strip()},
            )
            return

        if renewal and self.refresh_token:
            try:
                data = await self._refresh_grant()
                _apply_token_response(self, data)
                if not quiet:
                    print(f"{DIM}[auth] access token renewed via refresh_token{RESET}")
                return
            except Exception:
                if not quiet:
                    print(
                        f"{YELLOW}[auth] refresh_token renewal failed — "
                        f"re-authenticating with password grant{RESET}"
                    )
                self.refresh_token = ""

        admin_user = os.getenv("EDA_ALARM_USERNAME") or os.getenv("EDA_ADMIN_USER") or "admin"
        admin_pass = os.getenv("EDA_ALARM_PASSWORD") or os.getenv("EDA_ADMIN_PASS") or "admin"
        attempts = [(self.username, self.password, "EDA_MCP_* from .env")]
        if (self.username, self.password) != (admin_user, admin_pass):
            attempts.append((admin_user, admin_pass, "admin fallback"))

        last_error = ""
        for username, password, label in attempts:
            try:
                data = await self._password_grant(username, password)
                _apply_token_response(self, data)
                if label != "EDA_MCP_* from .env" and not quiet:
                    print(
                        f"{YELLOW}Note: {label} — client={self.client_id} user={username}{RESET}"
                    )
                return
            except Exception as exc:
                last_error = str(exc)
                if "invalid_grant" not in last_error and "401" not in last_error:
                    raise RuntimeError(f"Authentication failed: {last_error}") from exc

        raise RuntimeError(f"Authentication failed: {last_error}")

    async def ensure_valid_token(self, force: bool = False, quiet: bool = False) -> str:
        buffer_ms = float(os.getenv("EDA_TOKEN_REFRESH_BUFFER_SECONDS", "60")) * 1000.0
        now_ms = time.time() * 1000.0
        expires = self.token_expires_at
        needs_refresh = force or not self.token or not expires or now_ms >= expires - buffer_ms
        if not needs_refresh:
            return self.token

        if not quiet:
            print(f"{CYAN}Refreshing access token…{RESET}")
        previous = self.token
        await self.authenticate(quiet=quiet, renewal=True)
        if not quiet and self.token != previous:
            mins = max(1, round((self.token_expires_at - now_ms) / 60000.0))
            print(
                f"{DIM}[auth] token valid ~{mins} min (WebSocket session unchanged){RESET}"
            )
        return self.token

    def auth_header(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"}


class EdaAlarmWatcher:
    def __init__(self, auth: EdaAuth, verbose: bool) -> None:
        self.auth = auth
        self.verbose = verbose
        self.next_interval_ms = max(
            0,
            int(os.getenv("EDA_STREAM_NEXT_INTERVAL_MS", "25")),
        )
        self._event_client: str | None = None
        self._ws: Any | None = None
        self._last_next: dict[str, float] = {}
        self._pending_next: set[str] = set()
        self._seen_row_ids: set[str] = set()
        self._row_alarm_by_id: dict[str, dict[str, Any]] = {}
        self._stop = asyncio.Event()
        self._listening = False
        self._last_message_at = time.monotonic()

    def _ssl_context(self) -> ssl.SSLContext | None:
        if self.auth.verify_tls:
            return None
        ssl_context = ssl.create_default_context()
        ssl_context.check_hostname = False
        ssl_context.verify_mode = ssl.CERT_NONE
        return ssl_context

    def _ws_url(self) -> str:
        parsed = urlparse(self.auth.base_url)
        host = parsed.netloc or parsed.path
        return f"wss://{host}/events"

    def _register_sse_url(self, event_client: str) -> str:
        query = quote(ALARM_EQL, safe="")
        client = quote(event_client, safe="")
        return (
            f"{self.auth.base_url}/core/query/v1/eql"
            f"?eventclient={client}&stream={STREAM_CURRENT_ALARMS}&query={query}"
        )

    async def _register_stream(self, event_client: str, retry_auth: bool = True) -> None:
        url = self._register_sse_url(event_client)
        headers = {
            **self.auth.auth_header(),
            "Accept": "application/json",
        }
        async with httpx.AsyncClient(verify=self.auth.verify_tls, timeout=None) as client:
            try:
                async with client.stream("GET", url, headers=headers) as response:
                    if response.status_code == 401 and retry_auth:
                        await self.auth.ensure_valid_token(force=True)
                        await self._register_stream(event_client, retry_auth=False)
                        return
                    if response.status_code == 409:
                        print(f"{DIM}[stream] current-alarms already registered (HTTP 409){RESET}")
                        return
                    if response.status_code != 200:
                        body = await response.aread()
                        raise RuntimeError(
                            f"Stream registration failed: HTTP {response.status_code} — "
                            f"{body.decode(errors='replace')[:500]}"
                        )
                    print(f"{GREEN}[stream] registered current-alarms via EQL{RESET}")
                    async for chunk in response.aiter_bytes():
                        if not chunk:
                            continue
                        if self.verbose:
                            text = chunk.decode(errors="replace").strip()
                            if text:
                                print(f"{DIM}[sse] {text[:300]}{RESET}")
            except httpx.ReadError:
                if self.verbose:
                    print(f"{DIM}[sse] connection closed (expected after registration){RESET}")

    def _schedule_next(self, stream: str) -> None:
        if not self._ws or self._ws.close_code is not None:
            return
        interval = self.next_interval_ms / 1000.0
        now = time.monotonic()
        last = self._last_next.get(stream, 0.0)
        if interval <= 0 or (now - last) >= interval:
            asyncio.create_task(self._send_next(stream))
            return
        if stream in self._pending_next:
            return
        self._pending_next.add(stream)
        delay = interval - (now - last)
        asyncio.create_task(self._delayed_next(stream, delay))

    async def _delayed_next(self, stream: str, delay: float) -> None:
        await asyncio.sleep(delay)
        self._pending_next.discard(stream)
        if stream in self._active_streams():
            await self._send_next(stream)

    def _active_streams(self) -> set[str]:
        return {STREAM_CURRENT_ALARMS}

    async def _send_next(self, stream: str) -> None:
        if not self._ws or self._ws.close_code is not None:
            return
        payload = json.dumps({"type": "next", "stream": stream})
        await self._ws.send(payload)
        self._last_next[stream] = time.monotonic()

    def _print_event(
        self,
        action: str,
        alarm: dict[str, Any],
        colour: str,
        extra: str = "",
    ) -> None:
        name = alarm.get("name", "?")
        severity = str(alarm.get("severity", "unknown"))
        ns = _alarm_namespace(alarm) or "?"
        alarm_type = alarm.get("type", "?")
        resource = alarm.get("resource", "?")
        description = str(alarm.get("description", "")).replace("\n", " ")
        when = _alarm_event_time(alarm, action)
        suffix = f" {DIM}{extra}{RESET}" if extra else ""
        print(
            f"{colour}{BOLD}[{when}] {action}{RESET} "
            f"{_severity_colour(severity)}{severity.upper()}{RESET} "
            f"{BOLD}{alarm_type}{RESET} "
            f"{DIM}ns={ns} name={name} resource={resource}{RESET}"
            f"{suffix}"
        )
        if description:
            print(f"  {DIM}{description[:160]}{RESET}")

    def _handle_current_alarms_payload(self, envelope: dict[str, Any], synced: bool) -> None:
        inner = envelope.get("msg")
        if not isinstance(inner, dict):
            return

        changed = False
        for op in _get_ops(inner):
            if not isinstance(op, dict):
                continue

            delete_op = _get_delete(op)
            if delete_op:
                for row_id in _get_delete_ids(delete_op):
                    rid = str(row_id)
                    if rid in self._seen_row_ids:
                        self._seen_row_ids.discard(rid)
                    cached = self._row_alarm_by_id.pop(rid, None)
                    if cached:
                        if not synced or self.verbose:
                            action = "SYNC CLEAR" if synced else "CLEARED"
                            colour = DIM if synced and not self.verbose else GREEN
                            self._print_event(action, cached, colour)
                    elif self.verbose:
                        print(
                            f"{DIM}[{_now_local()}] CLEARED row-id:{rid} "
                            f"(no cached alarm — likely already cleared in prior update){RESET}"
                        )
                    changed = True

            insert_or_modify = _get_insert_or_modify(op)
            if insert_or_modify:
                for row in _get_rows(insert_or_modify):
                    if not isinstance(row, dict):
                        continue
                    row_id = row.get("id")
                    data = row.get("data")
                    alarm: dict[str, Any]
                    if isinstance(data, dict):
                        alarm = data
                    else:
                        alarm = row

                    cleared = bool(alarm.get("cleared"))
                    row_id_str = str(row_id) if row_id is not None else None
                    if row_id_str:
                        self._seen_row_ids.add(row_id_str)

                    if cleared:
                        if row_id_str:
                            self._row_alarm_by_id.pop(row_id_str, None)
                        if synced and not self.verbose:
                            continue
                        action = "SYNC CLEAR" if synced else "CLEARED"
                        colour = DIM if synced and not self.verbose else GREEN
                        self._print_event(action, alarm, colour)
                    else:
                        if row_id_str:
                            self._row_alarm_by_id[row_id_str] = alarm
                        if synced and not self.verbose:
                            continue
                        action = "SYNC RAISE" if synced else "RAISED"
                        colour = DIM if synced and not self.verbose else MAGENTA
                        self._print_event(action, alarm, colour)
                    changed = True

        if synced and changed and self.verbose:
            print(f"{DIM}[sync] initial alarm snapshot processed{RESET}")

    def _handle_legacy_alarms_rows(self, envelope: dict[str, Any], synced: bool) -> None:
        """Fallback for /core/alarm/v2/alarms stream shape (rows[].update)."""
        inner = envelope.get("msg")
        if not isinstance(inner, dict):
            return
        rows = inner.get("rows")
        if not isinstance(rows, list):
            return

        for row in rows:
            if not isinstance(row, dict):
                continue
            update = row.get("update")
            if not isinstance(update, dict):
                continue
            cleared = bool(update.get("cleared"))
            if cleared:
                if synced and not self.verbose:
                    continue
                action = "SYNC CLEAR" if synced else "CLEARED"
                colour = DIM if synced and not self.verbose else GREEN
                self._print_event(action, update, colour)
            else:
                if synced and not self.verbose:
                    continue
                action = "SYNC RAISE" if synced else "RAISED"
                colour = DIM if synced and not self.verbose else MAGENTA
                self._print_event(action, update, colour)

    def _handle_ws_message(self, raw: str) -> None:
        try:
            envelope = json.loads(raw)
        except json.JSONDecodeError:
            if self.verbose:
                print(f"{DIM}[ws] non-json: {raw[:200]}{RESET}")
            return

        msg_type = envelope.get("type")
        stream = envelope.get("stream")

        if msg_type == "register":
            client = envelope.get("msg", {}).get("client")
            if client:
                self._event_client = str(client)
                print(f"{GREEN}[ws] eventclient = {self._event_client}{RESET}")
                asyncio.create_task(self._on_registered())
            return

        if not stream:
            return

        synced = envelope.get("state") == "synced"
        if stream == STREAM_CURRENT_ALARMS:
            self._handle_current_alarms_payload(envelope, synced)
        elif stream == "alarms":
            self._handle_legacy_alarms_rows(envelope, synced)

        if msg_type != "register":
            self._schedule_next(str(stream))

    async def _on_registered(self) -> None:
        if not self._event_client:
            return
        try:
            await self._register_stream(self._event_client)
        except Exception as exc:
            print(f"{RED}Stream registration error: {exc}{RESET}")
            try:
                await self.auth.ensure_valid_token(force=True)
                await self._register_stream(self._event_client, retry_auth=False)
            except Exception as retry_exc:
                print(f"{RED}Stream registration retry failed: {retry_exc}{RESET}")
                if self._ws and self._ws.close_code is None:
                    await self._ws.close(4001, "register failed")
                return
        await self._send_next(STREAM_CURRENT_ALARMS)
        self._listening = True
        print(
            f"{CYAN}Listening for alarm activity… "
            f"(Ctrl+C to stop; use --verbose to print initial snapshot){RESET}\n"
        )

    async def run(self) -> None:
        reconnect_delay = float(os.getenv("EDA_WS_RECONNECT_DELAY_MS", "2000")) / 1000.0
        reconnect_max_delay = float(os.getenv("EDA_WS_RECONNECT_MAX_DELAY_MS", "30000")) / 1000.0
        reconnect_jitter = float(os.getenv("EDA_WS_RECONNECT_JITTER_MS", "500")) / 1000.0
        attempt = 0
        consecutive_drops = 0
        while not self._stop.is_set():
            attempt += 1
            if attempt > 1:
                print(f"{CYAN}Reconnecting (attempt {attempt})…{RESET}")
            try:
                close_code, connected_for = await self._run_session()
                clean = close_code in {1000, 1001}
                if (not clean) or connected_for < 60.0:
                    consecutive_drops += 1
                else:
                    consecutive_drops = 0
            except Exception as exc:
                print(f"{RED}Session error: {exc}{RESET}")
                consecutive_drops += 1
            if self._stop.is_set():
                break
            exp = max(0, consecutive_drops - 1)
            backoff = min(reconnect_max_delay, reconnect_delay * (2**exp))
            jitter = (reconnect_jitter * (os.urandom(1)[0] / 255.0)) if reconnect_jitter > 0 else 0.0
            wait_s = backoff + jitter
            print(
                f"{DIM}[ws] reconnect in {round(wait_s)}s (drop-streak={consecutive_drops}){RESET}"
            )
            await asyncio.sleep(wait_s)

    async def _run_session(self) -> tuple[int | None, float]:
        await self.auth.ensure_valid_token()
        keepalive_sec = float(os.getenv("EDA_STREAM_KEEPALIVE_SEC", "30"))
        stale_sec = float(os.getenv("EDA_STREAM_STALE_SEC", "300"))
        health_log_sec = float(os.getenv("EDA_HEALTH_LOG_SEC", "0"))
        ping_interval = float(os.getenv("EDA_WS_PING_INTERVAL_SEC", "20"))

        self._event_client = None
        self._seen_row_ids.clear()
        self._row_alarm_by_id.clear()
        self._last_next.clear()
        self._pending_next.clear()
        self._last_message_at = time.monotonic()
        self._listening = False

        ws_url = self._ws_url()
        print(f"{CYAN}Connecting WebSocket {ws_url}{RESET}")

        connect_kwargs: dict[str, Any] = {
            "additional_headers": self.auth.auth_header(),
            "ssl": self._ssl_context(),
            "open_timeout": 60,
            "close_timeout": 5,
        }
        if ping_interval > 0:
            connect_kwargs["ping_interval"] = ping_interval
            connect_kwargs["ping_timeout"] = ping_interval

        background: list[asyncio.Task[Any]] = []

        close_code: int | None = None
        started = time.monotonic()
        try:
            async with websockets.connect(ws_url, **connect_kwargs) as ws:
                self._ws = ws
                print(f"{GREEN}[ws] connected{RESET}")

                async def keepalive_loop() -> None:
                    while not self._stop.is_set():
                        await asyncio.sleep(keepalive_sec)
                        if self._listening and self._ws and self._ws.close_code is None:
                            await self._send_next(STREAM_CURRENT_ALARMS)

                async def token_refresh_loop() -> None:
                    while not self._stop.is_set():
                        await asyncio.sleep(60)
                        try:
                            await self.auth.ensure_valid_token(quiet=True)
                            # Renew in memory only — keep WebSocket open to avoid
                            # current-alarms re-sync duplicating the alarm list.
                        except Exception as exc:
                            print(f"{RED}[auth] refresh failed: {exc}{RESET}")

                async def stale_loop() -> None:
                    interval = min(10.0, max(1.0, stale_sec / 2.0))
                    while not self._stop.is_set():
                        await asyncio.sleep(interval)
                        idle = time.monotonic() - self._last_message_at
                        if (
                            stale_sec > 0
                            and idle > stale_sec
                            and self._ws
                            and self._ws.close_code is None
                        ):
                            print(
                                f"{YELLOW}[ws] no activity for {round(idle)}s — reconnecting{RESET}"
                            )
                            await self._ws.close(4000, "stale")
                            break

                async def health_loop() -> None:
                    while not self._stop.is_set():
                        await asyncio.sleep(health_log_sec)
                        if self._listening:
                            idle = round(time.monotonic() - self._last_message_at)
                            print(
                                f"{DIM}[health] ws=open eventclient={self._event_client} "
                                f"idle={idle}s cached={len(self._row_alarm_by_id)}{RESET}"
                            )

                if keepalive_sec > 0:
                    background.append(asyncio.create_task(keepalive_loop()))
                background.append(asyncio.create_task(token_refresh_loop()))
                if stale_sec > 0:
                    background.append(asyncio.create_task(stale_loop()))
                if health_log_sec > 0:
                    background.append(asyncio.create_task(health_loop()))

                async for message in ws:
                    if self._stop.is_set():
                        break
                    self._last_message_at = time.monotonic()
                    if isinstance(message, bytes):
                        text = message.decode(errors="replace")
                    else:
                        text = message
                    self._handle_ws_message(text)
                close_code = ws.close_code
        finally:
            self._listening = False
            for task in background:
                task.cancel()
            if background:
                await asyncio.gather(*background, return_exceptions=True)
            self._ws = None
        return close_code, max(0.0, time.monotonic() - started)

    async def stop(self) -> None:
        self._stop.set()
        if self._ws and self._ws.close_code is None:
            await self._ws.close()


def load_config() -> tuple[EdaAuth, bool]:
    load_dotenv(Path(__file__).resolve().parent / ".env")

    base_url = os.getenv("EDA_HOST", "").strip()
    if not base_url:
        raise SystemExit("EDA_HOST is required (set in environment or .env)")

    client_id = (
        os.getenv("EDA_CLIENT_ID")
        or os.getenv("EDA_MCP_CLIENT_ID")
        or os.getenv("EDA_WEB_CLIENT_ID")
        or "eda"
    ).strip()
    client_secret = (
        os.getenv("EDA_CLIENT_SECRET")
        or os.getenv("EDA_MCP_CLIENT_SECRET")
        or os.getenv("EDA_WEB_CLIENT_SECRET")
        or ""
    ).strip()
    username = os.getenv("EDA_USERNAME", os.getenv("EDA_MCP_USER", "admin")).strip()
    password = os.getenv("EDA_PASSWORD", os.getenv("EDA_MCP_PASS", "admin")).strip()
    verify_tls = not (
        _env_bool("EDA_SKIP_TLS_VERIFY", default=False)
        or os.getenv("EDA_VERIFY_SSL", "").strip().lower() == "false"
    )

    if not client_secret:
        raise SystemExit(
            "EDA_CLIENT_SECRET is required. Copy .env.example to .env and set your Keycloak client secret."
        )

    auth = EdaAuth(
        base_url=base_url,
        client_id=client_id,
        client_secret=client_secret,
        username=username,
        password=password,
        verify_tls=verify_tls,
    )
    return auth, verify_tls


async def main_async(verbose: bool) -> None:
    auth, _ = load_config()
    if os.getenv("EDA_TOKEN", "").strip() and not _use_static_token():
        print(
            f"{DIM}[auth] EDA_TOKEN in .env ignored — password grant used for automatic renewal{RESET}"
        )
    print(f"{CYAN}Authenticating to {auth.base_url} (password grant){RESET}")
    await auth.authenticate()
    print(f"{GREEN}Authenticated — auto-renew enabled{RESET}")

    watcher = EdaAlarmWatcher(auth, verbose=verbose)
    try:
        await watcher.run()
    except KeyboardInterrupt:
        pass
    finally:
        await watcher.stop()


def main() -> None:
    parser = argparse.ArgumentParser(description="Live EDA alarm WebSocket monitor")
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Print initial sync snapshot rows (default: only live raises/clears)",
    )
    args = parser.parse_args()

    if sys.platform == "win32":
        # Enable ANSI colours in Windows terminal
        os.system("")

    try:
        asyncio.run(main_async(verbose=args.verbose))
    except KeyboardInterrupt:
        print(f"\n{DIM}Stopped.{RESET}")
    except SystemExit as exc:
        raise exc
    except Exception as exc:
        print(f"{RED}Error: {exc}{RESET}", file=sys.stderr)
        raise SystemExit(1) from exc


if __name__ == "__main__":
    main()
