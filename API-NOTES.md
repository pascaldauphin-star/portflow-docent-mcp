# Portflow API: what a teacher sees

Unofficial and undocumented: Drieam can change this at any time. Student-side endpoints are mapped in
[portflow-mcp/API.md](https://github.com/christianchill/portflow-mcp/blob/main/API.md).

## Submitted portfolio in SpeedGrader (observed November 2026, Fontys ICT)

1. Canvas opens the submission through an LTI launch:
   `https://<canvas>/courses/<course>/external_tools/retrieve?assignment_id=<assignment>&display=borderless&…&url=https%3A%2F%2Fportfolio.drieam.app%2Flti%2Flaunches`
   → `POST portfolio.drieam.app/lti/open_id` → Canvas OIDC → `POST portfolio.drieam.app/lti/launches`.
   The page that comes back is the `SubmissionViewApp`.
2. The app then calls (all `https://portfolio.drieam.app/api/v1`):

| Method | Path | Notes |
|---|---|---|
| GET | `/users/current/preferences` | |
| GET | `/frozen-portfolios/{id}` | **the submitted snapshot** ("frozen portfolio") |
| GET | `/portfolios/{id}/backpack?per_page=1` | same `{id}` as the frozen portfolio |
| GET | `/portfolios/{id}/sections?page=1&per_page=5` | |
| GET | `/portfolios/{id}/collections?page=1` | |
| GET | `/portfolios/{id}/collections/{cid}` | opening a collection |
| GET | `/portfolios/{id}/sections/{sid}` | |
| GET | `/portfolios/{id}/collections/{cid}/evidence?not_in_a_goal=true&page=1` | |
| GET | `/portfolios/{id}/collections/{cid}/collection-goals?page=1&per_page=10` | |
| GET | `/portfolios/{id}/collections/{cid}/comments?page=1` | |

So a snapshot is read with the normal portfolio endpoints, using the frozen-portfolio id as portfolio id.
The MCP tool `get_submitted_portfolio` wraps step 2; the other read tools take that id as `portfolio_id`.

## Still open

- **Where the frozen-portfolio id comes from.** It is not in the SpeedGrader launch URL. It is probably in the
  Canvas submission (`submission.url` of an LTI submission) or in the launch page's `data-react-props`.
  `list_submissions` returns `url` and tries to extract `frozen_portfolio_id`; check what Canvas actually returns.
- **Which token is accepted.** The token from the SpeedGrader launch can read the snapshot. Whether a token from a
  normal Portflow launch (global navigation) also has access to students' frozen portfolios is untested.
- Evidence detail and file preview inside a frozen portfolio (`/portfolios/{id}/evidence/{eid}…`) are assumed to
  follow the same pattern but were not observed in this capture.
