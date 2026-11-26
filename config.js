// Central configuration. Everything can be overridden with environment variables.
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const strip = (u) => u.replace(/\/$/, "");
const home = homedir();

export const PORTFLOW_BASE = strip(process.env.PORTFLOW_BASE_URL || "https://portfolio.drieam.app");
export const CANVAS_BASE = strip(process.env.CANVAS_BASE_URL || "https://fontysict.instructure.com");
// Canvas page that launches Portflow (Canvas → Portfolio in the global nav; copy the path from the address bar).
export const LTI_TOOL_PATH =
  process.env.PORTFLOW_LTI_TOOL_PATH || "/accounts/1/external_tools/23360?launch_type=global_navigation";

// Separate file names so this never collides with the student version (portflow-mcp).
export const TOKEN_FILE = process.env.PORTFLOW_TOKEN_FILE || join(home, ".portflow-docent-token");
export const CANVAS_TOKEN_FILE = process.env.CANVAS_TOKEN_FILE || join(home, ".portflow-docent-canvas-token");

// The only place this server writes: downloaded files and assessment drafts.
export const REVIEW_DIR = resolve(process.env.PORTFLOW_REVIEW_DIR || join(home, "Portflow-beoordelingen"));

// Automatic login via a Canvas token is OFF unless explicitly enabled: a teacher's Canvas token is powerful.
export const AUTO_LOGIN = /^(1|true|yes|ja)$/i.test(process.env.PORTFLOW_AUTO_LOGIN || "");

export const USER_AGENT = "portflow-docent-mcp/0.1 (+local)";
