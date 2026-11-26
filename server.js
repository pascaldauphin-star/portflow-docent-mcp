#!/usr/bin/env node
// portflow-docent-mcp: unofficial, READ-ONLY MCP server for teachers.
// Review what students submitted (Canvas assignments + Portflow portfolios/snapshots) and draft an
// assessment offline. Nothing is ever sent back to Portflow or Canvas: the only writes go to a local folder.
//
// Builds on portflow-mcp by christianchill (MIT) for the Portflow login and API map.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { getToken, jwtClaims, autoLoginEnabled, canvasToken } from "./auth.js";
import { pfGet, pfGetAll, pfRequest, cvGet, cvGetAll, safeApiPath, ToolError } from "./http.js";
import { saveDraft, readDraft, listReview, saveDownload } from "./store.js";
import { PORTFLOW_BASE, CANVAS_BASE, REVIEW_DIR, AUTO_LOGIN } from "./config.js";

const PSEUDONYMIZE = /^(1|true|yes|ja)$/i.test(process.env.PORTFLOW_PSEUDONYMIZE || "");
const MAX_OUTPUT_CHARS = Number(process.env.PORTFLOW_MAX_OUTPUT_CHARS) || 120_000;
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

// ── output helpers ───────────────────────────────────────────────────────────
export function htmlToText(html) {
  if (typeof html !== "string" || !/[<&]/.test(html)) return html;
  return html
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function addPlainText(obj) {
  if (Array.isArray(obj)) return obj.map(addPlainText);
  if (!obj || typeof obj !== "object") return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = addPlainText(v);
    if (typeof v === "string" && /^(description|body|content|text|message|reflection|long_description)$/i.test(k) && /<[a-z]/i.test(v)) {
      out[`${k}_text`] = htmlToText(v);
    }
  }
  return out;
}

function ok(value) {
  let text = JSON.stringify(addPlainText(value), null, 2);
  if (text.length > MAX_OUTPUT_CHARS) {
    text = text.slice(0, MAX_OUTPUT_CHARS) + `\n… [ingekort: ${text.length} tekens; vraag een kleiner deel op, bv. per pagina]`;
  }
  return { content: [{ type: "text", text }] };
}

function wrap(fn) {
  return async (args) => {
    try {
      return ok(await fn(args ?? {}));
    } catch (err) {
      const msg = err instanceof ToolError ? err.message : `Onverwachte fout: ${err?.message || err}`;
      return { content: [{ type: "text", text: msg }], isError: true };
    }
  };
}

async function settle(entries) {
  const results = await Promise.allSettled(entries.map(([, p]) => p));
  const out = {};
  entries.forEach(([key], i) => {
    const r = results[i];
    out[key] = r.status === "fulfilled" ? r.value : { error: r.reason?.message || String(r.reason) };
  });
  return out;
}

const PORTFLOW_LINK = /https?:\/\/(?:[\w-]+\.)*(?:drieam|portflow)\.app(?:[\/?#][^\s"'<>]*)?/gi;
export function portflowLinks(...texts) {
  const found = new Set();
  for (const t of texts) {
    if (typeof t !== "string") continue;
    let decoded = t;
    try {
      decoded = decodeURIComponent(t); // Canvas wraps tool URLs, e.g. ...retrieve?url=https%3A%2F%2Fportfolio.drieam.app...
    } catch {}
    for (const s of new Set([t, decoded])) for (const m of s.matchAll(PORTFLOW_LINK)) found.add(m[0].replace(/&amp;/g, "&"));
  }
  return [...found];
}

// Pull a frozen-portfolio (submitted snapshot) id out of a URL, if one is visible.
export function frozenPortfolioId(url) {
  if (typeof url !== "string") return null;
  const m =
    url.match(/frozen[-_]portfolios?\/(\d+)/i) ||
    url.match(/[?&](?:frozen_portfolio_id|frozen_portfolio|snapshot_id)=(\d+)/i);
  return m ? m[1] : null;
}

const studentLabel = (user, userId) => (PSEUDONYMIZE ? `student-${userId}` : user?.name || `student-${userId}`);

// ── server ───────────────────────────────────────────────────────────────────
const server = new McpServer({ name: "portflow-docent", version: "0.1.0" });
const id = z.union([z.number().int(), z.string().regex(/^[\w-]+$/)]).describe("Id (getal)");
const READ = { readOnlyHint: true, openWorldHint: true };
const LOCAL_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const P = (portfolio_id) => `/portfolios/${portfolio_id}`;

// — status ————————————————————————————————————————————————————————————————
server.registerTool(
  "token_status",
  {
    description: "Check the Portflow and Canvas login, and show where local review files are stored.",
    inputSchema: {},
    annotations: READ,
  },
  wrap(async () => {
    const t = await getToken().catch(() => null);
    const claims = t ? jwtClaims(t) : null;
    return {
      portflow: {
        base: PORTFLOW_BASE,
        token_present: Boolean(t),
        expires_at: claims?.exp ? new Date(claims.exp * 1000).toISOString() : null,
        minutes_left: claims?.exp ? Math.round((claims.exp * 1000 - Date.now()) / 60000) : null,
        auto_login: AUTO_LOGIN ? (autoLoginEnabled() ? "aan" : "aan, maar geen Canvas-token") : "uit",
      },
      canvas: { base: CANVAS_BASE, token_present: Boolean(canvasToken()) },
      review_dir: REVIEW_DIR,
      pseudonymize: PSEUDONYMIZE,
    };
  })
);

server.registerTool(
  "whoami",
  { description: "Your own Portflow user profile (to confirm you are logged in as the teacher).", inputSchema: {}, annotations: READ },
  wrap(() => pfGet("/users/current"))
);

// — Canvas: find what was submitted ——————————————————————————————————————
server.registerTool(
  "list_my_courses",
  { description: "Canvas courses where you are a teacher.", inputSchema: {}, annotations: READ },
  wrap(async () =>
    (await cvGetAll("/courses?enrollment_type=teacher&state[]=available&per_page=100")).map((c) => ({
      id: c.id,
      name: c.name,
      course_code: c.course_code,
      term: c.term?.name,
    }))
  )
);

server.registerTool(
  "list_assignments",
  {
    description: "Assignments in a Canvas course (id, name, due date, submission types, whether a rubric is attached).",
    inputSchema: { course_id: id, search: z.string().optional().describe("Optional search term for the assignment name") },
    annotations: READ,
  },
  wrap(async ({ course_id, search }) => {
    const q = search ? `&search_term=${encodeURIComponent(search)}` : "";
    return (await cvGetAll(`/courses/${course_id}/assignments?per_page=100${q}`)).map((a) => ({
      id: a.id,
      name: a.name,
      due_at: a.due_at,
      points_possible: a.points_possible,
      submission_types: a.submission_types,
      has_rubric: Boolean(a.rubric?.length),
      needs_grading_count: a.needs_grading_count,
    }));
  })
);

server.registerTool(
  "get_assignment_rubric",
  {
    description:
      "Assignment description and its Canvas rubric (criteria, ratings, points). Use this as the assessment framework when drafting an oordeel.",
    inputSchema: { course_id: id, assignment_id: id },
    annotations: READ,
  },
  wrap(async ({ course_id, assignment_id }) => {
    const a = await cvGet(`/courses/${course_id}/assignments/${assignment_id}`);
    return {
      id: a.id,
      name: a.name,
      description: a.description,
      points_possible: a.points_possible,
      due_at: a.due_at,
      grading_type: a.grading_type,
      rubric_settings: a.rubric_settings,
      rubric: (a.rubric || []).map((c) => ({
        criterion_id: c.id,
        description: c.description,
        long_description: c.long_description,
        points: c.points,
        ratings: (c.ratings || []).map((r) => ({ description: r.description, long_description: r.long_description, points: r.points })),
      })),
    };
  })
);

server.registerTool(
  "list_submissions",
  {
    description:
      "Submissions for a Canvas assignment, with any Portflow links (submitted snapshots) extracted. " +
      "Returns a student_label per submission: use that label for download_evidence_file and save_assessment_draft.",
    inputSchema: {
      course_id: id,
      assignment_id: id,
      only_submitted: z.boolean().default(true).describe("Skip students who have not submitted anything"),
    },
    annotations: READ,
  },
  wrap(async ({ course_id, assignment_id, only_submitted = true }) => {
    const subs = await cvGetAll(`/courses/${course_id}/assignments/${assignment_id}/submissions?include[]=user&per_page=100`);
    return subs
      .filter((s) => !only_submitted || (s.workflow_state !== "unsubmitted" && s.submitted_at))
      .map((s) => ({
        user_id: s.user_id,
        student_label: studentLabel(s.user, s.user_id),
        ...(PSEUDONYMIZE ? {} : { name: s.user?.name, sortable_name: s.user?.sortable_name }),
        submitted_at: s.submitted_at,
        late: s.late,
        attempt: s.attempt,
        workflow_state: s.workflow_state,
        submission_type: s.submission_type,
        score: s.score,
        url: s.url,
        body: s.body,
        attachments: (s.attachments || []).map((f) => ({ id: f.id, filename: f.filename, size: f.size, content_type: f["content-type"] })),
        portflow_links: portflowLinks(s.url, s.body, ...(s.attachments || []).map((f) => f.url)),
        frozen_portfolio_id: [s.url, s.body, ...portflowLinks(s.url, s.body)].map(frozenPortfolioId).find(Boolean) ?? null,
      }));
  })
);

// — Portflow: submitted snapshots ("frozen portfolios") ————————————————————————
// Verified in SpeedGrader (Nov 2026): the submission view loads /frozen-portfolios/{id} and then reads the
// snapshot with the normal portfolio endpoints, using that same id as portfolio id.
server.registerTool(
  "get_submitted_portfolio",
  {
    description:
      "Overview of a submitted portfolio snapshot (Portflow 'frozen portfolio'): its metadata plus sections and collections. " +
      "The returned portfolio_id works with list_collections, get_collection, list_evidence, get_evidence and list_goals. " +
      "Get the id from list_submissions → frozen_portfolio_id, from resolve_portflow_link, or from DevTools in SpeedGrader " +
      "(request /api/v1/frozen-portfolios/<id>).",
    inputSchema: { frozen_portfolio_id: id },
    annotations: READ,
  },
  wrap(async ({ frozen_portfolio_id }) => {
    const frozen = await pfGet(`/frozen-portfolios/${frozen_portfolio_id}`);
    const pid = String(frozen?.portfolio_id ?? frozen?.portfolio?.id ?? frozen_portfolio_id);
    const p = P(pid);
    const parts = await settle([
      ["sections", pfGetAll(`${p}/sections?page=1&per_page=50`)],
      ["collections", pfGetAll(`${p}/collections?page=1`)],
    ]);
    const collections = Array.isArray(parts.collections)
      ? parts.collections.map((c) => ({
          id: c.id,
          name: c.name,
          subtitle: c.subtitle,
          section_id: c.section_id,
          evidence_count: c.evidence_count,
          goals_count: c.goals_count,
        }))
      : parts.collections;
    return { portfolio_id: pid, frozen_portfolio: frozen, sections: parts.sections, collections };
  })
);

// — Portflow: read portfolios (yours or ones shared with you) ————————————————
server.registerTool(
  "resolve_portflow_link",
  {
    description:
      "EXPERIMENTAL. Given a Portflow link from a submission (see list_submissions → portflow_links), try likely Portflow API " +
      "paths to fetch the submitted snapshot/portfolio. Reports every path tried. If none work, use portflow_get with the path " +
      "you see in DevTools when you open that link yourself.",
    inputSchema: { url: z.string().url() },
    annotations: READ,
  },
  wrap(async ({ url }) => {
    const u = new URL(url);
    if (!/(drieam\.app|portflow\.app)$/.test(u.hostname)) throw new ToolError("Dit is geen Portflow-link.");
    const candidates = new Set();
    const frozen = frozenPortfolioId(url);
    if (frozen) candidates.add(`/frozen-portfolios/${frozen}`);
    const path = u.pathname.replace(/\/$/, "");
    if (path.startsWith("/api/v1/")) candidates.add(path.slice("/api/v1".length));
    else if (path && !path.startsWith("/lti")) candidates.add(path);
    for (const m of path.matchAll(/(snapshots?|portfolio-snapshots|submissions|portfolios)\/([\w-]+)/g)) {
      const [, kind, v] = m;
      if (kind === "portfolios") candidates.add(`/portfolios/${v}`);
      else for (const k of ["snapshots", "portfolio-snapshots", "submissions"]) candidates.add(`/${k}/${v}`);
    }
    for (const [k, v] of u.searchParams) {
      if (/id$/i.test(k) && /^[\w-]+$/.test(v)) {
        if (/^\d+$/.test(v)) candidates.add(`/frozen-portfolios/${v}`);
        if (/portfolio/i.test(k)) candidates.add(`/portfolios/${v}`);
        else for (const kind of ["snapshots", "portfolio-snapshots", "submissions"]) candidates.add(`/${kind}/${v}`);
      }
    }
    const tried = [];
    for (const c of candidates) {
      try {
        safeApiPath(c);
        const { data } = await pfRequest(c);
        return { found: true, api_path: c, tried, data };
      } catch (e) {
        tried.push({ path: c, error: e.message });
      }
    }
    return {
      found: false,
      tried,
      tip: "Open de link zelf in Chrome met DevTools → Network (filter api/v1) en geef het pad van de eerste request door aan portflow_get.",
    };
  })
);

server.registerTool(
  "portflow_get",
  {
    description:
      "Read-only GET on any Portflow API path under /api/v1 (for endpoints this server has no dedicated tool for, e.g. snapshots " +
      "or portfolios shared with you). Example path: /portfolios/123/shares?page=1. Set all_pages to follow pagination.",
    inputSchema: {
      path: z.string().describe("Path after /api/v1, starting with /"),
      all_pages: z.boolean().default(false),
    },
    annotations: READ,
  },
  wrap(async ({ path, all_pages = false }) => {
    safeApiPath(path);
    if (all_pages) return pfGetAll(path);
    const { data, next } = await pfRequest(path);
    return { has_more: Boolean(next), data };
  })
);

server.registerTool(
  "list_collections",
  {
    description: "Collections in a portfolio, grouped by section. portfolio_id = the student's portfolio (from a link or portflow_get).",
    inputSchema: { portfolio_id: id },
    annotations: READ,
  },
  wrap(async ({ portfolio_id }) => {
    const p = P(portfolio_id);
    const [sections, collections] = await Promise.all([pfGetAll(`${p}/sections?page=1`), pfGetAll(`${p}/collections?page=1`)]);
    const bySection = new Map(sections.map((s) => [s.id, { id: s.id, name: s.name, collections: [] }]));
    const rest = [];
    for (const c of collections) {
      const slim = { id: c.id, name: c.name, subtitle: c.subtitle, evidence_count: c.evidence_count, goals_count: c.goals_count };
      (bySection.get(c.section_id)?.collections ?? rest).push(slim);
    }
    return { sections: [...bySection.values()], collections_without_section: rest };
  })
);

server.registerTool(
  "get_collection",
  {
    description: "Full view of one collection: description, goals with their evidence, evidence not in a goal, and feedback.",
    inputSchema: { portfolio_id: id, collection_id: id },
    annotations: READ,
  },
  wrap(async ({ portfolio_id, collection_id }) => {
    const p = P(portfolio_id);
    const c = `${p}/collections/${collection_id}`;
    const base = await settle([
      ["collection", pfGet(c)],
      ["goals", pfGetAll(`${c}/collection-goals?page=1&per_page=50`)],
      ["evidence_not_in_a_goal", pfGetAll(`${c}/evidence?not_in_a_goal=true&page=1`)],
      ["comments", pfGetAll(`${c}/comments?page=1`)],
    ]);
    if (Array.isArray(base.goals)) {
      base.goals = await Promise.all(
        base.goals.map(async (g) => {
          const goalId = g.goal_id ?? g.goal?.id ?? g.id;
          try {
            return { ...g, evidence: await pfGetAll(`${p}/goals/${goalId}/evidence/in-collection/${collection_id}?page=1`) };
          } catch (e) {
            return { ...g, evidence: { error: e.message } };
          }
        })
      );
    }
    return base;
  })
);

server.registerTool(
  "list_evidence",
  {
    description: "Evidence items in a portfolio, newest first.",
    inputSchema: {
      portfolio_id: id,
      page: z.number().int().min(1).default(1),
      per_page: z.number().int().min(1).max(100).default(20),
    },
    annotations: READ,
  },
  wrap(async ({ portfolio_id, page = 1, per_page = 20 }) => {
    const { data, next } = await pfRequest(
      `${P(portfolio_id)}/evidence?order_by=created_at&order_direction=desc&page=${page}&per_page=${per_page}`
    );
    return { page, has_more: Boolean(next), evidence: data };
  })
);

server.registerTool(
  "get_evidence",
  {
    description: "Full view of one evidence item: details, latest version (with file ids), version history, goals, collections and feedback.",
    inputSchema: { portfolio_id: id, evidence_id: id },
    annotations: READ,
  },
  wrap(async ({ portfolio_id, evidence_id }) => {
    const e = `${P(portfolio_id)}/evidence/${evidence_id}`;
    return settle([
      ["evidence", pfGet(e)],
      ["latest_version", pfGet(`${e}/versions/latest`)],
      ["versions", pfGetAll(`${e}/versions?page=1`)],
      ["goals", pfGet(`${e}/goals`)],
      ["sub_goals", pfGet(`${e}/sub-goals`)],
      ["collections", pfGet(`${e}/collections`)],
      ["comments", pfGetAll(`${e}/comments?page=1`)],
    ]);
  })
);

server.registerTool(
  "list_goals",
  {
    description: "Goals and goal sets (learning outcomes) in a portfolio, plus progress reviews.",
    inputSchema: { portfolio_id: id },
    annotations: READ,
  },
  wrap(async ({ portfolio_id }) => {
    const p = P(portfolio_id);
    return settle([
      ["goals", pfGetAll(`${p}/goals?page=1&per_page=50`)],
      ["goal_sets", pfGetAll(`${p}/goal-sets?page=1`)],
      ["progress_reviews", pfGetAll(`${p}/progress-review/reviews?page=1&per_page=25`)],
    ]);
  })
);

// — local: download files and draft the oordeel ——————————————————————————————
function findUrl(data) {
  if (typeof data === "string" && /^https:\/\//.test(data)) return data;
  if (data && typeof data === "object") {
    for (const k of ["url", "preview_url", "download_url", "signed_url"]) if (typeof data[k] === "string") return data[k];
    for (const v of Object.values(data)) {
      const f = findUrl(v);
      if (f) return f;
    }
  }
  return null;
}

function filenameFrom(res, url, fallback) {
  const cd = res.headers.get("content-disposition") || "";
  const star = cd.match(/filename\*\s*=\s*[^']*''([^;]+)/i);
  if (star) return decodeURIComponent(star[1]);
  const plain = cd.match(/filename\s*=\s*"?([^";]+)"?/i);
  if (plain) return plain[1];
  const last = decodeURIComponent(new URL(url).pathname.split("/").pop() || "");
  return last || fallback;
}

server.registerTool(
  "download_evidence_file",
  {
    description:
      "Download a file attached to an evidence version into the local review folder (<opdracht>/<student>/bestanden/), " +
      "so you can open it yourself. file_id comes from get_evidence → latest_version.files[].id.",
    inputSchema: {
      portfolio_id: id,
      file_id: id,
      assignment: z.string().min(1).describe("Opdrachtnaam, bv. 'Portfolio S3 eindbeoordeling'"),
      student: z.string().min(1).describe("student_label uit list_submissions"),
      filename: z.string().optional().describe("Optional file name to save as"),
    },
    annotations: LOCAL_WRITE,
  },
  wrap(async ({ portfolio_id, file_id, assignment, student, filename }) => {
    const info = await pfGet(`${P(portfolio_id)}/evidence-version-files/${file_id}/preview-url`);
    const url = findUrl(info);
    if (!url) throw new ToolError("Portflow gaf geen download-URL terug.");
    const host = new URL(url).hostname;
    if (!(host.endsWith(".amazonaws.com") || url.startsWith(PORTFLOW_BASE + "/"))) {
      throw new ToolError(`Onverwachte download-host ${host}; download geweigerd.`);
    }
    const res = await fetch(url);
    if (!res.ok) throw new ToolError(`Download mislukt: ${res.status}`);
    const len = Number(res.headers.get("content-length") || 0);
    if (len > MAX_DOWNLOAD_BYTES) throw new ToolError(`Bestand is te groot (${Math.round(len / 1e6)} MB).`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MAX_DOWNLOAD_BYTES) throw new ToolError("Bestand is te groot.");
    const name = filename || filenameFrom(res, url, `bestand-${file_id}`);
    const saved = await saveDownload(assignment, student, name, bytes);
    return { saved, bytes: bytes.length, content_type: res.headers.get("content-type") };
  })
);

server.registerTool(
  "save_assessment_draft",
  {
    description:
      "Save a DRAFT assessment (oordeel) as a Markdown file in the local review folder: <opdracht>/<student>/oordeel.md. " +
      "An existing draft is kept as oordeel-<timestamp>.md, never overwritten. Nothing is sent to Canvas or Portflow. " +
      "Structure it along the rubric criteria (get_assignment_rubric), cite the evidence you based each judgement on, " +
      "and mark anything the teacher still has to verify. The teacher decides the final grade.",
    inputSchema: {
      assignment: z.string().min(1).describe("Opdrachtnaam"),
      student: z.string().min(1).describe("student_label uit list_submissions"),
      markdown: z.string().min(1).describe("The draft assessment in Markdown"),
      course_id: z.union([z.number(), z.string()]).optional(),
      assignment_id: z.union([z.number(), z.string()]).optional(),
      user_id: z.union([z.number(), z.string()]).optional(),
      proposed_score: z.union([z.number(), z.string()]).optional().describe("Proposed score/grade (a suggestion only)"),
    },
    annotations: LOCAL_WRITE,
  },
  wrap(async ({ assignment, student, markdown, course_id, assignment_id, user_id, proposed_score }) =>
    saveDraft(assignment, student, markdown, { course_id, assignment_id, user_id, voorgestelde_score: proposed_score })
  )
);

server.registerTool(
  "read_assessment_draft",
  {
    description: "Read the current draft assessment for a student.",
    inputSchema: { assignment: z.string().min(1), student: z.string().min(1) },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  wrap(({ assignment, student }) => readDraft(assignment, student))
);

server.registerTool(
  "list_review_folder",
  {
    description: "List the files in the local review folder (all assignments, or one).",
    inputSchema: { assignment: z.string().optional() },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  wrap(({ assignment }) => listReview(assignment))
);

await server.connect(new StdioServerTransport());
