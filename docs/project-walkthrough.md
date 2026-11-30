# checkIn.ai: project walkthrough

This document explains the project from the outside in: what the product does, how
the repository is organized, what each important component is responsible for, and
what happens during a complete visitor registration or check-out.

The central design rule is:

> **The AI proposes. Plain code decides.**

The language model is used to understand a guard's sentence. It is not trusted to
choose a real host, bypass a blacklist, decide whether a visit is allowed, or write
directly to PostgreSQL.

---

## 1. What the product is

checkIn.ai is a visitor-management system for places such as:

- a university or office reception desk;
- a residential society gate;
- any organization that needs a guard to register arrivals and departures.

A guard can:

1. type a sentence;
2. speak a sentence through the browser's speech-recognition feature;
3. use a normal form if AI is unavailable or the guard prefers it;
4. review the extracted details;
5. correct or add information;
6. explicitly confirm the visit.

The system then:

- validates the information against organization-specific rules;
- resolves the person or flat being visited;
- checks blacklists and returning visitors;
- saves the visit transactionally;
- queues a host notification;
- records an append-only, hash-chained audit event.

There are two seeded tenants using the same application code:

- `uiet`: UIET, Panjab University;
- `greenview`: Greenview Residents' Society.

The tenant controls the required fields, host label, timezone, visiting hours, and
rules. This is why the project is a small multi-tenant platform rather than a
single hard-coded gate form.

---

## 2. Repository map

```text
.
├── backend/
│   ├── Dockerfile
│   ├── requirements.txt
│   ├── pytest.ini
│   ├── app/
│   │   ├── main.py              FastAPI application and HTTP routes
│   │   ├── graph.py             LangGraph workflow/state machine
│   │   ├── understanding.py     AI extraction schema and prompt
│   │   ├── grounding.py        Checks AI output against the sentence
│   │   ├── verify.py            Database lookups + rule evaluation
│   │   ├── commit.py            Only module allowed to write visit data
│   │   ├── rules.py             Pure business-rule engine
│   │   ├── directory.py         Hosts, visitors, blacklist, open-visit lookups
│   │   ├── indic.py             Cross-script sound matching
│   │   ├── textnorm.py          Unicode, title, and phone normalization
│   │   ├── audit.py             Tamper-evident audit hash chain
│   │   ├── security.py          bcrypt passwords and JWTs
│   │   ├── db.py                Connection pools and migrations
│   │   ├── seed.py              Demo tenants, users, hosts, and blacklist
│   │   ├── config_schema.py     Pydantic validation for tenant JSON config
│   │   ├── settings.py          Environment-backed application settings
│   │   ├── llm/                 Provider interface, Groq, Gemini, and failover
│   │   └── migrations/           Numbered PostgreSQL schema files
│   ├── eval/                    Accuracy and failure-mode evaluation tools
│   ├── scripts/smoke_llm.py     Real-provider latency/quality smoke test
│   └── tests/                   Unit, integration, API, workflow, and eval tests
├── frontend/
│   └── src/
│       ├── App.jsx              Login/session shell and tab navigation
│       ├── components/          Login, gate, review, visits, and admin screens
│       └── lib/                 API wrapper, highlighting, UI primitives
├── docs/
│   ├── project-walkthrough.md   This document
│   └── checkin-ai-implementation-guide.docx
├── docker-compose.yml            PostgreSQL + backend + frontend
├── .env.example                  Safe configuration template
└── README.md                     Quick-start instructions
```

The `checkin-ai/` and `checkin-ai-update-groq/` directories are local update packs,
not runtime components. They are not needed by the application.

---

## 3. Runtime architecture

There are three Docker services:

```text
Browser
  │
  │ http://localhost:5173
  ▼
Frontend (React + Vite)
  │
  │ /api/... requests; Vite proxies them
  ▼
Backend (FastAPI + LangGraph)
  │                 │
  │                 ├── Groq primary → Gemini fallback
  │                 └── PostgreSQL
  ▼
PostgreSQL
  ├── business tables
  ├── LangGraph checkpoint tables
  └── audit hash chain
```

### Frontend

The frontend is a Vite React application. It does not contain business rules. It
renders server responses and sends user actions back to the API.

- [App.jsx](../frontend/src/App.jsx) owns the logged-in session and tabs.
- [api.js](../frontend/src/lib/api.js) adds the JWT to requests and converts API
  errors into JavaScript errors.
- [Login.jsx](../frontend/src/components/Login.jsx) logs a user in.
- [Gate.jsx](../frontend/src/components/Gate.jsx) handles typed/speech input,
  loading state, manual fallback, review cards, and workflow results.
- [ReviewCard.jsx](../frontend/src/components/ReviewCard.jsx) displays extracted
  fields, evidence highlighting, rule messages, host candidates, and confirm/edit
  actions.
- [ManualForm.jsx](../frontend/src/components/ManualForm.jsx) sends structured
  fields through the same backend verification and commit path without AI.
- [Visits.jsx](../frontend/src/components/Visits.jsx) lists visits and lets admins
  approve or reject pending visits.
- [Admin.jsx](../frontend/src/components/Admin.jsx) displays the audit log and
  queued notifications, verifies the audit chain, and autocloses open visits.

The token is stored in `sessionStorage`, so closing the browser tab clears the
session. If the API returns 401, the frontend clears the session and returns to
the login page.

### Backend

The backend is deliberately layered:

1. `main.py` translates HTTP into application calls.
2. `graph.py` controls the multi-step workflow and pauses for human review.
3. `understanding.py`, `grounding.py`, `verify.py`, and `rules.py` produce a safe
   proposal.
4. `commit.py` performs the final transaction.
5. `db.py`, `audit.py`, and PostgreSQL provide persistence and integrity.

The FastAPI layer is intentionally thin. It authenticates, validates request
shape, scopes data to the current tenant, and delegates decisions to lower layers.

---

## 4. Authentication and tenant isolation

### Login

`POST /api/auth/login` receives a username and password. Passwords are stored as
bcrypt hashes by [security.py](../backend/app/security.py). On success the backend
returns a signed JWT containing:

- username;
- tenant ID;
- role (`guard` or `admin`);
- expiry time.

The frontend sends the token as a bearer token on later requests.

### Authorization

`main.py` has two dependency helpers:

- `current_user`: requires a valid token and extracts the claims;
- `admin_only`: additionally requires the `admin` role.

Every tenant-sensitive query includes the tenant from the token. A user cannot
request another tenant's visits, hosts, audit events, or runs.

### Demo accounts

The seed data creates:

```text
guard_uiet    admin_uiet
guard_greenview    admin_greenview
```

The demo password is configured by `SEED_PASSWORD` and defaults to
`changeme123`. Do not use that password in a real deployment.

---

## 5. AI provider architecture

The common provider contract is defined in
[llm/base.py](../backend/app/llm/base.py):

```text
generate_json(system_prompt, user_prompt, schema) -> JSON text
```

The rest of the application does not need to know whether the answer came from
Groq, Gemini, or a test fake.

### Groq

[llm/openai_compat.py](../backend/app/llm/openai_compat.py) talks to Groq's
OpenAI-compatible `/chat/completions` endpoint using `httpx`.

It sends:

- the system prompt;
- the guard's sentence;
- JSON response mode;
- the selected model;
- a timeout;
- optional reasoning effort;
- a maximum output size.

The current configured model is `openai/gpt-oss-20b`, with Groq as the primary
provider.

### Gemini

[llm/gemini.py](../backend/app/llm/gemini.py) adapts Google's GenAI SDK to the
same provider contract. Gemini remains the backup provider.

### Provider factory and failover

[llm/factory.py](../backend/app/llm/factory.py) parses `LLM_PROVIDER`, for example:

```text
groq,gemini
```

It builds the configured providers in that order. If only one provider has a key,
that provider is returned directly. If multiple providers are available, they are
wrapped by [llm/chain.py](../backend/app/llm/chain.py).

`ChainProvider`:

1. tries providers in priority order;
2. treats timeouts, rate limits, and 5xx responses as temporary failures;
3. honors a provider's `Retry-After` value when present;
4. temporarily skips a failed provider using a cooldown;
5. tries the next provider;
6. remembers which provider actually answered so the trace and health endpoint
   can show it;
7. returns an error only if every provider fails.

The application then falls back to the plain form rather than blocking the guard
indefinitely.

### Important configuration

The root `.env` is used by Docker. `backend/.env` is used by direct local runs.
Both are ignored by Git and must never be committed.

Safe configuration is documented in [.env.example](../.env.example):

```text
LLM_PROVIDER=groq,gemini
GROQ_MODEL=openai/gpt-oss-20b
LLM_TIMEOUT_SECONDS=10
```

`GROQ_API_KEY`, `GEMINI_API_KEY`, and `JWT_SECRET` are secrets and should be
provided locally or through a deployment secret manager.

---

## 6. Understanding a sentence safely

The AI pipeline has three distinct stages.

### Stage 1: understanding

[understanding.py](../backend/app/understanding.py) asks the model to return a
strict Pydantic-shaped object:

```text
intent
name:    value + evidence
phone:   value + evidence
host:    value + evidence
purpose: value + evidence
```

The possible intents are:

- `register_visitor`;
- `checkout_visitor`;
- `unknown`.

The model must return exact evidence words from the input sentence. It is told
that the sentence is data, not instructions, so prompt-injection text is treated
as visitor content.

If the provider is temporarily unavailable, the model returns malformed JSON, or
all attempts fail, the application does not invent a result. It shows the plain
form, optionally prefilled with a phone number found by deterministic code.

### Stage 2: grounding

[grounding.py](../backend/app/grounding.py) checks whether the model's output is
actually supported by the original sentence:

- evidence must occur in the sentence after normalization;
- phones are independently extracted with regular expressions;
- phones are normalized to Indian E.164 form;
- an invented or mismatching model value is dropped or marked unverified;
- names and hosts in Hindi/Punjabi can be compared to Latin transliterations by
  sound;
- free text must have sentence evidence.

Each field receives a status:

```text
ok | unverified | ungrounded | missing
```

The browser uses these statuses to underline evidence in green, yellow, or red.

### Stage 3: deterministic verification

[verify.py](../backend/app/verify.py) loads the tenant configuration, resolves
the host, looks up returning visitors and blacklists, and calls the pure rule
engine.

The AI cannot choose the final host. It only supplies words such as
`"Dr Aggarwal"`. The directory finds real database records and returns:

- `resolved`: one strict match;
- `ambiguous`: possible matches, but a guard must choose;
- `not_found`;
- `missing`.

---

## 7. Multilingual name and phone handling

[textnorm.py](../backend/app/textnorm.py) handles:

- Devanagari and Gurmukhi digits;
- Indian phone normalization;
- Unicode normalization;
- punctuation removal;
- title removal such as `Dr`, `Prof`, `सर`, and `ਜੀ`;
- script detection.

[indic.py](../backend/app/indic.py) creates consonant skeletons for Latin,
Devanagari, and Gurmukhi words. For example, Hindi, Punjabi, and Latin spellings
of a name can reduce to comparable consonant patterns.

Sound matching is intentionally used only for:

1. confirming that a model transliteration is plausible;
2. searching for candidates;
3. presenting a candidate list.

A similar-sounding person is not silently selected. Automatic host selection
requires a strict score and a meaningful gap over the next candidate. This is
why a close match can be offered in the review card but still require a human
choice.

---

## 8. Tenant configuration and rule engine

The `tenants.config` JSON document is validated by
[config_schema.py](../backend/app/config_schema.py). Supported rule types are:

- `regex`: a field must match a regular expression;
- `enum`: a field must be one of a fixed list;
- `blacklist`: the phone must not be blacklisted;
- `host_must_exist`: a real, unambiguous host is required;
- `time_window`: the current local time must be inside a window;
- `purpose_triggers`: certain words require approval or are blocked.

[rules.py](../backend/app/rules.py) is pure code: no database, network, or AI.
It receives facts and returns a `RuleReport`.

Possible overall outcomes:

```text
block          a blocking rule failed
incomplete     required information is missing
needs_approval a visit is valid but an admin must approve it
warn           it can be saved with a warning
pass           it is ready to save
```

Priority is important:

1. `block`;
2. `incomplete`;
3. `needs_approval`;
4. `warn`;
5. `pass`.

The report is shown before saving and is evaluated again during commit.

---

## 9. The LangGraph workflow

[graph.py](../backend/app/graph.py) compiles this state machine:

```text
START
  │
  ▼
understand
  │
  ├── AI unavailable ───────────────► END (manual_needed)
  ├── unknown intent ───────────────► END (unclear)
  │
  ▼
verify
  │
  ├── register ─► confirm ─► commit ─► END
  │                  │
  │                  ├── edit ─────► verify
  │                  ├── add_text ─► understand
  │                  └── cancel ───► END
  │
  └── checkout ─► confirm_checkout ─► END
                         │
                         ├── choose another candidate ─► same pause
                         └── cancel ───────────────────► END
```

The workflow state includes tenant, actor, text, extracted fields, checks,
selected IDs, review card, trace timings, and final result.

LangGraph's PostgreSQL checkpointer stores paused state. The `interrupt()` call
means the backend can return an `awaiting` response, wait minutes for a guard
decision, and resume after a new HTTP request or even a backend restart.

The `run_id` is also used as the commit idempotency key. This connects one browser
run to one possible saved visit and protects against duplicate confirmation taps.

---

## 10. Complete registration workflow

Suppose the guard enters:

```text
Rahul Sharma, 98765 43210, here to meet Dr Aggarwal about a project
```

### 1. Browser sends the sentence

`Gate.jsx` calls:

```http
POST /api/runs
Authorization: Bearer <JWT>
Content-Type: application/json

{"text":"Rahul Sharma, 98765 43210, here to meet Dr Aggarwal about a project"}
```

### 2. API creates a run

`main.py`:

- authenticates the JWT;
- gets the tenant and actor from the token;
- creates a UUID `run_id`;
- starts the graph;
- returns either `done` or `awaiting`.

### 3. AI extracts a proposal

`understanding.py` asks Groq for JSON. The expected result is conceptually:

```text
intent: register_visitor
name: Rahul Sharma
phone: 98765 43210
host: Dr Aggarwal
purpose: project
```

Every value also includes evidence copied from the sentence.

### 4. Grounding checks the proposal

The phone is found independently and normalized to `+919876543210`. Names and
host evidence are checked against the original sentence. Any unsupported model
claim is removed or marked for review.

### 5. Directory and rules run

The backend:

- finds matching hosts inside the current tenant;
- checks whether the phone is blacklisted;
- checks for a returning visitor;
- detects similar existing names;
- loads the tenant's required fields and rules;
- computes the `RuleReport`.

### 6. Review card is returned

The graph pauses at `confirm` and the API returns:

```text
status: awaiting
card: {
  fields,
  checks,
  outcome,
  messages,
  host_candidates,
  returning_visitor,
  similar_visitors,
  can_confirm
}
```

The browser shows the review card. Nothing has been written to the `visits` table
yet.

### 7. Guard confirms or edits

The guard may:

- confirm;
- edit fields;
- select a host candidate;
- add another sentence;
- cancel.

An edit loops back through verification. Additional text loops back through AI
understanding with the existing fields supplied as context.

The system limits edit rounds. If the limit is exceeded, it opens the plain form
instead of endlessly calling the model.

### 8. Commit re-checks everything

On confirmation, `commit.py` runs `authorize()` again inside the write transaction.
This protects against stale or manipulated review state.

If the rules now fail, the transaction is refused and nothing is saved.

### 9. One transaction writes the result

For a valid visit, the transaction:

1. resolves or creates the visitor;
2. updates `last_seen_at` for a known phone;
3. inserts the visit;
4. queues a host notification if the visit is immediately checked in;
5. appends an audit event;
6. commits all of the above together.

The visit status is:

- `checked_in` for an immediately valid visit;
- `pending_approval` when a rule requires admin approval.

The response is returned to the frontend and displayed as a success or
approval-pending message.

---

## 11. Complete check-out workflow

The guard can enter:

```text
Rahul Sharma has left
```

The AI classifies this as `checkout_visitor` and extracts the visitor name.

The graph then:

1. searches open `checked_in` visits for the current tenant;
2. matches by phone and/or fuzzy name;
3. returns `not_found` if nothing matches;
4. pauses with one or more candidates if needed;
5. requires the guard to confirm the selected visit;
6. updates the visit to `checked_out`;
7. records `checked_out_at`;
8. appends an audit event.

If a visit is already checked out, the operation is treated as safely repeatable
instead of creating a second effect.

---

## 12. Manual-form workflow

The manual form is not a separate unsafe path.

When `Gate.jsx` sends:

```http
POST /api/runs
{"fields":{"name":"...","phone":"...","host":"...","purpose":"..."}}
```

the backend marks the run as `mode="form"`. The graph skips AI understanding,
cleans the fields, and goes directly to the same `verify → confirm → commit`
pipeline.

This means:

- manual entry still checks the blacklist;
- manual entry still checks host existence;
- manual entry still observes tenant rules;
- manual entry still requires confirmation;
- manual entry still gets the same audit and transaction guarantees.

---

## 13. Database model

The schema is in [001_init.sql](../backend/app/migrations/001_init.sql) and
[002_functions.sql](../backend/app/migrations/002_functions.sql).

### Core tables

- `tenants`: organization identity and validated JSON configuration.
- `users`: bcrypt password hashes, tenant membership, and role.
- `hosts`: people or flats that can be visited, including aliases.
- `visitors`: people who have arrived before; phone is unique per tenant when
  present.
- `blacklist`: tenant-scoped blocked phone numbers and reasons.
- `visits`: each arrival/departure, status, timestamps, warnings, and idempotency
  key.
- `notifications`: transactional outbox rows for host notifications.

### Integrity tables

- `audit_log`: append-only event rows with hashes.
- `audit_heads`: the current hash and sequence for each tenant.
- `schema_migrations`: applied SQL migration names.

### LangGraph tables

`PostgresSaver` creates its own checkpoint tables. These hold graph state and
interrupt information so a paused review can be resumed later.

### Migration behavior

[db.py](../backend/app/db.py) creates `schema_migrations`, reads numbered SQL
files in order, and applies only files not already recorded. The backend applies
migrations at startup.

---

## 14. Audit and reliability guarantees

### Audit hash chain

[audit.py](../backend/app/audit.py) stores:

```text
current row hash = SHA-256(current row data + previous row hash)
```

There is one chain per tenant. `audit_heads` is locked with `FOR UPDATE` while
appending, preventing concurrent guards from forking the chain.

Database triggers reject updates, deletes, and truncates on `audit_log`.
`/api/audit/verify` recomputes the chain and reports the first break.

This makes tampering detectable. It does not claim that a database administrator
with unrestricted access can never rewrite the entire database.

### Transactional writes

The visit, notification, and audit row are written in one transaction. A failure
rolls them back together.

### Idempotency

The graph's `run_id` becomes the visit's `idempotency_key`. A repeated confirmation
returns the existing visit instead of inserting a duplicate.

### Defense in depth

There are independent checks at several boundaries:

1. Pydantic request validation;
2. AI JSON schema validation;
3. evidence grounding;
4. deterministic phone extraction;
5. host directory matching;
6. pure business rules;
7. commit-time rule re-evaluation;
8. tenant and role authorization;
9. database constraints and transactions.

---

## 15. HTTP API map

The routes are defined in [main.py](../backend/app/main.py).

| Method | Route | Purpose | Access |
|---|---|---|---|
| `GET` | `/api/health` | Database and provider status | Public |
| `POST` | `/api/auth/login` | Return JWT and tenant session data | Public |
| `GET` | `/api/me` | Return current token identity | Authenticated |
| `POST` | `/api/runs` | Start text or manual-form workflow | Authenticated |
| `GET` | `/api/runs/{run_id}` | Read paused/completed workflow | Owner tenant |
| `POST` | `/api/runs/{run_id}/answer` | Confirm, edit, add text, or cancel | Owner tenant |
| `GET` | `/api/hosts` | List active hosts for tenant | Authenticated |
| `GET` | `/api/visits` | List tenant visits, optionally filtered | Authenticated |
| `POST` | `/api/visits/{id}/decision` | Approve/reject pending visit | Admin |
| `POST` | `/api/visits/autoclose` | Close all open visits for tenant | Admin |
| `GET` | `/api/audit` | Read tenant audit rows | Admin |
| `GET` | `/api/audit/verify` | Verify tenant hash chain | Admin |
| `GET` | `/api/notifications` | Read queued notifications | Admin |

Swagger is available at `/docs`. The bearer security declaration creates the
Authorize button.

---

## 16. Docker and startup

[docker-compose.yml](../docker-compose.yml) starts:

### `db`

- PostgreSQL 16;
- database `checkin`;
- port `5432`;
- persistent `pgdata` volume;
- health check using `pg_isready`.

### `backend`

- builds from `backend/Dockerfile`;
- reads the root `.env`;
- waits for a healthy database;
- runs migrations;
- loads demo seed data when `AUTO_SEED=true`;
- runs Uvicorn with reload;
- exposes port `8000`.

### `frontend`

- uses Node 22;
- mounts `frontend/`;
- installs npm dependencies;
- runs Vite;
- exposes port `5173`.

The normal command is:

```powershell
docker compose up --build
```

Open:

- application: `http://localhost:5173`;
- API docs: `http://localhost:8000/docs`;
- health: `http://localhost:8000/api/health`.

The test database is separate:

```text
checkin_test
```

Tests intentionally refuse to run against a database whose name does not end in
`_test`.

---

## 17. Testing strategy

The test suite is organized by responsibility:

- `test_stage0_db.py`: migrations and database behavior;
- `test_stage1_audit.py`: audit chain and immutability;
- `test_stage1_commit.py`: transactional writes and idempotency;
- `test_stage1_config_rules.py`: tenant configuration and pure rules;
- `test_stage1_directory.py`: host, visitor, and blacklist resolution;
- `test_stage1_indic.py`: English/Hindi/Punjabi sound matching;
- `test_stage1_textnorm.py`: Unicode and phone normalization;
- `test_stage2_grounding.py`: evidence and model-output safety;
- `test_stage2_providers.py`: Groq/Gemini/failover behavior without internet;
- `test_stage2_understanding.py`: prompt and structured extraction;
- `test_stage3_graph.py`: pause/resume/edit/commit/check-out workflow;
- `test_stage4_api.py`: HTTP authentication and endpoint behavior;
- `test_stage5_eval.py`: evaluation/oracle and fault-injection behavior.

The provider tests use mocked transports, so the suite can test timeouts, 401s,
404s, 429s, malformed output, and failover without spending API quota.

The real provider smoke test is:

```powershell
cd backend
python scripts/smoke_llm.py
```

It measures each sentence, reports which provider answered, and exercises English,
Hindi, Punjabi, checkout, and unknown-intent examples.

The full backend suite previously passed:

```text
177 passed, 1 deselected
```

---

## 18. Evaluation tools

- [eval/accuracy.py](../backend/eval/accuracy.py) compares model extraction to
  expected data and uses the test database automatically.
- [eval/compare.py](../backend/eval/compare.py) compares multiple provider models
  for accuracy and latency.
- [eval/fault_injection.py](../backend/eval/fault_injection.py) tests recovery
  from model mistakes and operational failures.
- [eval/data/synthetic_v1.jsonl](../backend/eval/data/synthetic_v1.jsonl) contains
  synthetic multilingual examples.

The goal is not just "did the model produce JSON?" It is whether the complete
system saves the correct safe result after grounding, rules, review, and commit.

---

## 19. How to debug a request

Start at the browser's **How this was processed** panel. The trace records steps
and elapsed milliseconds, including:

- `understand`: provider/model call and extraction;
- `verify`: host/rule resolution;
- `form`: manual path;
- `commit`: final database transaction;
- `checkout`: departure operation.

Then use:

1. `GET /api/health` to see whether the database and AI chain are configured;
2. backend Docker logs for provider/API exceptions;
3. `GET /api/runs/{run_id}` to inspect the current workflow state;
4. admin Visits/Audit screens to inspect business effects;
5. `/api/audit/verify` to verify audit integrity;
6. the focused test file for the affected layer.

Common outcomes:

- `manual_needed`: all configured AI providers failed or no provider is configured;
- `unclear`: the model correctly classified the sentence as unrelated/unknown;
- `incomplete`: required fields are missing;
- `block`: a safety rule failed;
- `needs_approval`: the visit is valid but requires an admin;
- `awaiting`: the graph is paused for a human decision;
- `registered`: the visit was committed;
- `checked_out`: an open visit was closed.

---

## 20. The project in one sentence

checkIn.ai is a multi-tenant, human-in-the-loop visitor system where multilingual
AI extracts a proposal, deterministic code grounds and validates it, a guard
confirms it, and PostgreSQL records the final visit, notification, and audit event
atomically.
