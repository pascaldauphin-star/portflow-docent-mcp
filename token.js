#!/usr/bin/env node
// portflow-docent-token: save / check the tokens used by portflow-docent-mcp.
// Adapted from portflow-mcp by christianchill (MIT).
//
//   portflow-docent-token            save a Portflow token from your clipboard (copied cURL, "Bearer …" or bare JWT)
//   portflow-docent-token status     check the saved Portflow token and Canvas token
//   portflow-docent-token canvas     save a Canvas access token (needed for submissions/rubrics; optional auto-login)
//   portflow-docent-token refresh    fetch a fresh Portflow token via Canvas (needs PORTFLOW_AUTO_LOGIN=true)
//   portflow-docent-token clear      delete the saved Portflow token (and with "clear all" also the Canvas token)

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, unlinkSync, chmodSync } from "node:fs";
import { launchForToken, saveToken, canvasToken, jwtClaims } from "./auth.js";
import { PORTFLOW_BASE, CANVAS_BASE, TOKEN_FILE, CANVAS_TOKEN_FILE, AUTO_LOGIN } from "./config.js";

const tty = process.stdout.isTTY;
const c = {
  g: (s) => (tty ? `\x1b[32m${s}\x1b[0m` : s),
  r: (s) => (tty ? `\x1b[31m${s}\x1b[0m` : s),
  y: (s) => (tty ? `\x1b[33m${s}\x1b[0m` : s),
  b: (s) => (tty ? `\x1b[1m${s}\x1b[0m` : s),
};

const HELP = `
${c.b("Portflow-token kopiëren")}
  1. Open in Chrome: Canvas → Portfolio (Portflow).
  2. Cmd+Option+I → tabblad Network → filter op ${c.b("api/v1")}.
  3. Klik iets aan in Portflow, rechtsklik een api/v1-request → Copy → ${c.b("Copy as cURL")}.
  4. Voer ${c.b("portflow-docent-token")} uit (zonder argumenten).
  Het token is 8 uur geldig.
`;

const CANVAS_HELP = `
${c.b("Canvas-toegangstoken maken")}
  1. Canvas → Account → Instellingen → "Goedgekeurde integraties" → + Nieuw toegangstoken.
  2. Doel: "Portflow docent MCP". Kies een korte vervaldatum.
  3. Kopieer het token en voer ${c.b("portflow-docent-token canvas")} uit.
`;

function clipboard() {
  try {
    return execFileSync("pbpaste", { encoding: "utf8" });
  } catch {
    return "";
  }
}
function clearClipboard() {
  try {
    execFileSync("pbcopy", { input: "" });
  } catch {}
}

const JWT = /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/;
function extractToken(text) {
  if (!text) return null;
  const bearer = text.match(new RegExp(`bearer\\s+(${JWT.source})`, "i"));
  if (bearer) return bearer[1];
  return text.match(JWT)?.[0] ?? null;
}

function expiry(token) {
  const p = jwtClaims(token);
  if (!p?.exp) return { expired: false, text: "onbekende vervaltijd" };
  const mins = Math.round((p.exp * 1000 - Date.now()) / 60000);
  const at = new Date(p.exp * 1000).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });
  if (mins <= 0) return { expired: true, text: `verlopen om ${at}` };
  return { expired: false, text: `geldig tot ${at} (nog ${Math.floor(mins / 60)}u ${mins % 60}m)` };
}

async function checkPortflow(token) {
  try {
    const res = await fetch(`${PORTFLOW_BASE}/api/v1/users/current`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    if (res.status === 401) return { ok: false, msg: "Portflow weigert het token (401)" };
    if (!res.ok) return { ok: false, msg: `Portflow antwoordde ${res.status}` };
    const me = await res.json();
    return { ok: true, msg: `ingelogd als ${me?.name || me?.full_name || "onbekend"}` };
  } catch (e) {
    return { ok: null, msg: `Portflow niet bereikbaar (${e.message})` };
  }
}

async function savePortflow(source) {
  const token = extractToken(source);
  if (!token) {
    console.log(c.r("✗ Geen Portflow-token gevonden op het klembord."));
    console.log(HELP);
    process.exit(1);
  }
  const exp = expiry(token);
  if (exp.expired) {
    console.log(c.r(`✗ Dit token is al ${exp.text}.`));
    process.exit(1);
  }
  const r = await checkPortflow(token);
  if (r.ok === false) {
    console.log(c.r(`✗ Niet opgeslagen: ${r.msg}.`));
    process.exit(1);
  }
  saveToken(token);
  clearClipboard();
  console.log(c.g(`✓ Token opgeslagen in ${TOKEN_FILE}, ${r.msg}, ${exp.text}. Klembord gewist.`));
}

async function saveCanvas(source) {
  const m = (source || "").match(/\b\d{2,6}~[A-Za-z0-9]{30,}\b/);
  if (!m) {
    console.log(c.r("✗ Geen Canvas-token gevonden (ze zien eruit als 1234~AbC…)."));
    console.log(CANVAS_HELP);
    process.exit(1);
  }
  const res = await fetch(`${CANVAS_BASE}/api/v1/users/self`, { headers: { Authorization: `Bearer ${m[0]}` } });
  if (!res.ok) {
    console.log(c.r(`✗ Canvas weigert het token (${res.status}).`));
    process.exit(1);
  }
  const me = await res.json();
  writeFileSync(CANVAS_TOKEN_FILE, m[0] + "\n", { mode: 0o600 });
  chmodSync(CANVAS_TOKEN_FILE, 0o600);
  clearClipboard();
  console.log(c.g(`✓ Canvas-token opgeslagen voor ${me.name || "jou"} in ${CANVAS_TOKEN_FILE}. Klembord gewist.`));
  if (!AUTO_LOGIN) console.log("  Automatisch Portflow-inloggen staat uit (PORTFLOW_AUTO_LOGIN). Het token wordt alleen gebruikt voor de Canvas-API.");
}

async function status() {
  const ct = canvasToken();
  console.log(ct ? c.g(`Canvas-token: aanwezig (${CANVAS_BASE})`) : c.y("Canvas-token: niet ingesteld (nodig voor inleveringen en rubrics)"));
  console.log(`Automatisch Portflow-inloggen: ${AUTO_LOGIN ? (ct ? c.g("aan") : c.y("aan, maar geen Canvas-token")) : "uit"}`);
  let t = null;
  try {
    t = readFileSync(TOKEN_FILE, "utf8").trim();
  } catch {}
  if (!t) {
    console.log(c.y("Portflow-token: niet opgeslagen."));
    return console.log(HELP);
  }
  const exp = expiry(t);
  if (exp.expired) return console.log(c.r(`Portflow-token: ${exp.text}.`));
  const r = await checkPortflow(t);
  console.log(`${r.ok ? c.g("✓") : r.ok === false ? c.r("✗") : c.y("?")} Portflow-token: ${r.msg}; ${exp.text}.`);
}

const cmd = process.argv[2];
const piped = () => (process.stdin.isTTY ? "" : readFileSync(0, "utf8"));

if (!cmd) await savePortflow(piped() || clipboard());
else if (cmd === "status") await status();
else if (cmd === "canvas") await saveCanvas(piped() || clipboard());
else if (cmd === "refresh") {
  if (!AUTO_LOGIN || !canvasToken()) {
    console.log(c.y("Vereist PORTFLOW_AUTO_LOGIN=true en een Canvas-token."));
    process.exit(1);
  }
  const t = await launchForToken();
  saveToken(t);
  console.log(c.g(`✓ Nieuw Portflow-token, ${expiry(t).text}.`));
} else if (cmd === "clear") {
  for (const f of process.argv[3] === "all" ? [TOKEN_FILE, CANVAS_TOKEN_FILE] : [TOKEN_FILE]) {
    try {
      unlinkSync(f);
      console.log(c.g(`✓ ${f} verwijderd.`));
    } catch {}
  }
} else {
  console.log(`Gebruik: portflow-docent-token [status|canvas|refresh|clear [all]]${HELP}`);
}
