#!/usr/bin/env node
/**
 * Live EDA alarm monitor (Node.js, zero npm dependencies — Node 18+).
 * WebSocket + current-alarms EQL stream; prints raises and clears live.
 *
 * Usage:
 *   node alarm_watch.mjs
 *   node alarm_watch.mjs --verbose
 *   node alarm_watch.mjs --test-auth
 */

import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

const STREAM_CURRENT_ALARMS = "current-alarms";
const ALARM_EQL = ".namespace.alarms.v1.current-alarm";

const RESET = "\u001b[0m";
const DIM = "\u001b[2m";
const BOLD = "\u001b[1m";
const RED = "\u001b[31m";
const YELLOW = "\u001b[33m";
const GREEN = "\u001b[32m";
const CYAN = "\u001b[36m";
const MAGENTA = "\u001b[35m";

function loadEnvFile(path) {
  if (!existsSync(path)) return;
  const text = readFileSync(path, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    value = value.replace(/\r$/, "");
    if (!process.env[key]) process.env[key] = value;
  }
}

loadEnvFile(join(__dirname, ".env"));

const verbose = process.argv.includes("--verbose");

function envBool(name, defaultValue = false) {
  const raw = process.env[name];
  if (!raw) return defaultValue;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

function severityColour(severity) {
  const s = String(severity || "").toLowerCase();
  if (s === "critical" || s === "major") return RED;
  if (s === "minor" || s === "warning") return YELLOW;
  return CYAN;
}

function nowLocal() {
  return new Date().toLocaleString();
}

function parseAlarmTime(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  return d;
}

function formatLocalTime(date) {
  return date.toLocaleString();
}

function alarmEventTime(alarm, action) {
  const isClear = action.includes("CLEAR") || Boolean(alarm.cleared);

  if (isClear) {
    const clearedAt = parseAlarmTime(alarm.lastChanged);
    if (clearedAt) return formatLocalTime(clearedAt);
    return nowLocal();
  }

  const history = alarm.history;
  if (Array.isArray(history) && history.length > 0) {
    let earliest = null;
    for (const entry of history) {
      if (entry?.cleared) continue;
      const t = parseAlarmTime(entry.lastChanged);
      if (t && (!earliest || t < earliest)) earliest = t;
    }
    if (earliest) return formatLocalTime(earliest);
  }

  const lastChanged = parseAlarmTime(alarm.lastChanged);
  if (lastChanged) return formatLocalTime(lastChanged);
  return nowLocal();
}

function getOps(msg) {
  const op = msg?.op ?? msg?.Op;
  return Array.isArray(op) ? op : [];
}

function getInsertOrModify(op) {
  return (
    op?.insert_or_modify ??
    op?.Insert_or_modify ??
    op?.insertOrModify ??
    op?.InsertOrModify
  );
}

function getDelete(op) {
  return op?.delete ?? op?.Delete;
}

function getRows(insertOrModify) {
  const rows = insertOrModify?.rows ?? insertOrModify?.Rows;
  return Array.isArray(rows) ? rows : [];
}

function getDeleteIds(deleteOp) {
  const ids = deleteOp?.ids ?? deleteOp?.Ids;
  return Array.isArray(ids) ? ids : [];
}

function alarmNamespace(alarm) {
  return String(
    alarm[".namespace.name"] ?? alarm["namespace.name"] ?? alarm.namespace ?? ""
  );
}

function printEvent(action, alarm, colour, extra = "") {
  const name = alarm.name ?? "?";
  const severity = String(alarm.severity ?? "unknown");
  const ns = alarmNamespace(alarm) || "?";
  const type = alarm.type ?? "?";
  const resource = alarm.resource ?? "?";
  const description = String(alarm.description ?? "").replace(/\n/g, " ");
  const when = alarmEventTime(alarm, action);
  const suffix = extra ? ` ${DIM}${extra}${RESET}` : "";
  console.log(
    `${colour}${BOLD}[${when}] ${action}${RESET} ` +
      `${severityColour(severity)}${severity.toUpperCase()}${RESET} ` +
      `${BOLD}${type}${RESET} ` +
      `${DIM}ns=${ns} name=${name} resource=${resource}${RESET}${suffix}`
  );
  if (description) console.log(`  ${DIM}${description.slice(0, 160)}${RESET}`);
}

function applyTlsSettings() {
  const skipTls =
    envBool("EDA_SKIP_TLS_VERIFY", false) ||
    process.env.EDA_VERIFY_SSL?.trim().toLowerCase() === "false";
  if (skipTls) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  }
  return skipTls;
}

async function requestToken(baseUrl, clientId, clientSecret, params) {
  const tokenUrl = `${baseUrl}/core/httpproxy/v1/keycloak/realms/eda/protocol/openid-connect/token`;
  const body = new URLSearchParams(params);
  let res;
  try {
    res = await fetch(tokenUrl, {
      method: "POST",
      body,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
  } catch (err) {
    const cause = err?.cause?.message || err?.cause || "";
    const extra = cause ? ` (${cause})` : "";
    throw new Error(
      `fetch failed${extra} — check EDA_HOST reaches the API and EDA_SKIP_TLS_VERIFY=true for lab certs`
    );
  }
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`HTTP ${res.status} — ${text.slice(0, 300)}`);
  }
  const data = await res.json();
  if (!data.access_token) throw new Error("No access_token in auth response");
  return data;
}

function useStaticToken() {
  const raw = process.env.EDA_USE_STATIC_TOKEN?.trim().toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes" || raw === "on";
}

function applyTokenResponse(authState, data, now = Date.now()) {
  authState.token = data.access_token;
  if (data.refresh_token) {
    authState.refreshToken = data.refresh_token;
  }
  const jwtExp = decodeJwtExpiryMs(authState.token);
  if (jwtExp) {
    authState.tokenExpiresAt = jwtExp;
  } else if (typeof data.expires_in === "number" && data.expires_in > 0) {
    authState.tokenExpiresAt = now + data.expires_in * 1000;
  } else {
    authState.tokenExpiresAt = now + 5 * 60 * 1000;
  }
}

async function passwordGrant(baseUrl, clientId, clientSecret, username, password) {
  return requestToken(baseUrl, clientId, clientSecret, {
    grant_type: "password",
    client_id: clientId,
    client_secret: clientSecret,
    username,
    password,
    scope: "openid",
  });
}

async function refreshGrant(baseUrl, clientId, clientSecret, refreshToken) {
  return requestToken(baseUrl, clientId, clientSecret, {
    grant_type: "refresh_token",
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
  });
}

function decodeJwtExpiryMs(token) {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    if (typeof payload.exp === "number") return payload.exp * 1000;
  } catch {
    /* ignore */
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function authenticate(config, authState, options = {}) {
  const { quiet = false, renewal = false } = options;

  if (useStaticToken() && process.env.EDA_TOKEN?.trim()) {
    if (!quiet) {
      console.log(`${CYAN}Using static EDA_TOKEN (EDA_USE_STATIC_TOKEN=true)${RESET}`);
    }
    applyTokenResponse(authState, { access_token: process.env.EDA_TOKEN.trim() });
    return authState.token;
  }

  if (renewal && authState.refreshToken) {
    try {
      const data = await refreshGrant(
        config.baseUrl,
        config.clientId,
        config.clientSecret,
        authState.refreshToken
      );
      applyTokenResponse(authState, data);
      if (!quiet) {
        console.log(`${DIM}[auth] access token renewed via refresh_token${RESET}`);
      }
      return authState.token;
    } catch (err) {
      if (!quiet) {
        console.log(
          `${YELLOW}[auth] refresh_token renewal failed — re-authenticating with password grant${RESET}`
        );
      }
      authState.refreshToken = "";
    }
  }

  const adminUser =
    process.env.EDA_ALARM_USERNAME ||
    process.env.EDA_ADMIN_USER ||
    "admin";
  const adminPass =
    process.env.EDA_ALARM_PASSWORD ||
    process.env.EDA_ADMIN_PASS ||
    "admin";

  const attempts = [
    { username: config.username, password: config.password, label: "EDA_MCP_* from .env" },
  ];
  if (config.username !== adminUser || config.password !== adminPass) {
    attempts.push({
      username: adminUser,
      password: adminPass,
      label: "admin fallback (same client — matches OAuth web login)",
    });
  }

  let lastError = "";
  for (const attempt of attempts) {
    try {
      const data = await passwordGrant(
        config.baseUrl,
        config.clientId,
        config.clientSecret,
        attempt.username,
        attempt.password
      );
      applyTokenResponse(authState, data);
      if (attempt.label !== "EDA_MCP_* from .env" && !quiet) {
        console.log(
          `${YELLOW}Note: ${attempt.label} — client=${config.clientId} user=${attempt.username}${RESET}`
        );
      }
      return authState.token;
    } catch (err) {
      lastError = String(err.message || err);
      if (!lastError.includes("invalid_grant") && !lastError.includes("401")) {
        throw new Error(`Authentication failed: ${lastError}`);
      }
    }
  }

  throw new Error(
    `Authentication failed: ${lastError}\n` +
      "Hint: EDA_MCP_USER in eda-mcp-client .env is for headless service accounts; " +
      "your cluster uses OAuth admin for the web UI. Set EDA_ALARM_USERNAME/EDA_ALARM_PASSWORD in .env " +
      "or fix the eda-mcp-agent Keycloak user."
  );
}

async function testAuthProfiles(baseUrl) {
  const profiles = [
    {
      label: "EDA_CLIENT_* (.env)",
      clientId: process.env.EDA_CLIENT_ID,
      clientSecret: process.env.EDA_CLIENT_SECRET,
      username: process.env.EDA_USERNAME,
      password: process.env.EDA_PASSWORD,
    },
    {
      label: "EDA_MCP_* (eda-mcp-client)",
      clientId: process.env.EDA_MCP_CLIENT_ID,
      clientSecret: process.env.EDA_MCP_CLIENT_SECRET,
      username: process.env.EDA_MCP_USER,
      password: process.env.EDA_MCP_PASS,
    },
    {
      label: "eda-mcp + admin (lab OAuth user)",
      clientId: process.env.EDA_CLIENT_ID || process.env.EDA_MCP_CLIENT_ID || "eda-mcp",
      clientSecret: process.env.EDA_CLIENT_SECRET || process.env.EDA_MCP_CLIENT_SECRET,
      username: process.env.EDA_ADMIN_USER || "admin",
      password: process.env.EDA_ADMIN_PASS || "admin",
    },
    {
      label: "eda + admin (lab default)",
      clientId: process.env.EDA_EDA_CLIENT_ID || "eda",
      clientSecret:
        process.env.EDA_EDA_CLIENT_SECRET ||
        process.env.EDA_CLIENT_SECRET ||
        process.env.EDA_MCP_CLIENT_SECRET,
      username: process.env.EDA_ADMIN_USER || "admin",
      password: process.env.EDA_ADMIN_PASS || "admin",
    },
  ];

  console.log(`${CYAN}Auth probe for ${baseUrl}${RESET}`);
  for (const profile of profiles) {
    if (!profile.clientId || !profile.clientSecret || !profile.username || !profile.password) {
      console.log(`${DIM}[skip] ${profile.label} — incomplete credentials${RESET}`);
      continue;
    }
    try {
      const data = await passwordGrant(
        baseUrl,
        profile.clientId,
        profile.clientSecret,
        profile.username,
        profile.password
      );
      const mins = Math.max(
        1,
        Math.round(
          ((decodeJwtExpiryMs(data.access_token) ?? Date.now() + 300000) - Date.now()) / 60000
        )
      );
      console.log(
        `${GREEN}[OK] ${profile.label} — client=${profile.clientId} user=${profile.username} token ~${mins} min${RESET}`
      );
      console.log(
        `${DIM}Update .env: EDA_CLIENT_ID=${profile.clientId} EDA_USERNAME=${profile.username} EDA_PASSWORD=<working-password>${RESET}`
      );
      return;
    } catch (err) {
      console.log(`${RED}[FAIL] ${profile.label} — ${String(err.message).split("\n")[0]}${RESET}`);
    }
  }
  console.log(
    `${YELLOW}No profile worked. Fix Keycloak client credentials and password-grant user in .env.${RESET}`
  );
}

async function ensureValidToken(config, authState, options = {}) {
  const { force = false, quiet = false } = options;
  const bufferMs =
    Number(process.env.EDA_TOKEN_REFRESH_BUFFER_SECONDS || "60") * 1000;
  const now = Date.now();
  const expires = authState.tokenExpiresAt;
  const needsRefresh =
    force ||
    !authState.token ||
    !expires ||
    now >= expires - bufferMs;

  if (!needsRefresh) return authState.token;

  if (!quiet) {
    console.log(`${CYAN}Refreshing access token…${RESET}`);
  }
  const previous = authState.token;
  await authenticate(config, authState, { quiet, renewal: true });
  if (!quiet && authState.token !== previous) {
    const mins = Math.max(1, Math.round((authState.tokenExpiresAt - now) / 60000));
    console.log(
      `${DIM}[auth] token valid ~${mins} min (WebSocket session unchanged)${RESET}`
    );
  }
  return authState.token;
}

async function registerStream(config, eventClient, token, authState) {
  const url =
    `${config.baseUrl}/core/query/v1/eql` +
    `?eventclient=${encodeURIComponent(eventClient)}` +
    `&stream=${STREAM_CURRENT_ALARMS}` +
    `&query=${encodeURIComponent(ALARM_EQL)}`;

  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });

  if (res.status === 401 && authState) {
    const refreshed = await ensureValidToken(config, authState, { force: true });
    return registerStream(config, eventClient, refreshed, null);
  }

  if (res.status === 409) {
    console.log(`${DIM}[stream] current-alarms already registered (HTTP 409)${RESET}`);
    return;
  }
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Stream registration failed: HTTP ${res.status} — ${text.slice(0, 500)}`);
  }
  console.log(`${GREEN}[stream] registered current-alarms via EQL${RESET}`);
  if (verbose) {
    const text = await res.text();
    if (text.trim()) console.log(`${DIM}[sse] ${text.trim().slice(0, 300)}${RESET}`);
  }
}

function createSessionState() {
  return {
    eventClient: null,
    lastNext: new Map(),
    pendingNext: new Set(),
    seenRowIds: new Set(),
    rowAlarmById: new Map(),
    ws: null,
    lastMessageAt: Date.now(),
    listening: false,
  };
}

function createNextScheduler(sessionState, nextIntervalMs) {
  function sendNext(stream) {
    if (!sessionState.ws || sessionState.ws.readyState !== WebSocket.OPEN) return;
    sessionState.ws.send(JSON.stringify({ type: "next", stream }));
    sessionState.lastNext.set(stream, Date.now());
  }

  function scheduleNext(stream) {
    const interval = nextIntervalMs;
    const now = Date.now();
    const last = sessionState.lastNext.get(stream) || 0;
    if (interval <= 0 || now - last >= interval) {
      sendNext(stream);
      return;
    }
    if (sessionState.pendingNext.has(stream)) return;
    sessionState.pendingNext.add(stream);
    setTimeout(() => {
      sessionState.pendingNext.delete(stream);
      sendNext(stream);
    }, interval - (now - last));
  }

  return { sendNext, scheduleNext };
}

async function runWebSocketSession(config, authState, nextIntervalMs, wsRef) {
  const host = new URL(config.baseUrl).host;
  const wsUrl = `wss://${host}/events`;
  const keepaliveSec = Number(process.env.EDA_STREAM_KEEPALIVE_SEC || "30");
  const staleSec = Number(process.env.EDA_STREAM_STALE_SEC || "300");
  const healthLogSec = Number(process.env.EDA_HEALTH_LOG_SEC || "0");

  const token = await ensureValidToken(config, authState);
  const sessionState = createSessionState();
  const { sendNext, scheduleNext } = createNextScheduler(sessionState, nextIntervalMs);

  console.log(`${CYAN}Connecting WebSocket ${wsUrl}${RESET}`);

  return new Promise((resolve) => {
    let settled = false;
    const timers = [];
    const startedAt = Date.now();
    let closeMeta = { code: null, reason: "" };

    function finish(reason) {
      if (settled) return;
      settled = true;
      for (const timer of timers) {
        clearInterval(timer);
        clearTimeout(timer);
      }
      resolve({
        reason,
        closeCode: closeMeta.code,
        closeReason: closeMeta.reason,
        connectedForMs: Date.now() - startedAt,
      });
    }

    sessionState.ws = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (wsRef) wsRef.current = sessionState.ws;

    sessionState.ws.addEventListener("open", () => {
      console.log(`${GREEN}[ws] connected${RESET}`);
      sessionState.lastMessageAt = Date.now();
    });

    sessionState.ws.addEventListener("message", (event) => {
      sessionState.lastMessageAt = Date.now();
      const raw = String(event.data);
      let envelope;
      try {
        envelope = JSON.parse(raw);
      } catch {
        if (verbose) console.log(`${DIM}[ws] non-json: ${raw.slice(0, 200)}${RESET}`);
        return;
      }

      if (envelope.type === "register" && envelope.msg?.client) {
        sessionState.eventClient = envelope.msg.client;
        console.log(`${GREEN}[ws] eventclient = ${sessionState.eventClient}${RESET}`);
        registerStream(config, sessionState.eventClient, authState.token, authState)
          .then(() => {
            sendNext(STREAM_CURRENT_ALARMS);
            sessionState.listening = true;
            if (!sessionState.listeningLogged) {
              sessionState.listeningLogged = true;
              console.log(
                `${CYAN}Listening for alarm activity… (Ctrl+C to stop; --verbose for initial snapshot)${RESET}\n`
              );
            }
          })
          .catch(async (err) => {
            console.error(`${RED}Stream registration error: ${err.message}${RESET}`);
            try {
              await ensureValidToken(config, authState, { force: true });
              await registerStream(
                config,
                sessionState.eventClient,
                authState.token,
                authState
              );
              sendNext(STREAM_CURRENT_ALARMS);
              sessionState.listening = true;
            } catch (retryErr) {
              console.error(
                `${RED}Stream registration retry failed: ${retryErr.message}${RESET}`
              );
              sessionState.ws?.close(4001, "register failed");
            }
          });
        return;
      }

      const stream = envelope.stream;
      if (!stream) return;

      const synced = envelope.state === "synced";
      if (stream === STREAM_CURRENT_ALARMS) {
        handleCurrentAlarmsPayload(envelope, synced, sessionState);
      } else if (stream === "alarms") {
        handleLegacyAlarmsRows(envelope, synced);
      }

      if (envelope.type !== "register") scheduleNext(stream);
    });

    sessionState.ws.addEventListener("error", (event) => {
      console.error(`${RED}[ws] error: ${event.message || "connection error"}${RESET}`);
    });

    sessionState.ws.addEventListener("close", (event) => {
      sessionState.listening = false;
      if (wsRef) wsRef.current = null;
      closeMeta = { code: event.code, reason: event.reason || "" };
      console.log(
        `${YELLOW}[ws] closed code=${event.code}${event.reason ? ` reason=${event.reason}` : ""}${RESET}`
      );
      finish("close");
    });

    timers.push(
      setInterval(() => {
        ensureValidToken(config, authState, { quiet: true }).catch((err) => {
          console.error(`${RED}[auth] refresh failed: ${err.message}${RESET}`);
        });
      }, 60_000)
    );

    if (keepaliveSec > 0) {
      timers.push(
        setInterval(() => {
          if (
            sessionState.ws?.readyState === WebSocket.OPEN &&
            sessionState.eventClient &&
            sessionState.listening
          ) {
            sendNext(STREAM_CURRENT_ALARMS);
          }
        }, keepaliveSec * 1000)
      );
    }

    if (staleSec > 0) {
      const checkMs = Math.min(10_000, Math.max(1_000, (staleSec * 1000) / 2));
      timers.push(
        setInterval(() => {
          const idle = Date.now() - sessionState.lastMessageAt;
          if (idle > staleSec * 1000 && sessionState.ws?.readyState === WebSocket.OPEN) {
            console.log(
              `${YELLOW}[ws] no activity for ${Math.round(idle / 1000)}s — reconnecting${RESET}`
            );
            sessionState.ws.close(4000, "stale");
          }
        }, checkMs)
      );
    }

    if (healthLogSec > 0) {
      timers.push(
        setInterval(() => {
          if (!sessionState.listening) return;
          const idle = Math.round((Date.now() - sessionState.lastMessageAt) / 1000);
          console.log(
            `${DIM}[health] ws=open eventclient=${sessionState.eventClient} idle=${idle}s cached=${sessionState.rowAlarmById.size}${RESET}`
          );
        }, healthLogSec * 1000)
      );
    }
  });
}

function handleCurrentAlarmsPayload(envelope, synced, state) {
  const inner = envelope.msg;
  if (!inner || typeof inner !== "object") return;

  for (const op of getOps(inner)) {
    const deleteOp = getDelete(op);
    if (deleteOp) {
      for (const rowId of getDeleteIds(deleteOp)) {
        const rid = String(rowId);
        state.seenRowIds.delete(rid);
        const cached = state.rowAlarmById.get(rid);
        state.rowAlarmById.delete(rid);
        // Delete ops only carry row ids — use cached alarm from a prior RAISED.
        if (cached) {
          if (!synced || verbose) {
            const action = synced ? "SYNC CLEAR" : "CLEARED";
            const colour = synced && !verbose ? DIM : GREEN;
            printEvent(action, cached, colour);
          }
        } else if (verbose && (!synced || verbose)) {
          console.log(
            `${DIM}[${nowLocal()}] CLEARED row-id:${rid} (no cached alarm — likely already cleared in prior update)${RESET}`
          );
        }
      }
    }

    const insertOrModify = getInsertOrModify(op);
    if (!insertOrModify) continue;

    for (const row of getRows(insertOrModify)) {
      const data = row?.data && typeof row.data === "object" ? row.data : row;
      if (!data || typeof data !== "object") continue;

      const rowId = row?.id !== undefined ? String(row.id) : undefined;
      if (rowId) state.seenRowIds.add(rowId);

      const cleared = Boolean(data.cleared);

      if (cleared) {
        if (rowId) state.rowAlarmById.delete(rowId);
        if (synced && !verbose) continue;
        const action = synced ? "SYNC CLEAR" : "CLEARED";
        const colour = synced && !verbose ? DIM : GREEN;
        printEvent(action, data, colour);
      } else {
        if (rowId) state.rowAlarmById.set(rowId, data);
        if (synced && !verbose) continue;
        const action = synced ? "SYNC RAISE" : "RAISED";
        const colour = synced && !verbose ? DIM : MAGENTA;
        printEvent(action, data, colour);
      }
    }
  }
}

function handleLegacyAlarmsRows(envelope, synced) {
  const rows = envelope.msg?.rows;
  if (!Array.isArray(rows)) return;
  for (const row of rows) {
    const update = row?.update;
    if (!update || typeof update !== "object") continue;
    if (update.cleared) {
      if (synced && !verbose) continue;
      printEvent(
        synced ? "SYNC CLEAR" : "CLEARED",
        update,
        synced && !verbose ? DIM : GREEN
      );
    } else {
      if (synced && !verbose) continue;
      printEvent(
        synced ? "SYNC RAISE" : "RAISED",
        update,
        synced && !verbose ? DIM : MAGENTA
      );
    }
  }
}

async function main() {
  const baseUrl = (process.env.EDA_HOST || "").replace(/\/$/, "");
  if (!baseUrl) {
    console.error("EDA_HOST is required (set in .env)");
    process.exit(1);
  }

  const skipTls = applyTlsSettings();
  if (skipTls && process.argv.includes("--test-auth")) {
    console.log(`${DIM}TLS verification disabled (EDA_SKIP_TLS_VERIFY / EDA_VERIFY_SSL=false)${RESET}`);
  }

  if (process.argv.includes("--test-auth")) {
    await testAuthProfiles(baseUrl);
    return;
  }

  const clientSecret =
    process.env.EDA_CLIENT_SECRET ||
    process.env.EDA_MCP_CLIENT_SECRET ||
    process.env.EDA_WEB_CLIENT_SECRET ||
    "";
  if (!clientSecret) {
    console.error(
      "EDA_CLIENT_SECRET (or EDA_MCP_CLIENT_SECRET) is required. Copy .env.example to .env"
    );
    process.exit(1);
  }

  const nextIntervalMs = Number(process.env.EDA_STREAM_NEXT_INTERVAL_MS || "25");

  const config = {
    baseUrl,
    clientId:
      process.env.EDA_CLIENT_ID ||
      process.env.EDA_MCP_CLIENT_ID ||
      process.env.EDA_WEB_CLIENT_ID ||
      "eda",
    clientSecret:
      clientSecret ||
      process.env.EDA_MCP_CLIENT_SECRET ||
      process.env.EDA_WEB_CLIENT_SECRET ||
      "",
    username: process.env.EDA_USERNAME || process.env.EDA_MCP_USER || "admin",
    password: process.env.EDA_PASSWORD || process.env.EDA_MCP_PASS || "admin",
  };

  const authState = { token: "", tokenExpiresAt: 0, refreshToken: "" };
  const reconnectDelayMs = Number(process.env.EDA_WS_RECONNECT_DELAY_MS || "2000");
  const reconnectMaxDelayMs = Number(
    process.env.EDA_WS_RECONNECT_MAX_DELAY_MS || "30000"
  );
  const reconnectJitterMs = Number(process.env.EDA_WS_RECONNECT_JITTER_MS || "500");
  const wsRef = { current: null };
  let shuttingDown = false;

  function requestShutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${DIM}Stopping…${RESET}`);
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.close(1000, "shutdown");
    }
  }

  process.on("SIGINT", requestShutdown);
  process.on("SIGTERM", requestShutdown);

  if (process.env.EDA_TOKEN?.trim() && !useStaticToken()) {
    console.log(
      `${DIM}[auth] EDA_TOKEN in .env ignored — password grant used for automatic renewal${RESET}`
    );
  }

  console.log(`${CYAN}Authenticating to ${config.baseUrl} (password grant)${RESET}`);
  await authenticate(config, authState);
  console.log(`${GREEN}Authenticated — auto-renew enabled${RESET}`);

  let attempt = 0;
  let consecutiveDrops = 0;
  while (!shuttingDown) {
    attempt += 1;
    if (attempt > 1) {
      console.log(`${CYAN}Reconnecting (attempt ${attempt})…${RESET}`);
    }
    try {
      const session = await runWebSocketSession(config, authState, nextIntervalMs, wsRef);
      const wasClean = session?.closeCode === 1000 || session?.closeCode === 1001;
      // Treat short-lived or abnormal closes as transient network/proxy drops.
      if (!wasClean || (session?.connectedForMs ?? 0) < 60_000) {
        consecutiveDrops += 1;
      } else {
        consecutiveDrops = 0;
      }
    } catch (err) {
      console.error(`${RED}Session error: ${err.message}${RESET}`);
      consecutiveDrops += 1;
    }
    if (shuttingDown) break;
    const exp = Math.max(0, consecutiveDrops - 1);
    const backoff = Math.min(
      reconnectMaxDelayMs,
      reconnectDelayMs * Math.pow(2, exp)
    );
    const jitter = reconnectJitterMs > 0 ? Math.floor(Math.random() * reconnectJitterMs) : 0;
    const waitMs = backoff + jitter;
    console.log(
      `${DIM}[ws] reconnect in ${Math.round(waitMs / 1000)}s (drop-streak=${consecutiveDrops})${RESET}`
    );
    await sleep(waitMs);
  }

  console.log(`${DIM}Stopped.${RESET}`);
}

main().catch((err) => {
  console.error(`${RED}Error: ${err.message}${RESET}`);
  process.exit(1);
});
