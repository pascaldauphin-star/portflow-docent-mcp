// Local review folder: the ONLY place this server writes to.
// Layout: REVIEW_DIR/<opdracht>/<student>/oordeel.md (+ oordeel-<tijd>.md for older drafts, bestanden/ for downloads)
import { mkdir, writeFile, readFile, readdir, rename, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { REVIEW_DIR } from "./config.js";
import { ToolError } from "./http.js";

export function slug(label, what = "naam") {
  const s = String(label ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9 _.-]+/g, "-")
    .replace(/\s+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 80);
  if (!s) throw new ToolError(`Ongeldige ${what}: "${label}"`);
  return s;
}

// Resolve a path inside REVIEW_DIR and refuse anything that escapes it.
export function inReview(...parts) {
  const p = resolve(REVIEW_DIR, ...parts);
  if (p !== REVIEW_DIR && !p.startsWith(REVIEW_DIR + sep)) throw new ToolError("Pad buiten de beoordelingsmap geweigerd.");
  return p;
}

const stamp = () => new Date().toISOString().replace(/[:]/g, "-").replace(/\..+$/, "");

export async function saveDraft(assignment, student, markdown, meta = {}) {
  const dir = inReview(slug(assignment, "opdracht"), slug(student, "student"));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "oordeel.md");
  let previous = null;
  try {
    await stat(file);
    previous = join(dir, `oordeel-${stamp()}.md`);
    await rename(file, previous);
  } catch {}
  const header = [
    "---",
    `opdracht: ${JSON.stringify(String(assignment))}`,
    `student: ${JSON.stringify(String(student))}`,
    ...Object.entries(meta)
      .filter(([, v]) => v !== undefined && v !== null && v !== "")
      .map(([k, v]) => `${k}: ${JSON.stringify(v)}`),
    `opgesteld: ${JSON.stringify(new Date().toISOString())}`,
    'status: "CONCEPT - niet verstuurd naar Canvas of Portflow"',
    "---",
    "",
  ].join("\n");
  await writeFile(file, header + markdown.trim() + "\n", { mode: 0o600 });
  return { saved: file, previous_version: previous };
}

export async function readDraft(assignment, student) {
  const file = inReview(slug(assignment, "opdracht"), slug(student, "student"), "oordeel.md");
  try {
    return { file, content: await readFile(file, "utf8") };
  } catch {
    throw new ToolError(`Nog geen oordeel voor ${student} bij ${assignment}.`);
  }
}

export async function listReview(assignment) {
  const root = assignment ? inReview(slug(assignment, "opdracht")) : inReview();
  const out = [];
  async function walk(dir, depth) {
    let entries = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      const rel = p.slice(REVIEW_DIR.length + 1);
      if (e.isDirectory()) {
        if (depth < 3) await walk(p, depth + 1);
      } else out.push(rel);
    }
  }
  await walk(root, 0);
  return { review_dir: REVIEW_DIR, files: out.sort() };
}

export async function saveDownload(assignment, student, filename, bytes) {
  const dir = inReview(slug(assignment, "opdracht"), slug(student, "student"), "bestanden");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = inReview(slug(assignment, "opdracht"), slug(student, "student"), "bestanden", slug(filename, "bestandsnaam"));
  await writeFile(file, bytes, { mode: 0o600 });
  return file;
}
