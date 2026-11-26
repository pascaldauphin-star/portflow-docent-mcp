// Portflow token management.
// Adapted from portflow-mcp by christianchill (MIT): https://github.com/christianchill/portflow-mcp
//
// Portflow (an LTI 1.3 tool) hands the page an 8-hour bearer JWT in <body data-session="...">
// when Canvas launches it. There is no refresh endpoint.
//
// Token sources, in order:
//   1. PORTFLOW_TOKEN env var (manual override, never refreshed)
//   2. TOKEN_FILE (~/.portflow-docent-token) if still valid
//   3. ONLY when PORTFLOW_AUTO_LOGIN=true and a Canvas token is configured: replay the Canvas launch
//      Canvas API token → /login/session_token → Canvas session cookie → LTI login form
//      → portfolio.drieam.app/lti/open_id → Canvas OIDC → /lti/launches → data-session

import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { TOKEN_FILE, CANVAS_TOKEN_FILE, CANVAS_BASE, LTI_TOOL_PATH, AUTO_LOGIN, USER_AGENT } from "./config.js";

const REFRESH_MARGIN_MS = 10 * 60 * 1000;

export class AuthError extends Error {}

export const clean = (t) => (t || "").trim().replace(/^authorization:\s*/i, "").replace(/^bearer\s+/i, "");

export function jwtClaims(token) {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

export function jwtExpiry(token) {
  const p = jwtClaims(token);
  return p?.exp ? p.exp * 1000 : null;
}

const fresh = (token, marginMs = REFRESH_MARGIN_MS) => {
  const exp = jwtExpiry(token);
  return exp === null ? true : exp - Date.now() > marginMs;
};

function readFileToken(path) {
  try {
    return clean(readFileSync(path, "utf8")) || null;
  } catch {
    return null;
  }
}

export function canvasToken() {
  return clean(process.env.CANVAS_API_TOKEN) || readFileToken(CANVAS_TOKEN_FILE);
}

export function saveToken(token) {
  writeFileSync(TOKEN_FILE, token + "\n", { mode: 0o600 });
  chmodSync(TOKEN_FILE, 0o600);
}

// ── tiny cookie jar + browser-ish navigation ─────────────────────────────────
class Jar {
  constructor() {
    this.byHost = new Map();
  }
  store(url, res) {
    const host = new URL(url).hostname;
    const jar = this.byHost.get(host) || new Map();
    for (const sc of res.headers.getSetCookie?.() || []) {
      const [pair] = sc.split(";");
      const i = pair.indexOf("=");
      if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
    this.byHost.set(host, jar);
  }
  header(url) {
    const jar = this.byHost.get(new URL(url).hostname);
    return jar && jar.size ? [...jar].map(([k, v]) => `${k}=${v}`).join("; ") : undefined;
  }
}

export const decodeEntities = (s) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x2F;/g, "/")
    .replace(/&amp;/g, "&");

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i"));
  return m ? decodeEntities(m[2] ?? m[3] ?? "") : null;
}

function parseForm(html, baseUrl, actionPart) {
  const forms = [...html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/gi)].map((m) => m[0]);
  const form = forms.find((f) => !actionPart || (attr(f.match(/<form\b[^>]*>/i)[0], "action") || "").includes(actionPart));
  if (!form) return null;
  const open = form.match(/<form\b[^>]*>/i)[0];
  const fields = new URLSearchParams();
  for (const [input] of form.matchAll(/<input\b[^>]*>/gi)) {
    const name = attr(input, "name");
    if (name) fields.append(name, attr(input, "value") ?? "");
  }
  return {
    action: new URL(attr(open, "action") || baseUrl, baseUrl).href,
    method: (attr(open, "method") || "GET").toUpperCase(),
    fields,
  };
}

async function go(jar, url, { method = "GET", body, headers = {} } = {}, hops = 0) {
  if (hops > 15) throw new AuthError("Too many redirects during the Canvas → Portflow launch.");
  const h = { "User-Agent": USER_AGENT, Accept: "text/html,application/json;q=0.9,*/*;q=0.8", ...headers };
  const cookie = jar.header(url);
  if (cookie) h.Cookie = cookie;
  if (body) h["Content-Type"] = "application/x-www-form-urlencoded";
  const res = await fetch(url, { method, headers: h, body, redirect: "manual" });
  jar.store(url, res);
  if ([301, 302, 303, 307, 308].includes(res.status)) {
    const next = new URL(res.headers.get("location"), url).href;
    const keep = res.status === 307 || res.status === 308;
    return go(jar, next, keep ? { method, body } : {}, hops + 1);
  }
  return { url, status: res.status, html: await res.text() };
}

export async function launchForToken(canvasApiToken = canvasToken()) {
  if (!canvasApiToken) throw new AuthError("No Canvas API token configured.");
  const jar = new Jar();

  const st = await fetch(`${CANVAS_BASE}/login/session_token`, {
    headers: { Authorization: `Bearer ${canvasApiToken}`, Accept: "application/json", "User-Agent": USER_AGENT },
  });
  if (st.status === 401) throw new AuthError("Canvas rejected the Canvas API token (401).");
  if (!st.ok) throw new AuthError(`Canvas /login/session_token failed: ${st.status}`);
  const { session_url } = await st.json();
  if (!session_url) throw new AuthError("Canvas didn't return a session URL.");

  await go(jar, session_url);
  const tool = await go(jar, `${CANVAS_BASE}${LTI_TOOL_PATH}`);
  const login = parseForm(tool.html, tool.url, "drieam");
  if (!login) throw new AuthError("Couldn't find the Portflow launch form on the Canvas page (check PORTFLOW_LTI_TOOL_PATH).");

  let page = await go(jar, login.action, { method: login.method, body: login.fields.toString() });
  for (let i = 0; i < 3; i++) {
    const m = page.html.match(/data-session\s*=\s*"([^"]+)"/);
    if (m) {
      const token = decodeEntities(m[1]);
      if (!jwtExpiry(token)) throw new AuthError("Portflow returned a session value that isn't a token.");
      return token;
    }
    const form = parseForm(page.html, page.url);
    if (!form || (!form.fields.has("id_token") && !form.fields.has("state") && !form.fields.has("lti_message_hint"))) break;
    page = await go(jar, form.action, { method: form.method, body: form.fields.toString() });
  }
  throw new AuthError(`Launch finished at ${new URL(page.url).pathname} (HTTP ${page.status}) without a Portflow token.`);
}

let inflight = null;

// Returns a usable bearer token, or null.
export async function getToken({ forceRefresh = false } = {}) {
  const envToken = clean(process.env.PORTFLOW_TOKEN);
  if (envToken) return envToken;

  const saved = readFileToken(TOKEN_FILE);
  if (saved && !forceRefresh && fresh(saved)) return saved;

  if (AUTO_LOGIN && canvasToken()) {
    inflight ||= launchForToken()
      .then((t) => {
        saveToken(t);
        return t;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  if (saved && !forceRefresh && fresh(saved, 0)) return saved;
  return null;
}

export const autoLoginEnabled = () => AUTO_LOGIN && Boolean(canvasToken());
