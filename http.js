// Read-only HTTP clients for Portflow and Canvas. There is deliberately no POST/PUT/DELETE here.
import { PORTFLOW_BASE, CANVAS_BASE, USER_AGENT } from "./config.js";
import { getToken, canvasToken, autoLoginEnabled, AuthError } from "./auth.js";

export class ToolError extends Error {}

const MAX_PAGES = 20;

const PORTFLOW_HELP =
  "Kopieer een nieuw Portflow-token: open Canvas → Portfolio in Chrome, DevTools → Network, filter 'api/v1', " +
  "rechtsklik een request → Copy as cURL, en voer `portflow-docent-token` uit in Terminal. Plak tokens nooit in de chat.";
const CANVAS_HELP = "Stel een Canvas-token in met `portflow-docent-token canvas` (Terminal). Plak tokens nooit in de chat.";

export function parseNextLink(linkHeader) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="?next"?/);
    if (m) return m[1];
  }
  return null;
}

// Only allow plain API paths: no scheme, no "..", no backslashes, no fragments.
export function safeApiPath(path) {
  if (typeof path !== "string" || !path.startsWith("/")) throw new ToolError(`Pad moet met / beginnen: ${path}`);
  if (/\.\.|\\|#|\s/.test(path) || path.startsWith("//")) throw new ToolError(`Ongeldig pad: ${path}`);
  return path;
}

async function portflowToken(forceRefresh) {
  let t;
  try {
    t = await getToken({ forceRefresh });
  } catch (e) {
    if (e instanceof AuthError) throw new ToolError(`Automatisch inloggen bij Portflow mislukt: ${e.message} ${PORTFLOW_HELP}`);
    throw e;
  }
  if (!t) throw new ToolError(`Geen geldig Portflow-token. ${PORTFLOW_HELP}`);
  return t;
}

async function readBody(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// GET from Portflow /api/v1. Accepts "/path" or a full URL on the Portflow host (pagination links).
export async function pfRequest(pathOrUrl, retried = false) {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${PORTFLOW_BASE}/api/v1${safeApiPath(pathOrUrl)}`;
  if (!url.startsWith(PORTFLOW_BASE + "/api/v1/")) throw new ToolError(`Weiger niet-Portflow-URL: ${url}`);
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${await portflowToken(retried)}`, Accept: "application/json", "User-Agent": USER_AGENT },
  });
  if (res.status === 401 && !retried && autoLoginEnabled()) return pfRequest(pathOrUrl, true);
  if (res.status === 401) throw new ToolError(`Portflow-token verlopen of ongeldig (401). ${PORTFLOW_HELP}`);
  if (res.status === 403) throw new ToolError(`Geen toegang tot ${url} (403). Is dit portfolio met jou gedeeld?`);
  if (res.status === 404) throw new ToolError(`Niet gevonden: ${url} (404).`);
  if (!res.ok) throw new ToolError(`Portflow ${res.status} op ${url}: ${String(await res.text()).slice(0, 300)}`);
  return { data: await readBody(res), next: parseNextLink(res.headers.get("link")) };
}

export const pfGet = async (path) => (await pfRequest(path)).data;

export async function pfGetAll(path) {
  const out = [];
  let next = path;
  for (let i = 0; next && i < MAX_PAGES; i++) {
    const { data, next: n } = await pfRequest(next);
    if (Array.isArray(data)) out.push(...data);
    else if (data && Array.isArray(data.data)) out.push(...data.data);
    else if (data) out.push(data);
    next = n;
  }
  return out;
}

// GET from Canvas /api/v1 with pagination.
export async function cvRequest(pathOrUrl) {
  const token = canvasToken();
  if (!token) throw new ToolError(`Geen Canvas-token. ${CANVAS_HELP}`);
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${CANVAS_BASE}/api/v1${safeApiPath(pathOrUrl)}`;
  if (!url.startsWith(CANVAS_BASE + "/api/v1/")) throw new ToolError(`Weiger niet-Canvas-URL: ${url}`);
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": USER_AGENT } });
  if (res.status === 401) throw new ToolError(`Canvas weigert het token (401). ${CANVAS_HELP}`);
  if (res.status === 403) throw new ToolError(`Canvas: geen rechten voor ${url} (403).`);
  if (res.status === 404) throw new ToolError(`Canvas: niet gevonden ${url} (404).`);
  if (!res.ok) throw new ToolError(`Canvas ${res.status} op ${url}: ${String(await res.text()).slice(0, 300)}`);
  return { data: await readBody(res), next: parseNextLink(res.headers.get("link")) };
}

export const cvGet = async (path) => (await cvRequest(path)).data;

export async function cvGetAll(path) {
  const out = [];
  let next = path;
  for (let i = 0; next && i < MAX_PAGES; i++) {
    const { data, next: n } = await cvRequest(next);
    if (Array.isArray(data)) out.push(...data);
    else if (data) out.push(data);
    next = n;
  }
  return out;
}
