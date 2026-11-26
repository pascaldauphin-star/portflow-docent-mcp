// Smoke test: runs the MCP server against a local mock of Portflow + Canvas and calls every tool.
// Run: npm test
import http from "node:http";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = dirname(fileURLToPath(import.meta.url));
const jwt = (exp) =>
  ["e30", Buffer.from(JSON.stringify({ exp, sub: "teacher" })).toString("base64url"), "sig"]
    .map((p, i) => (i === 0 ? "eyJhbGciOiJub25lIn0" : p))
    .join(".");
const TOKEN = jwt(Math.floor(Date.now() / 1000) + 3600);
const CANVAS_TOKEN = "1234~" + "a".repeat(40);
const methods = new Set();

const srv = http.createServer((req, res) => {
  methods.add(req.method);
  const u = new URL(req.url, "http://x");
  const json = (code, body, headers = {}) => {
    res.writeHead(code, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  const base = `http://127.0.0.1:${srv.address().port}`;
  // file download (signed URL on the Portflow host in this mock)
  if (u.pathname === "/files/verslag.pdf") {
    res.writeHead(200, { "content-type": "application/pdf", "content-disposition": 'attachment; filename="Verslag S3.pdf"' });
    return res.end("%PDF-1.4 mock");
  }
  // Canvas
  if (u.pathname.startsWith("/canvas/api/v1/")) {
    if (req.headers.authorization !== `Bearer ${CANVAS_TOKEN}`) return json(401, {});
    const p = u.pathname.slice("/canvas/api/v1".length);
    if (p === "/courses") return json(200, [{ id: 7, name: "Cyber Security S3", course_code: "CS3", term: { name: "2026-2027" } }]);
    if (p === "/courses/7/assignments")
      return json(200, [{ id: 99, name: "Portfolio eind", submission_types: ["external_tool"], rubric: [{}], points_possible: 10 }]);
    if (p === "/courses/7/assignments/99")
      return json(200, {
        id: 99,
        name: "Portfolio eind",
        description: "<p>Lever je <strong>portfolio</strong> in.</p>",
        points_possible: 10,
        rubric: [{ id: "c1", description: "Reflectie", long_description: "Diepgang", points: 5, ratings: [{ description: "Goed", points: 5 }] }],
      });
    if (p === "/courses/7/assignments/99/submissions") {
      if (u.searchParams.get("page") === "2")
        return json(200, [{ user_id: 2, user: { name: "Bram" }, workflow_state: "unsubmitted", submitted_at: null }]);
      return json(
        200,
        [
          {
            user_id: 1,
            user: { name: "Anna de Vries", sortable_name: "Vries, Anna de" },
            workflow_state: "submitted",
            submitted_at: "2026-11-20T10:00:00Z",
            submission_type: "basic_lti_launch",
            url: "https://portfolio.drieam.app/snapshots/555?portfolio_id=42",
          },
          {
            user_id: 3,
            user: { name: "Chris Jansen" },
            workflow_state: "submitted",
            submitted_at: "2026-11-21T10:00:00Z",
            submission_type: "basic_lti_launch",
            url: "https://fontysict.instructure.com/courses/7/external_tools/retrieve?display=borderless&url=https%3A%2F%2Fportfolio.drieam.app%2Flti%2Flaunches%3Ffrozen_portfolio_id%3D42",
          },
        ],
        { link: `<${base}/canvas/api/v1/courses/7/assignments/99/submissions?page=2>; rel="next"` }
      );
    }
    return json(404, {});
  }
  // Portflow
  if (!u.pathname.startsWith("/api/v1/")) return json(404, {});
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, {});
  const p = u.pathname.slice("/api/v1".length);
  const routes = {
    "/users/current": { id: 1, name: "Pascal (docent)" },
    "/frozen-portfolios/42": { id: 42, name: "Snapshot S3", frozen_at: "2026-11-21T10:00:00Z" },
    "/snapshots/555": { id: 555, portfolio_id: 42, collections: [{ id: 3, name: "Semester 3" }] },
    "/portfolios/42/sections": [{ id: 10, name: "S3" }],
    "/portfolios/42/collections": [{ id: 3, name: "Semester 3", section_id: 10, evidence_count: 1 }],
    "/portfolios/42/collections/3": { id: 3, description: "<p>Mijn <em>proces</em></p>" },
    "/portfolios/42/collections/3/collection-goals": [{ id: 1, goal: { id: 8 } }],
    "/portfolios/42/collections/3/evidence": [],
    "/portfolios/42/collections/3/comments": [],
    "/portfolios/42/goals/8/evidence/in-collection/3": [{ id: 77, name: "Pentest verslag" }],
    "/portfolios/42/evidence": [{ id: 77, name: "Pentest verslag" }],
    "/portfolios/42/evidence/77": { id: 77, name: "Pentest verslag", description: "<p>Reflectie</p>" },
    "/portfolios/42/evidence/77/versions/latest": { id: 900, files: [{ id: 5, file: { file_name: "verslag.pdf" } }] },
    "/portfolios/42/evidence/77/versions": [{ id: 900 }],
    "/portfolios/42/evidence/77/goals": [],
    "/portfolios/42/evidence/77/sub-goals": [],
    "/portfolios/42/evidence/77/collections": [],
    "/portfolios/42/evidence/77/comments": [],
    "/portfolios/42/goals": [{ id: 8, name: "LU1" }],
    "/portfolios/42/goal-sets": [],
    "/portfolios/42/progress-review/reviews": [],
    "/portfolios/42/evidence-version-files/5/preview-url": { url: `${base}/files/verslag.pdf` },
  };
  if (p in routes) return json(200, routes[p]);
  return json(404, {});
});

await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;
const reviewDir = mkdtempSync(join(tmpdir(), "pf-review-"));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(here, "..", "server.js")],
  env: {
    PATH: process.env.PATH,
    HOME: mkdtempSync(join(tmpdir(), "pf-home-")),
    PORTFLOW_BASE_URL: base,
    CANVAS_BASE_URL: `${base}/canvas`,
    PORTFLOW_TOKEN: TOKEN,
    CANVAS_API_TOKEN: CANVAS_TOKEN,
    PORTFLOW_REVIEW_DIR: reviewDir,
  },
});
const client = new Client({ name: "smoke", version: "0" });
await client.connect(transport);

const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content[0].text;
  return { error: Boolean(r.isError), text, data: r.isError ? null : JSON.parse(text) };
};
const okCall = async (name, args) => {
  const r = await call(name, args);
  assert.ok(!r.error, `${name} failed: ${r.text}`);
  console.log(`✓ ${name}`);
  return r.data;
};

const tools = (await client.listTools()).tools.map((t) => t.name);
console.log("tools:", tools.join(", "));

const st = await okCall("token_status");
assert.equal(st.portflow.token_present, true);
assert.equal(st.portflow.auto_login, "uit");
await okCall("whoami");
assert.equal((await okCall("list_my_courses"))[0].id, 7);
assert.equal((await okCall("list_assignments", { course_id: 7 }))[0].has_rubric, true);
const rub = await okCall("get_assignment_rubric", { course_id: 7, assignment_id: 99 });
assert.equal(rub.rubric[0].criterion_id, "c1");
assert.ok(rub.description_text.includes("portfolio"));

const subs = await okCall("list_submissions", { course_id: 7, assignment_id: 99 });
assert.equal(subs.length, 2, "unsubmitted (page 2) filtered out, pagination followed");
assert.deepEqual(subs[0].portflow_links, ["https://portfolio.drieam.app/snapshots/555?portfolio_id=42"]);
assert.equal(subs[1].frozen_portfolio_id, "42", "frozen id found inside URL-encoded Canvas launch URL");
assert.ok(subs[1].portflow_links[0].startsWith("https://portfolio.drieam.app/lti/launches"));
const allSubs = await okCall("list_submissions", { course_id: 7, assignment_id: 99, only_submitted: false });
assert.equal(allSubs.length, 3);

const frozen = await okCall("get_submitted_portfolio", { frozen_portfolio_id: 42 });
assert.equal(frozen.portfolio_id, "42");
assert.equal(frozen.collections[0].id, 3);
assert.equal(frozen.frozen_portfolio.name, "Snapshot S3");
const res2 = await okCall("resolve_portflow_link", { url: subs[1].portflow_links[0] });
assert.equal(res2.api_path, "/frozen-portfolios/42");

const res = await okCall("resolve_portflow_link", { url: subs[0].portflow_links[0] });
assert.equal(res.found, true);
assert.equal(res.api_path, "/snapshots/555");

assert.equal((await okCall("portflow_get", { path: "/portfolios/42/collections" })).data[0].id, 3);
assert.equal((await okCall("list_collections", { portfolio_id: 42 })).sections[0].collections[0].id, 3);
const col = await okCall("get_collection", { portfolio_id: 42, collection_id: 3 });
assert.equal(col.goals[0].evidence[0].id, 77);
assert.equal(col.collection.description_text, "Mijn proces");
await okCall("list_evidence", { portfolio_id: 42 });
const ev = await okCall("get_evidence", { portfolio_id: 42, evidence_id: 77 });
assert.equal(ev.latest_version.files[0].id, 5);
await okCall("list_goals", { portfolio_id: 42 });

const dl = await okCall("download_evidence_file", { portfolio_id: 42, file_id: 5, assignment: "Portfolio eind", student: subs[0].student_label });
assert.ok(dl.saved.endsWith(join("Portfolio_eind", "Anna_de_Vries", "bestanden", "Verslag_S3.pdf")), dl.saved);
assert.equal(readFileSync(dl.saved, "utf8"), "%PDF-1.4 mock");

const d1 = await okCall("save_assessment_draft", {
  assignment: "Portfolio eind",
  student: "Anna de Vries",
  markdown: "## Reflectie\nGoed (5/5) — zie 'Pentest verslag'.",
  proposed_score: 8,
});
assert.equal(d1.previous_version, null);
const d2 = await okCall("save_assessment_draft", { assignment: "Portfolio eind", student: "Anna de Vries", markdown: "Versie 2" });
assert.ok(d2.previous_version && existsSync(d2.previous_version), "old draft kept");
const rd = await okCall("read_assessment_draft", { assignment: "Portfolio eind", student: "Anna de Vries" });
assert.ok(rd.content.includes("Versie 2") && rd.content.includes("CONCEPT"));
const ls = await okCall("list_review_folder", {});
assert.equal(ls.files.length, 3);

// Safety checks
for (const [name, args] of [
  ["portflow_get", { path: "/../../etc/passwd" }],
  ["portflow_get", { path: "https://evil.example/api/v1/x" }],
  ["portflow_get", { path: "//evil.example/x" }],
  ["save_assessment_draft", { assignment: "../../..", student: "x", markdown: "x" }],
  ["read_assessment_draft", { assignment: "..", student: ".." }],
  ["resolve_portflow_link", { url: "https://evil.example/snapshots/1" }],
]) {
  const r = await call(name, args);
  assert.ok(r.error, `${name} ${JSON.stringify(args)} should be refused, got: ${r.text.slice(0, 200)}`);
  console.log(`✓ refused ${name} ${JSON.stringify(args)}`);
}
// Path that slugs into something harmless stays inside the review dir
const weird = await okCall("save_assessment_draft", { assignment: "a/../../b", student: "c\\d", markdown: "x" });
assert.ok(weird.saved.startsWith(reviewDir), weird.saved);

assert.deepEqual([...methods].sort(), ["GET"], "server must only ever send GET requests");
console.log("✓ only GET requests were sent:", [...methods].join(","));

await client.close();
srv.close();
console.log("\nAll smoke tests passed.");
