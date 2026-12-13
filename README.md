# MANGO - CLI debugger & code explainer

A CODERED'26 / Unisys PS-2 prototype for understanding and safely reviewing a small COBOL subset. Mango combines CLI debugging and code explanations with source exploration and reviewed fixes. The CLI uses local retrieval unless a model route is configured; it does not compile or verify suggested fixes for uploaded projects.

## Run locally

Requirements:

- Node.js 20 or newer.
- PostgreSQL with the `pgvector` extension for persistent projects and audit records (optional for the in-memory sample demo).
- GnuCOBOL (`cobc`) to compile and execute candidate fixes and regression tests.
- Docker is preferred for a stronger execution sandbox. Docker is unavailable in the environment where this prototype was built; the app therefore uses a per-run temporary directory and a time-limited subprocess when GnuCOBOL is installed. This prototype does not orchestrate Docker when it is present. The subprocess fallback is not an OS-level security boundary.

```powershell
npm install
Copy-Item .env.example .env
# Set the variables you want in .env.
$env:PORT = "4173"
npm start
```

Open `http://localhost:4173`.

## Use the Mango CLI

From this project folder, link the command once:

```powershell
npm link
```

Then run it from any folder:

```powershell
mango
mango explain .\loan-main.cbl
mango debug .\my-cobol-project\
```

The CLI starts the local Mango server automatically. It accepts COBOL files and folders containing `.cbl`, `.cob`, `.cpy`, or `.copy` files. For a server already running elsewhere, set `MANGO_URL` to its base URL. Run `mango help` for usage.

The server and seed command load `.env` from the workspace root. Keep real credentials out of source control; `.env` is ignored by Git.

Run the app checks with:

```powershell
npm test
```

The tests exercise the browser assets and API flows. When GnuCOBOL is installed, verification is exercised through the real compiler; when it is absent, fix, regression, and story actions return a clear setup error instead of presenting unmeasured candidates.

### PostgreSQL persistence

Set `DATABASE_URL` to a PostgreSQL connection string with permission to enable `vector`. Then run:

```powershell
npm run seed
npm start
```

The seed command creates the `vector` extension and schema, then inserts the bundled sample COBOL files, local feature vectors, business rules, test cases, and loan records. Audit decisions are stored in PostgreSQL when the database is reachable. Without it, the demo keeps the audit trail in server memory and clearly reports that it will not survive a restart.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port (default `4173`). |
| `DATABASE_URL` | PostgreSQL connection string; no other database is used. |
| `COBC_PATH` | Optional full path to `cobc`/`cobc.exe` when it is not on `PATH`. |
| `AI_BASE_URL` | Base URL for an optional OpenAI-compatible model gateway. |
| `AI_API_KEY` | Remote gateway credential. Without a configured remote route, the app tries a configured local model, then uses local retrieval and bundled sample candidates. |
| `FAST_MODEL_NAME` | Configured chat/Q&A model name. |
| `STRONG_MODEL_NAME` | Configured fix-writing model name. Candidate patches are restricted to reviewed sample arithmetic forms, then compiled and tested. |
| `REVIEW_MODEL_NAME` | Optional independent candidate-review model. Its opinion never determines scores or rule impacts. |
| `LOCAL_MODEL_BASE_URL` | Base URL for an optional local OpenAI-compatible model server. |
| `LOCAL_MODEL_NAME` | Model name for local-only mode. |
| `TAVUS_API_KEY` | Server-side Tavus API credential used to create video conversations. |
| `TAVUS_REPLICA_ID` | Tavus replica used for the video call. |
| `TAVUS_PERSONA_ID` | Tavus persona that supplies the call behavior and conversational model. |

### Tavus project video calls

Create a Tavus replica and persona in Tavus, then set the three `TAVUS_*` variables above in `.env`. The **Start video call** button creates a Tavus conversation on the server and embeds its returned call URL. Mango sends the currently loaded source files (up to 24 KB) and an optional opening question as that conversation's context. The Tavus API key stays on the server. Select and configure the conversational model, such as Gemini, in the Tavus persona/provider settings; Mango's `AI_BASE_URL`/`AI_API_KEY` route is used by text Q&A and is not automatically injected into Tavus. Use the usual HTTPS deployment for browser camera and microphone access.

Model calls use the conventional OpenAI-compatible `chat/completions` request shape at the configured base URL; no provider URL or model name is hardcoded. A remote route uses the configured local model as fallback when available. If no model is configured, Q&A returns a local evidence summary with citations and states that it is not a generated answer; if a configured call fails, it reports the failure and falls back to local evidence. Successful model responses are cached in a bounded in-memory cache. The bundled sample fixes are deterministic templates, not claimed model outputs. Local-AI mode never calls the remote gateway.

## What's real and what is sample/mock

- The bundled COBOL source, copybook, rules, loan records, and expected-output test cases are **sample/mock data**.
- The symbol explorer parses a limited subset: paragraph-like labels, `PERFORM`, `COPY`, and elementary `PIC` data items. It does not claim full COBOL parsing.
- The code viewer uses Monaco when its installed package loads; an uneditable text view is used if Monaco cannot load.
- ZIP upload accepts COBOL subset files (`.cbl`, `.cob`, `.cpy`, `.copy`), applies path and size checks, and resets sample rules/tests rather than presenting them as user data. Uploaded projects remain available for code exploration and cited Q&A. Ranked fixes and loan story are explicitly limited to the bundled sample; use **Load sample project** to return to its tested workflow. Uploaded projects are held in server memory without PostgreSQL; with PostgreSQL configured, project source and rules are stored there and the most recently saved project is restored at startup.
- Local retrieval uses deterministic 64-dimensional feature hashing and local evidence excerpts. It is not a trained embedding model. PostgreSQL stores code and rule vectors in `vector(64)`; the current retrieval path reranks local excerpts in the app.
- The seeded interest-rate bug has three deterministic sample candidate patches. When a compatible fix-writing route is configured, its response must conform to three distinct safe patch forms. An independent configured reviewer can comment, but only actual compiler/test output informs score and impact.
- Candidate scores, rule statuses, compile messages, test outcomes, and story values are derived from a GnuCOBOL subprocess run. Fix, regression, and story actions are unavailable until the compiler and required sample tests are present. A real compilation failure remains visible as a failure; the app does not substitute invented output.
- Rules can be marked mandatory. A measured mandatory violation blocks acceptance. Accept also requires a successful compile and every available test to pass; rejection is audited without changing the source.
- Score weights and rule edits are session settings; when candidate runs are submitted, the active rule definitions are synchronized to PostgreSQL if configured.
- The final regression button compiles and runs the active project only when it has regression tests. Uploaded projects do not inherit sample tests.
- Story mode is available for bundled sample loan records only. It runs the original seeded buggy program and each candidate against the same selected record, with input shown separately from runtime-derived output.
- Plans/pricing are illustrative, unvalidated, static display text only. There are no payments, billing, user roles, or real authentication.

## Assumptions and limitations

- This demo targets the included COBOL sample and a narrow, free-format subset. It is not a general-purpose COBOL analyzer, compiler, or repair system.
- The sample candidates only apply to the included interest calculation line. Uploaded code can be explored and queried, but the sample candidate runner does not rewrite arbitrary uploaded code. Uploaded projects have no implied sample rules, tests, or loan records. The UI disables unsupported actions and explains how to load the sample workflow instead of showing empty candidate cards.
- Docker was not available during implementation. The fallback runs GnuCOBOL in a temporary working directory with process timeouts; it does not provide OS-level isolation. Do not use this prototype to execute untrusted production code.
- The compiler path in this workspace's `.env` is machine-specific. On another machine, install GnuCOBOL and set `COBC_PATH` in `.env` or add `cobc` to `PATH`.
- If `cobc` is absent, candidate, regression, and story actions are disabled and their API routes return a setup error; install GnuCOBOL to enable actual execution.
- PostgreSQL/pgvector persistence is optional in the demo. Without `DATABASE_URL`, audit events and uploaded project state are volatile. Project and business-rule vectors are stored in PostgreSQL, but retrieval currently uses the local in-process reranker rather than a PostgreSQL vector query.
- Model gateway compatibility depends on the configured endpoint implementing the documented OpenAI-compatible request/response shape. No API calls are made unless a model route is configured.
- When no local model is configured, the fallback is evidence retrieval rather than generated language output. It does not pretend to be a local language model.
- The UI is a single-process demo with no real authentication, concurrent workspace isolation, or production hardening.

## Scope

No code migration, non-COBOL languages, payments, production auth, full COBOL dialect coverage, or unlisted product features are included.
