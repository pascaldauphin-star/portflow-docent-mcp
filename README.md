# portflow-docent-mcp

Onofficiële, **alleen-lezen** MCP-server voor docenten die met Drieam Portflow en Canvas werken.
Je bekijkt wat studenten hebben ingeleverd (Canvas-opdracht → Portflow-snapshot of -portfolio),
haalt bestanden lokaal binnen en laat Claude een **conceptoordeel** opstellen langs de rubric.
Dat oordeel wordt alleen als Markdown-bestand op je eigen computer opgeslagen.

> Niet verbonden aan Drieam, Instructure of Fontys. Gebruikt Portflows **interne** API, die zonder aankondiging
> kan veranderen. Gebaseerd op [portflow-mcp](https://github.com/christianchill/portflow-mcp) van christianchill (MIT).

## Wat hij wel en niet doet

| Wel | Niet |
|---|---|
| Canvas: je cursussen, opdrachten, rubric, inleveringen (met Portflow-links) | Cijfers of feedback in Canvas zetten |
| Portflow: collecties, evidence, doelen en feedback van portfolio's waar je toegang toe hebt | Iets in Portflow aanmaken, wijzigen of verwijderen |
| Bestanden van evidence downloaden naar je beoordelingsmap | Lokale bestanden uploaden |
| Conceptoordelen opslaan; een oudere versie blijft altijd bewaard | Buiten de beoordelingsmap schrijven |

De server stuurt alleen **GET**-requests naar Portflow en Canvas. Dat controleert de test ook.
De enige uitzondering is het optionele automatisch inloggen (zie hieronder), dat het LTI-loginformulier nabootst.

## Installatie (macOS)

```bash
cd ~/pad/naar/portflow-docent-mcp
npm install
npm link            # maakt de commando's portflow-docent-mcp en portflow-docent-token beschikbaar
npm test            # optioneel: test alle tools tegen een lokale nep-Portflow en nep-Canvas
```

Vereist Node.js 18 of nieuwer.

### Configuratie

Alles via omgevingsvariabelen in de MCP-config. De standaardwaarden gaan uit van Fontys ICT.

| Variabele | Standaard | Betekenis |
|---|---|---|
| `CANVAS_BASE_URL` | `https://fontysict.instructure.com` | Jouw Canvas-omgeving |
| `PORTFLOW_BASE_URL` | `https://portfolio.drieam.app` | Portflow-host (controleer in DevTools) |
| `PORTFLOW_REVIEW_DIR` | `~/Portflow-beoordelingen` | De enige map waarin de server schrijft |
| `PORTFLOW_PSEUDONYMIZE` | uit | `true`: studenten heten `student-<canvas-id>` in plaats van hun naam |
| `PORTFLOW_MAX_OUTPUT_CHARS` | `120000` | Maximale lengte van een tool-antwoord; zet lager (bv. `12000`) voor lokale modellen met een klein contextvenster |
| `PORTFLOW_AUTO_LOGIN` | uit | `true`: Portflow-token automatisch vernieuwen via je Canvas-token (zie risico's) |
| `PORTFLOW_LTI_TOOL_PATH` | `/accounts/1/external_tools/23360?launch_type=global_navigation` | Alleen voor automatisch inloggen: het pad in de adresbalk als je in Canvas op *Portfolio* klikt |

### Tokens instellen (in Terminal, nooit in de chat)

1. **Canvas-token** (nodig voor inleveringen en rubrics): Canvas → Account → Instellingen →
   *Nieuw toegangstoken*. Kies een korte vervaldatum. Kopieer het token en voer dit uit:
   ```bash
   portflow-docent-token canvas
   ```
2. **Portflow-token** (8 uur geldig): open in Chrome Canvas → Portfolio, open DevTools → Network,
   filter op `api/v1`, rechtsklik een request → *Copy as cURL*. Voer dan dit uit:
   ```bash
   portflow-docent-token
   ```
3. Controleren: `portflow-docent-token status`

Tokens staan in `~/.portflow-docent-token` en `~/.portflow-docent-canvas-token` (rechten 600) en het klembord
wordt gewist. Opruimen doe je met `portflow-docent-token clear all`.

### Koppelen aan Claude

Claude Code:
```bash
claude mcp add portflow-docent --scope user -- node /VOLLEDIG/PAD/portflow-docent-mcp/server.js
```

Claude Desktop (`~/Library/Application Support/Claude/claude_desktop_config.json`):
```json
{
  "mcpServers": {
    "portflow-docent": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/VOLLEDIG/PAD/portflow-docent-mcp/server.js"],
      "env": {
        "CANVAS_BASE_URL": "https://fontysict.instructure.com",
        "PORTFLOW_REVIEW_DIR": "/Users/pascal/Portflow-beoordelingen",
        "PORTFLOW_PSEUDONYMIZE": "true"
      }
    }
  }
}
```
Gebruik het volledige pad naar `node` (`which node`).

### Koppelen aan AnythingLLM (Desktop, v1.8.0 of nieuwer)

Voeg dezelfde `mcpServers`-entry toe aan
`~/Library/Application Support/anythingllm-desktop/storage/plugins/anythingllm_mcp_servers.json`,
zet de server aan onder *Agent Skills → MCP Servers*, en roep hem in een workspace aan met `@agent`.
Voeg voor een lokaal model `"PORTFLOW_MAX_OUTPUT_CHARS": "12000"` toe aan `env`.

## Werkwijze

Bijvoorbeeld: *"Beoordeel de inleveringen voor opdracht 'Portfolio eind' in cursus Cyber Security S3. Maak per student
een conceptoordeel langs de rubric en noem bij elk criterium op welke evidence je je baseert."*

Claude doorloopt dan:

1. `list_my_courses` → `list_assignments` → `get_assignment_rubric`
2. `list_submissions` → per student een `student_label` en `portflow_links`
3. `get_submitted_portfolio` (met `frozen_portfolio_id`) of `resolve_portflow_link` → de ingeleverde snapshot
4. `get_collection` / `get_evidence` → de inhoud
5. `download_evidence_file` → bijlagen in `<map>/<opdracht>/<student>/bestanden/`
6. `save_assessment_draft` → `<map>/<opdracht>/<student>/oordeel.md`

Het oordeel is een **concept**. Jij leest het na, past het aan en zet het cijfer zelf in Canvas.

### Ingeleverde snapshots ("frozen portfolios")

Een ingeleverd portfolio is in Portflow een **frozen portfolio**. In SpeedGrader haalt Portflow
`/api/v1/frozen-portfolios/<id>` op en leest daarna met de gewone portfolio-endpoints, met datzelfde id.
Zie `API-NOTES.md`.

- `get_submitted_portfolio` haalt het overzicht op en geeft een `portfolio_id` terug voor de andere tools.
- Het id komt idealiter uit `list_submissions` → `frozen_portfolio_id`. Is dat leeg, open dan de inlevering in
  SpeedGrader met DevTools (Network, filter `drieam`) en zoek de request `frozen-portfolios/<id>`.
- **Token:** kopieer het Portflow-token bij voorkeur uit een request in SpeedGrader (bijvoorbeeld
  `frozen-portfolios/<id>`), niet uit de gewone Portfolio-pagina. Het is nog niet getest of een gewoon token ook
  bij de snapshots van studenten kan.

## Risico's en afspraken

- **AVG:** met deze server gaan portfolio's van studenten (persoonsgegevens) naar een AI-dienst. Stem dat af met je
  instelling (privacy officer of FG) voordat je hem met echte studentdata gebruikt. Zet in elk geval
  `PORTFLOW_PSEUDONYMIZE=true`, maar besef dat de inhoud van portfolio's zelf ook namen kan bevatten.
- **Portflow-AUP:** Drieam verbiedt het gebruik van Portflow om AI te "trainen of te voeden", en ook onredelijk
  veel of herhaalde API-aanroepen. Vraag Drieam of dit gebruik is toegestaan.
- **Canvas-token:** met een docenttoken kan alles wat jij in Canvas kunt. Geef het een korte vervaldatum.
  Laat `PORTFLOW_AUTO_LOGIN` uit tenzij je het echt nodig hebt: dan wordt het token omgezet in een volledige
  Canvas-websessie.
- **Interne API:** kan na een Portflow-update ongemerkt breken.

## Licentie

MIT. Zie `LICENSE` (met naamsvermelding van het oorspronkelijke project).
