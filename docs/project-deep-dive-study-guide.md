# checkIn.ai deep-dive study guide

This is the detailed preparation material for understanding the project at code
level. The earlier walkthrough explains the architecture quickly; this document
explains the mechanisms, the reasons behind them, and the database concepts an
examiner may ask about.

The project is best understood as five cooperating systems:

1. a React browser client;
2. a FastAPI HTTP service;
3. a LangGraph state machine;
4. a deterministic safety and business-rule layer;
5. a PostgreSQL persistence and audit system.

The language models are an external dependency used only inside the first step of
the workflow. They do not own the business decision.

---

## 1. The complete mental model

The shortest accurate description is:

```text
User sentence
  -> authenticated API request
  -> durable workflow run
  -> LLM extracts a proposal with evidence
  -> deterministic code grounds that proposal
  -> database directory resolves real records
  -> tenant rules produce a verdict
  -> human reviews a card
  -> commit transaction re-checks the verdict
  -> visit + notification + audit event commit together
```

The most important boundary is between **proposal** and **decision**:

```text
AI proposal:
  "The visitor may be Rahul Sharma, phone may be 98765..., and the host may be Dr Aggarwal."

Deterministic decision:
  "This phone is valid, this evidence exists, this host is a unique tenant-local match,
   this person is not blacklisted, these fields are required, and this visit may be saved."
```

The system intentionally does not let an LLM:

- write SQL;
- select an arbitrary host ID;
- override a blacklist;
- choose whether admin approval is required;
- skip confirmation;
- create a visit directly.

---

## 2. Start with the runtime topology

### 2.1 Processes

Docker Compose starts three processes:

```text
PostgreSQL container
  listens on 5432 inside the Docker network and on localhost:5432

FastAPI/Uvicorn container
  listens on port 8000
  connects to PostgreSQL using host name "db"

Vite/React container
  listens on port 5173
  serves the browser UI
```

From a browser on the host machine:

```text
http://localhost:5173       React application
http://localhost:8000/docs  FastAPI Swagger UI
http://localhost:8000/api/health
```

Inside the Docker network, the backend does not use `localhost` for PostgreSQL.
It uses the Compose service name `db`. `localhost` inside the backend container
would mean the backend container itself.

### 2.2 Startup order

The startup sequence is:

1. PostgreSQL starts.
2. PostgreSQL health check runs `pg_isready`.
3. The backend waits until the database is healthy.
4. FastAPI lifespan opens two pools.
5. The migration runner creates or updates the schema.
6. `AUTO_SEED=true` inserts demo tenants, users, hosts, and blacklist rows.
7. LangGraph's PostgreSQL checkpointer is initialized.
8. Uvicorn serves the API.
9. Vite serves the frontend.

The backend therefore does not need a separate “run migrations” command for the
normal Docker path.

---

## 3. Backend package by package

## 3.1 `main.py`: HTTP composition root

File: [backend/app/main.py](../backend/app/main.py)

`main.py` is the composition root. It creates the FastAPI object, configures
middleware, builds the database pools and workflow graph, and exposes routes.

It does not contain the main business algorithm. That is intentional: HTTP
concerns and business concerns stay separate.

### FastAPI application factory

`create_app()` accepts an optional provider and clock. Tests inject these:

- a fake provider avoids live network calls;
- a fixed clock makes time-window tests deterministic.

In production, the default provider comes from `llm.factory.build_provider()`.

The lifespan function is an asynchronous context manager:

```text
enter lifespan:
  create normal transactional pool
  create autocommit checkpointer pool
  open both
  migrate
  optionally seed
  create PostgresSaver
  compile graph
  expose app.state.pool and app.state.graph

leave lifespan:
  close both pools
```

`app.state` is FastAPI's application-level storage. It avoids creating a new
database pool per request.

### Middleware

`CORSMiddleware` allows the configured frontend origin. In Docker the normal
frontend is `http://localhost:5173`.

### Pydantic request models

`LoginIn` validates login shape.

`RunIn` supports two mutually conceptual modes:

```json
{"text": "Rahul Sharma, ..."}
```

or:

```json
{"fields": {"name": "Rahul Sharma", "phone": "...", "host": "...", "purpose": "..."}}
```

The presence of `fields` selects the no-AI manual mode.

`AnswerIn` is the workflow-control message:

```text
action:
  confirm
  edit
  add_text
  cancel

optional:
  fields
  host_id
  link_visitor_id
  text
  visit_id
```

### Authentication dependency chain

FastAPI's dependency injection executes:

```text
route
  -> current_user
       -> HTTPBearer extracts Authorization header
       -> decode_token validates signature and expiry
       -> tenant and role are returned
```

Admin routes add:

```text
route
  -> admin_only
       -> current_user
       -> role == "admin"
```

The browser cannot choose its tenant in a request. Tenant identity comes from the
signed JWT claims.

### `public()`

Workflow state contains private `tenant_id`. Before returning a state to the
browser, `public()` removes that field. This is a small but important information
boundary: the browser receives the result it needs without receiving internal
tenant state as part of a generic workflow object.

---

## 3.2 `settings.py`: typed environment configuration

File: [backend/app/settings.py](../backend/app/settings.py)

`Settings` is a Pydantic Settings model. It reads environment variables and
optionally an `.env` file.

Important fields:

```text
database_url
jwt_secret
jwt_ttl_minutes

llm_provider
llm_timeout_seconds
llm_max_attempts
llm_cooldown_seconds

groq_api_key
groq_model
groq_base_url
groq_reasoning_effort

gemini_api_key
gemini_model

pending_expiry_minutes
max_edit_rounds
cors_origins
seed_password
auto_seed
```

`@lru_cache` on `get_settings()` means settings are read once per process and
then reused. Tests clear this cache when they change environment variables.

This matters because the provider and JWT secret are built from the cached
settings. Changing an environment variable after the process starts does not
magically rebuild them.

Never put actual API keys in source control. `.env` and `backend/.env` are ignored.

---

## 3.3 `llm/base.py`: dependency inversion

File: [backend/app/llm/base.py](../backend/app/llm/base.py)

The `LLMProvider` protocol is the abstraction boundary:

```python
generate_json(system, user, schema) -> str
```

The protocol is structural typing. A class does not need to inherit from a base
class if it has the required method and `name` attribute.

Two exception types communicate operational meaning:

```text
LLMError
  permanent or unusable error:
  invalid key, unknown model, invalid request, exhausted attempts

LLMUnavailable
  temporary error:
  timeout, network failure, rate limit, 5xx response
```

`LLMUnavailable` also carries `retry_after`. The failover chain can use the
provider's requested cooldown instead of guessing.

This is dependency inversion: the workflow depends on a small local interface,
not on the Groq or Gemini SDK.

---

## 3.4 `llm/openai_compat.py`: Groq adapter

File: [backend/app/llm/openai_compat.py](../backend/app/llm/openai_compat.py)

Groq exposes an OpenAI-compatible chat-completions API. The adapter uses `httpx`
directly rather than adding another vendor SDK.

### Request body

Conceptually:

```json
{
  "model": "openai/gpt-oss-20b",
  "messages": [
    {"role": "system", "content": "..."},
    {"role": "user", "content": "..."}
  ],
  "temperature": 0,
  "max_completion_tokens": 400,
  "response_format": {"type": "json_object"}
}
```

Reasoning models may receive `reasoning_effort`.

### Timeout behavior

`httpx.Timeout` sets an overall timeout and a shorter connection timeout. This
prevents a guard request from hanging forever while a provider is unreachable.

### Response handling

The adapter expects:

```text
response JSON
  -> choices[0]
  -> message
  -> content
```

Malformed response structure becomes `LLMUnavailable`.

### HTTP classification

```text
408, 413, 429, 5xx
  -> temporary; try another provider or retry later

401, 403
  -> permanent key rejection; raise LLMError

404
  -> model name not found; raise LLMError

other non-200
  -> permanent request error
```

The distinction prevents repeatedly retrying a model that does not exist.

---

## 3.5 `llm/gemini.py`: Gemini adapter

File: [backend/app/llm/gemini.py](../backend/app/llm/gemini.py)

The Gemini adapter performs the same conceptual operation using Google's GenAI
client:

- system instruction;
- user content;
- temperature zero;
- JSON response MIME type;
- Pydantic response schema;
- timeout.

It converts temporary API failures into `LLMUnavailable` and permanent request
failures into `LLMError`.

The rest of the application sees the same provider interface for both vendors.

---

## 3.6 `llm/factory.py`: configuration to objects

File: [backend/app/llm/factory.py](../backend/app/llm/factory.py)

`LLM_PROVIDER` is a comma-separated priority list:

```text
groq,gemini
```

The factory:

1. splits and trims the names;
2. creates a Groq adapter when a Groq key exists;
3. creates a Gemini adapter when a Gemini key exists;
4. returns `None` for `none` or no usable provider;
5. returns one provider directly if only one exists;
6. wraps multiple providers in `ChainProvider`.

This lets the same code operate in:

```text
production: groq,gemini
tests:      none + injected fake
manual-only: none
```

---

## 3.7 `llm/chain.py`: failover as a stateful policy

File: [backend/app/llm/chain.py](../backend/app/llm/chain.py)

The chain is not simply:

```python
try groq
except: try gemini
```

It tracks provider cooldowns:

```text
_skip_until[provider_name] = monotonic_time
```

If Groq times out, the next request can skip Groq temporarily and immediately
try Gemini. This prevents every guard from paying the same timeout penalty.

Temporary failure:

```text
mark provider unavailable until cooldown/retry-after
continue to next provider
```

Permanent failure:

```text
mark provider for a longer hard-error cooldown
continue to next provider
```

If every provider fails, the chain raises an error. The graph catches that error
and opens the manual form.

`ChainProvider.name` reports the last successful provider. This is why the health
endpoint and the trace can say which model actually answered.

---

## 3.8 `understanding.py`: constrained extraction

File: [backend/app/understanding.py](../backend/app/understanding.py)

This module is deliberately narrow. It does not try to decide whether a visit is
allowed.

### Output schema

Each extracted field is:

```python
class Evidenced(BaseModel):
    value: str | None
    evidence: str | None
```

The whole output is:

```python
class Understanding(BaseModel):
    intent: Intent
    name: Evidenced
    phone: Evidenced
    host: Evidenced
    purpose: Evidenced
```

Evidence is critical. A value without source words is not trusted.

### Prompt design

The system prompt tells the model:

- allowed intents;
- exact JSON shape;
- no guessing;
- original evidence spelling;
- Latin transliteration for names;
- no prompt-injection obedience;
- how to use previous fields for follow-up text.

`build_user_prompt()` includes current time and optionally an “Already known”
object. The actual sentence is wrapped in `<sentence>...</sentence>` to clarify
that it is data.

### Retry behavior

`understand()` retries:

- temporary provider errors;
- Pydantic validation errors caused by malformed JSON.

It does not retry a permanent `LLMError` inside this function.

After exhaustion, it raises `LLMError`; the graph handles the user-facing fallback.

---

## 3.9 `textnorm.py`: deterministic linguistic normalization

File: [backend/app/textnorm.py](../backend/app/textnorm.py)

The model is not the only component that understands numbers or text.

### Digit conversion

Hindi and Punjabi digit code points are translated to ASCII:

```text
९८७६५४३२१० -> 9876543210
```

### Phone normalization

`normalize_phone()`:

1. converts Indic digits;
2. removes punctuation and spaces;
3. removes an optional `91` country prefix;
4. removes an optional leading `0`;
5. accepts exactly ten digits beginning with 6, 7, 8, or 9;
6. returns `+91` plus those ten digits.

Example:

```text
98765 43210      -> +919876543210
0919876543210    -> +919876543210
९८७६५४३२१०       -> +919876543210
```

### Unicode normalization

`norm_text()` uses NFKC and case folding. It keeps letters, digits, whitespace,
and combining marks. Keeping combining marks is essential for Indic vowel signs.

### Titles

`strip_titles()` removes titles and honorifics before matching:

```text
Dr. Aggarwal sir -> aggarwal
प्रोफेसर सुनीता वर्मा जी -> सुनीता वर्मा
```

---

## 3.10 `indic.py`: sound-oriented cross-script matching

File: [backend/app/indic.py](../backend/app/indic.py)

Exact text comparison fails for:

```text
अग्रवाल
Agrawal
Aggarwal
```

The module reduces each word to a consonant-oriented skeleton:

- Indic consonant classes are mapped into approximate Latin sound classes;
- vowels are mostly removed;
- Latin digraphs such as `sh`, `kh`, `dh`, and `bh` are collapsed;
- repeated consonants are collapsed;
- digits remain separate tokens, useful for flat identifiers.

It then compares word tokens using `SequenceMatcher`.

There are two thresholds:

```text
NAME_TOKEN   strict matching for evidence/name verification
SEARCH_TOKEN more forgiving matching for candidate search
```

The asymmetry is intentional:

- evidence validation must be strict;
- search may show a close candidate so a human can choose.

Known limits:

- names differing only by vowels can collide;
- short names with one consonant change can look similar;
- sound matching must not silently choose an ambiguous host.

The directory therefore requires a strict score and a gap over the runner-up for
automatic resolution.

---

## 3.11 `grounding.py`: distrust model output

File: [backend/app/grounding.py](../backend/app/grounding.py)

Grounding converts an LLM proposal into a `Checked` object:

```text
fields:
  name, phone, host, purpose

checks:
  status, note, evidence for every field
```

### Evidence check

`_evidence_in_text()` compares normalized evidence text with normalized source
text. If the model says evidence came from the sentence but it did not, the field
is marked `ungrounded`.

### Person check

For Latin evidence, the model value and source words must be compatible.

For Hindi/Punjabi evidence, sound similarity allows a plausible Latin
transliteration. If it is not plausible, the source words are retained and the
field is marked `unverified`.

This is safer than silently accepting a hallucinated English spelling.

### Phone check

Phones are independently found using a regex and `normalize_phone()`.

Priority:

1. if the model phone agrees with the independently found phone, status `ok`;
2. if one phone exists and the model disagrees, keep the code-found phone and
   mark `unverified`;
3. if multiple phones exist, choose the first but make the guard check it;
4. if digits are spoken as words, retain the model result but mark `unverified`;
5. if the model value has no source evidence, drop it.

### Free-text check

Purpose must have evidence in the sentence. The module does not let the model
invent a purpose.

---

## 3.12 `directory.py`: database-backed identity resolution

File: [backend/app/directory.py](../backend/app/directory.py)

This module answers questions such as:

- Which hosts in this tenant could match the spoken host?
- Is this phone a returning visitor?
- Is this phone blacklisted?
- Which open visits could correspond to a person checking out?

### Tenant scoping

Every lookup includes `tenant_id`. This is a database-level habit in the code:
the application never searches the global host table without tenant scope.

### PostgreSQL fuzzy search

The host query uses:

- `word_similarity`;
- `norm(name)`;
- aliases;
- tenant and active filters.

The SQL score is combined with Indic sound scores.

### Resolution policy

```text
score < 0.40:
  do not offer candidate

strict certainty >= 0.90 and runner-up gap >= 0.15:
  resolved automatically

otherwise:
  ambiguous; show candidates and require guard choice
```

This is a safety policy, not just a search policy.

### Visitor lookup

Phones are the strongest identity key. Similar names are suggestions only; they
never cause automatic linking.

---

## 3.13 `config_schema.py`: validating tenant policy

File: [backend/app/config_schema.py](../backend/app/config_schema.py)

Tenant configuration is JSON in the database, but it is not untyped arbitrary
JSON. Pydantic validates it into a `TenantConfig`.

The discriminated union uses `type`:

```text
regex
enum
blacklist
host_must_exist
time_window
purpose_triggers
```

Validation catches:

- unknown rule types;
- invalid regex;
- invalid time formats;
- invalid timezone;
- duplicate rule IDs;
- invalid fields or severities.

This means a malformed tenant configuration fails loudly rather than silently
turning off a safety rule.

---

## 3.14 `rules.py`: pure business logic

File: [backend/app/rules.py](../backend/app/rules.py)

The rule engine is intentionally pure:

```text
input: TenantConfig + Facts
output: RuleReport
```

It has no SQL, network, or model calls.

### Facts

```text
fields
host_status
current time
blacklisted reason
```

### Individual rule semantics

`regex`:

```text
missing field -> skipped
present field -> full regex match
```

`enum`:

```text
case-insensitive membership
```

`blacklist`:

```text
pass when no blacklist reason exists
fail when a reason exists
```

`host_must_exist`:

```text
missing host -> skipped
resolved host -> pass
ambiguous/not_found -> fail
```

`time_window`:

```text
convert UTC-aware timestamp into tenant timezone
check inclusive [start, end]
support windows crossing midnight
```

`purpose_triggers`:

```text
missing purpose -> skipped
purpose containing any configured keyword -> fail
```

### Overall outcome priority

The engine first collects each rule result, then computes required-field missing
values and failed severities:

```text
block > incomplete > needs_approval > warn > pass
```

`can_commit` is true only for:

```text
pass, warn, needs_approval
```

Neither `block` nor `incomplete` can be committed.

---

## 3.15 `verify.py`: context plus verdict

File: [backend/app/verify.py](../backend/app/verify.py)

`verify.py` joins deterministic subsystems:

1. loads tenant configuration;
2. cleans fields;
3. resolves a host;
4. checks blacklist;
5. finds returning visitor;
6. finds similar visitor names;
7. builds `Facts`;
8. evaluates rules;
9. returns both report and context.

Why return context as well as the report? The frontend needs explanations:

- host candidates;
- host status;
- messages;
- returning visitor;
- similar visitors;
- configured host label;
- config version.

The verification layer is read-oriented. The final write belongs to `commit.py`.

---

## 3.16 `graph.py`: durable human-in-the-loop orchestration

File: [backend/app/graph.py](../backend/app/graph.py)

This is the workflow engine, not the business-rule engine.

### State

The `State` TypedDict contains:

```text
tenant_id, actor, run_id
mode
text, followup_text
intent
fields, checks
host_id, link_visitor_id
report, card, card_at
rounds
result
trace
```

`trace` uses `operator.add` as a LangGraph reducer, so node events accumulate
rather than replacing the previous list.

### Understand node

For form mode:

```text
clean fields
set register_visitor
go to verify
```

For text mode:

```text
call provider
parse Understanding
ground output
handle unknown or unavailable
merge fields
go to verify
```

### Verify node

For checkout intent, it routes to `confirm_checkout`.

For registration:

```text
authorize
append blocked proposal audit if necessary
build review card
go to confirm
```

Even a blocked proposal is not silently ignored; the attempted event can be
audited.

### Confirm node

`interrupt(state["card"])` pauses execution. The card is persisted by the
checkpointer.

When resumed:

```text
cancel:
  audit cancellation, end

confirm:
  commit only if outcome is allowed and host_id exists

edit:
  update fields/host selection, return to verify

add_text:
  save follow-up text, return to understand
```

The node checks card age against `pending_expiry_minutes`. It also limits
`max_edit_rounds`.

### Commit node

It calls `commit_registration()` with `run_id` as the idempotency key.

### Check-out node

It searches open visits, pauses with candidates, validates the chosen visit ID,
and calls `commit_checkout()`.

### `run_state()`, `start_run()`, `resume_run()`

These helpers translate LangGraph state into the API's stable response format:

```text
awaiting:
  run_id
  trace
  card

done:
  run_id
  trace
  result
```

The API does not expose raw LangGraph internals.

---

## 3.17 `commit.py`: the write authority

File: [backend/app/commit.py](../backend/app/commit.py)

This module is a critical security boundary. It is the only place that writes
visit-related business data.

### Commit registration algorithm

Inside one database transaction:

1. query `visits` by `idempotency_key`;
2. return existing result if already committed;
3. call `authorize()` again;
4. refuse and audit if rules no longer allow commit;
5. resolve or create visitor;
6. choose `checked_in` or `pending_approval`;
7. insert visit;
8. queue host notification if immediately checked in;
9. append audit event;
10. commit transaction.

The second authorization is essential. The review card may be old, the database
may have changed, or a malicious client may try to call the endpoint directly.

### Visitor resolution

Priority:

1. use an explicitly selected existing visitor if still tenant-local;
2. for a valid phone, upsert `(tenant_id, phone)`;
3. otherwise create a new visitor with NULL phone.

The unique constraint on `(tenant_id, phone)` makes phone-based identity
idempotent inside a tenant.

### Transactional outbox

A notification is inserted into `notifications` in the same transaction as the
visit. An external worker could later deliver it and mark it delivered.

The current project queues/logs it; real email or SMS is a future adapter.

### Admin decision

`decide_visit()` updates only a tenant-local visit currently in
`pending_approval`. Approval queues the host notice. Rejection does not queue it.

### Checkout and autoclose

`commit_checkout()` only changes an open `checked_in` visit. Repeating checkout
returns an idempotent already-done response.

`autoclose_open_visits()` changes all tenant-local open visits to
`auto_closed`. It records one audit event containing their IDs.

---

## 3.18 `audit.py`: tamper-evident history

File: [backend/app/audit.py](../backend/app/audit.py)

The audit chain is not encryption. It is a tamper-evidence mechanism.

For row `n`:

```text
hash_n =
  SHA256(
    canonical(tenant, seq, timestamp, actor, event, payload, prev_hash)
  )
```

Row `n+1.prev_hash == row n.hash`.

### Concurrency

Two simultaneous appends could otherwise read the same head. The code:

1. inserts a head if absent;
2. selects the head `FOR UPDATE`;
3. computes the next sequence/hash;
4. inserts the audit row;
5. updates the head;
6. commits with the caller's transaction.

The row lock serializes chain appends for one tenant.

### PostgreSQL triggers

`audit_log_no_change` rejects UPDATE and DELETE.

`audit_log_no_truncate` rejects TRUNCATE.

Tests temporarily disable these triggers only to reset the test database. Normal
application code cannot modify old audit rows.

---

## 4. Dedicated DBMS preparation chapter

This section connects the project to standard database-management concepts.

## 4.1 Database choice

The project uses PostgreSQL because it provides:

- strong transactions;
- foreign keys and check constraints;
- JSONB;
- arrays;
- UUID generation;
- `pg_trgm` fuzzy text search;
- row locks;
- triggers;
- timestamp/timezone support;
- reliable concurrency semantics.

SQLite would be insufficient for the project's demonstrated features without
changing the design.

---

## 4.2 Relational schema and entities

The main entities are:

```text
Tenant
User
Host
Visitor
Blacklist entry
Visit
Notification
Audit event
Audit head
```

Relationships:

```text
tenant 1 ─── N users
tenant 1 ─── N hosts
tenant 1 ─── N visitors
tenant 1 ─── N visits
tenant 1 ─── N blacklist entries
tenant 1 ─── N notifications
tenant 1 ─── N audit events

visitor 1 ─── N visits
host 1 ─── N visits
visit 1 ─── N notifications (conceptually; current code normally queues one)
```

The schema is normalized around stable entities:

- a visitor is a person;
- a visit is an event involving that person;
- a host is a person/resident who can be visited.

If visitor data were copied into every visit row, updates and history would
become inconsistent. The foreign keys avoid that duplication.

---

## 4.3 `tenants`: multi-tenancy and JSONB

```sql
CREATE TABLE tenants (
    id text PRIMARY KEY,
    name text NOT NULL,
    config jsonb NOT NULL,
    config_version integer NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now()
);
```

### Why `id` is text

The seeded tenant IDs are human-readable slugs such as `uiet` and `greenview`.

### Why `config` is JSONB

Rules vary by organization. Storing them in JSONB allows:

```text
UIET:
  phone required
  visiting hours 08:00-18:00
  press/vendor approval

Greenview:
  phone optional
  society-specific soliciting rule
  different closing time
```

The configuration is flexible at storage level but strongly validated at
application level by Pydantic.

### Why `config_version` exists

A visit stores the version of the rules used when it was created. This gives
historical meaning to old records:

```text
visit created under config_version 1
tenant rules later changed to version 2
```

An examiner may ask why current rules alone are not enough: because auditability
requires knowing which policy produced the old decision.

---

## 4.4 Keys and constraints

### Primary keys

Most entities use UUID primary keys:

```text
users.id
hosts.id
visitors.id
visits.id
notifications.id
blacklist.id
```

UUIDs avoid predictable sequential IDs exposed through APIs.

`tenants.id` is a text slug because it is part of the application identity.

`audit_log.id` is a `bigserial` physical row identifier, while the meaningful
tenant-local sequence is `(tenant_id, seq)`.

### Foreign keys

Examples:

```sql
users.tenant_id REFERENCES tenants(id)
visits.visitor_id REFERENCES visitors(id)
visits.host_id REFERENCES hosts(id)
notifications.visit_id REFERENCES visits(id)
```

Foreign keys prevent orphaned rows and preserve referential integrity.

### Unique constraints

```sql
UNIQUE (tenant_id, phone)
UNIQUE (tenant_id, phone) in blacklist
UNIQUE (idempotency_key)
UNIQUE (tenant_id, seq) in audit_log
```

The tenant is part of the logical key. The same phone can exist in different
organizations without being incorrectly treated as one global person.

`NULL` phones are allowed to repeat in PostgreSQL because normal unique indexes
do not treat NULL as equal. That is desired: visitors without a phone are not
merged on missing information.

### Check constraints

`users.role` permits only `guard` or `admin`.

`visits.status` permits only the known lifecycle states.

These are database-level invariants, not just UI conventions.

---

## 4.5 Normalization and denormalization

The relational tables are mostly normalized:

- tenant data is separate;
- users reference tenants;
- hosts reference tenants;
- visitors reference tenants;
- visits reference visitor and host;
- notifications reference visits.

There is controlled denormalization:

- `visits.warnings` stores the warnings that were shown at commit time;
- `visits.config_version` stores historical policy context;
- tenant `config` is JSONB rather than multiple rule tables;
- audit `payload` stores event-specific details.

The principle is:

```text
normalize identity and relationships;
denormalize historical evidence and flexible policy payloads.
```

---

## 4.6 Indexes and access paths

Indexes in the schema:

```sql
hosts_tenant_idx
visitors_name_trgm
visits_tenant_status_idx
```

### `hosts_tenant_idx`

Supports tenant-scoped host listing/search filtering.

### `visitors_name_trgm`

GIN trigram index supports similarity-oriented name lookup.

### `visits_tenant_status_idx`

Supports queries such as:

```text
all pending visits for this tenant
all checked-in visits for this tenant
```

The project also relies on unique indexes automatically created by unique
constraints for phone, blacklist, idempotency, and audit sequence lookups.

### Why `pg_trgm`

Normal B-tree indexes are ideal for equality and ordered comparisons. They are not
ideal for “find strings that are approximately similar.” Trigram indexing breaks
text into three-character fragments and supports similarity operators/functions.

The code combines PostgreSQL spelling similarity with its own cross-script sound
similarity.

---

## 4.7 SQL `JOIN` understanding

The visits route uses:

```sql
FROM visits vi
JOIN visitors v ON v.id = vi.visitor_id
JOIN hosts h ON h.id = vi.host_id
```

This reconstructs a useful view:

```text
visit status + visitor name/phone + host name + purpose
```

The data remains normalized in storage; the join creates a read model for the UI.

The tenant predicate is also present:

```sql
WHERE vi.tenant_id = %s
```

Without it, the join would expose cross-tenant rows.

---

## 4.8 Transactions and ACID

The project demonstrates all four ACID properties.

### Atomicity

Registration writes:

```text
visitor
visit
notification
audit event
```

as one transaction. If audit insertion fails, the visit does not remain partially
created.

### Consistency

Foreign keys, unique constraints, check constraints, triggers, and application
rules keep the database in a valid state.

### Isolation

Concurrent requests do not see half-committed changes. Row locks protect audit
head updates. Unique constraints protect idempotency races.

### Durability

After commit, PostgreSQL persists the result. Docker's `pgdata` volume preserves
database files across container recreation.

---

## 4.9 Transaction boundaries in the code

`psycopg_pool.ConnectionPool.connection()` is used as a context manager.

For normal pools, the connection is transactional. On successful context exit,
the transaction commits; on exception, it rolls back.

Registration:

```text
with pool.connection() as conn:
    check idempotency
    authorize
    insert/update visitor
    insert visit
    insert notification
    append audit
```

Admin approval/rejection and checkout use the same pattern.

Read-only routes also use connection contexts so connections return cleanly to
the pool.

---

## 4.10 Isolation and race conditions

### Duplicate confirmation race

Two browser requests may confirm the same run at almost the same time.

Protection:

1. both may check for the idempotency key;
2. one insert wins;
3. the unique constraint rejects the other insert;
4. the second request fetches the existing row and returns `already_done`.

This is a database-backed idempotency pattern.

### Audit sequence race

Two guards may create events at the same time.

Protection:

```sql
SELECT ... FROM audit_heads
WHERE tenant_id = ...
FOR UPDATE
```

Only one transaction can hold the tenant's head lock at a time.

### Admin decision race

Two admins may try to decide one pending visit. The UPDATE includes:

```sql
status = 'pending_approval'
```

Only the first transition succeeds. The second sees no matching row and receives
`not_pending`.

---

## 4.11 Checkpointing versus business data

The project has two different kinds of persistence:

### Business tables

Owned by the application:

```text
tenants, users, hosts, visitors, blacklist, visits, notifications, audit_log
```

### Workflow checkpoint tables

Owned by LangGraph's `PostgresSaver`.

These store suspended graph state and interrupt data. A paused review card is not
the same thing as a saved visit.

This distinction is important:

```text
workflow state can exist without a visit;
visit exists only after confirmation and commit.
```

---

## 4.12 Migrations

File: [backend/app/db.py](../backend/app/db.py)

The migration runner:

1. creates `schema_migrations`;
2. reads applied migration names;
3. scans sorted `*.sql` files;
4. executes unapplied files in order;
5. records each successful filename.

The migration key is the filename, such as:

```text
001_init.sql
002_functions.sql
```

This is a simple forward-only migration approach. It is easy to understand for
this project size. It does not provide automatic down migrations like a larger
migration framework would.

---

## 4.13 PostgreSQL triggers

The audit immutability function raises an exception whenever an update/delete
trigger fires.

This is a database-enforced rule:

```text
application cannot accidentally update old audit rows
```

The database is therefore enforcing part of the security model, not merely
trusting Python.

---

## 4.14 Time and time zones

Timestamps use `timestamptz`.

The application generally works with timezone-aware UTC datetimes. For policy
evaluation, `rules.py` converts the current time into the tenant's configured
timezone:

```text
UTC timestamp
  -> ZoneInfo(tenant timezone)
  -> compare local time with configured visiting window
```

This prevents a server's operating-system timezone from changing business policy.

---

## 4.15 Database security and tenant isolation

The current design uses application-enforced tenant isolation:

```text
JWT tenant claim
  -> route user object
  -> SQL parameter tenant_id
```

It is not PostgreSQL Row-Level Security. An examiner may ask the distinction:

- application isolation depends on every query including the tenant predicate;
- PostgreSQL RLS could enforce policies inside the database itself.

This project demonstrates careful application-level isolation. A production
hardening step could add PostgreSQL RLS as defense in depth.

---

## 4.16 DBMS viva questions and answers

### Why use a transaction for a visit?

Because the visit, notification, and audit event describe one logical business
operation. They must either all succeed or all fail.

### Why is `idempotency_key` unique?

To make retries safe. A duplicate HTTP request cannot create a second visit for
the same workflow run.

### Why is the key tenant-scoped for visitors?

The same phone number may appear in different organizations. Identity is local to
the organization in this application.

### Why are visitors and visits separate?

A visitor is a person; a visit is one occurrence. One person can have many visits.

### Why use a foreign key from visits to hosts?

To prevent a visit from referencing a host row that does not exist.

### Why keep `warnings` on visits?

Warnings are historical evidence of what was accepted at commit time. Recomputing
them later from changed rules could misrepresent the original decision.

### Why use JSONB for tenant rules?

Rules differ by tenant and may evolve. JSONB provides flexible storage while
Pydantic validates the actual structure before use.

### Why not store every rule in a separate table?

A rule table would provide stronger relational querying and versioning but require
more joins and schema design. For this small configurable platform, validated
JSONB is a practical tradeoff.

### What does `FOR UPDATE` do?

It locks selected rows for the current transaction so another transaction cannot
modify or lock them for conflicting work until the first transaction completes.

### What happens if two requests insert the same idempotency key?

The unique constraint allows only one. The losing transaction looks up and returns
the already-created visit.

### What does `pg_trgm` solve?

Approximate spelling similarity for names, aliases, and fuzzy directory lookup.

### Is the audit chain cryptographically unbreakable?

No. It makes ordinary modification detectable. A database superuser who rewrites
every row and recomputes the chain could defeat it. External append-only storage
would strengthen the design.

### Why is the audit head locked?

To prevent two concurrent appends from both using the same previous hash and
sequence number.

### Why use `timestamptz`?

To preserve an absolute instant and allow correct local-time policy evaluation.

### What is the transactional outbox pattern here?

The notification is stored in the same transaction as the visit. A separate
delivery worker could later send it. This avoids losing a notification when the
visit commit succeeds but an email call fails.

---

## 5. Frontend in depth

## 5.1 `App.jsx`: session shell

File: [frontend/src/App.jsx](../frontend/src/App.jsx)

State:

```text
session
tab
```

`sessionStorage` contains the non-token session display data. The token itself is
managed by `api.js`.

The tabs are computed from role:

```text
guard:
  Gate, Visits

admin:
  Gate, Visits, Admin
```

This is UX hiding, not the security boundary. The backend still checks roles.

---

## 5.2 `api.js`: browser transport

File: [frontend/src/lib/api.js](../frontend/src/lib/api.js)

The `req()` function:

1. prefixes paths with `/api`;
2. sets JSON content headers;
3. attaches `Authorization: Bearer <token>`;
4. parses JSON;
5. converts FastAPI validation details into readable errors;
6. clears session on 401.

The frontend does not directly call Groq, Gemini, or PostgreSQL.

---

## 5.3 `Gate.jsx`: state transitions

File: [frontend/src/components/Gate.jsx](../frontend/src/components/Gate.jsx)

Important state:

```text
text       current typed/speech sentence
run        latest backend workflow state
busy       request in progress
error      HTTP/browser error
manual     whether manual form is open
lang       speech recognition language
listening  microphone state
```

Request transition:

```text
send text
  -> busy true
  -> POST /runs
  -> save returned run
  -> if awaiting, show ReviewCard
  -> if manual_needed, show ManualForm
  -> if done, show result
  -> busy false
```

Speech recognition is browser functionality. It fills the textarea first; it
does not bypass the review flow.

---

## 5.4 `ReviewCard.jsx`: human control point

File: [frontend/src/components/ReviewCard.jsx](../frontend/src/components/ReviewCard.jsx)

The review card is the human-in-the-loop interface.

It displays:

- summary;
- outcome badge;
- highlighted evidence;
- rule messages;
- missing fields;
- returning visitor warning;
- similar visitor suggestions;
- host candidates;
- editable fields.

The confirm button is disabled unless the server says `can_confirm`.

When a field changes, the component does not save directly. It sends an `edit`
answer back to the graph, which re-runs verification.

This is important: client edits are proposals to the server, not authoritative
database updates.

---

## 5.5 `Visits.jsx`: operational read model

The visits table is a read-only operational projection:

```text
visitor
phone
host
purpose
arrived
status
```

Admins see approval buttons for `pending_approval`. Guards do not get admin
controls even if they manipulate the frontend, because the API checks the JWT
role.

---

## 5.6 `Admin.jsx`: audit and operations

Admin functions:

- list audit events;
- verify the hash chain;
- list queued notifications;
- autoclose all open visits.

The UI exposes the audit system as an operational feature rather than hiding it
inside logs.

---

## 6. End-to-end registration trace

Use this as an oral-exam explanation.

### Input

```text
Rahul Sharma, 98765 43210, here to meet Dr Aggarwal about a project
```

### Browser

`Gate.jsx` sends `POST /api/runs`.

### API

`main.py`:

1. validates JSON;
2. validates JWT;
3. creates UUID run ID;
4. includes tenant and actor from the token;
5. calls `start_run()`.

### Graph: understand

1. provider chain tries Groq;
2. model returns structured JSON;
3. Pydantic validates it;
4. grounding checks evidence;
5. phone parser independently finds phone;
6. fields and check statuses enter state.

### Graph: verify

1. `authorize()` loads tenant config;
2. directory searches host candidates;
3. blacklist lookup runs;
4. returning visitor lookup runs;
5. similar name lookup runs;
6. rules produce report;
7. review card is constructed.

### Persistence

The workflow checkpoint stores the paused graph. No visit row exists yet.

### Browser review

The user chooses a host if needed, corrects fields, or confirms.

### Graph: commit

1. `commit_registration()` opens transaction;
2. idempotency lookup runs;
3. authorization runs again;
4. visitor is reused/upserted/created;
5. visit inserts;
6. notification inserts;
7. audit chain appends;
8. transaction commits.

### Response

The browser shows:

```text
Registered and checked in.
```

or:

```text
Registered. Waiting for admin approval.
```

---

## 7. End-to-end failure traces

## 7.1 Groq timeout

```text
Groq timeout
  -> LLMUnavailable
  -> ChainProvider marks Groq cooling down
  -> Gemini attempted
  -> if Gemini succeeds, trace says Gemini answered
  -> if both fail, graph returns manual_needed
```

The plain form preserves operation even when AI is down.

## 7.2 Unknown intent

```text
"What is the weather today?"
  -> model intent unknown
  -> graph ends
  -> result status unclear
  -> no visit write
```

## 7.3 Missing required field

```text
"Rahul Sharma is here"
  -> fields extracted
  -> tenant required fields checked
  -> outcome incomplete
  -> review card shows missing fields
  -> confirm disabled
```

## 7.4 Blacklisted phone

```text
phone normalized
  -> blacklist query finds reason
  -> blacklist rule fails with block severity
  -> outcome block
  -> no commit
  -> blocked proposal can be audited
```

## 7.5 Ambiguous host

```text
"Dr Aggarwal"
  -> two Aggarwals have plausible scores
  -> no automatic host_id
  -> host candidates shown
  -> guard must choose
```

## 7.6 Duplicate confirmation

```text
double browser click
  -> same run_id/idempotency_key
  -> one insert wins
  -> second request returns existing visit
```

---

## 8. Testing architecture

The tests are intentionally layered.

### Pure unit tests

These test text normalization, sound matching, rule evaluation, and config
validation without HTTP.

### Database integration tests

These use real PostgreSQL because the project depends on:

- triggers;
- row locks;
- `pg_trgm`;
- foreign keys;
- transaction behavior.

The fixture:

1. forces `DATABASE_URL` to a `_test` database;
2. disables AI provider use;
3. drops and recreates the public schema once;
4. applies migrations;
5. truncates data between tests;
6. re-enables audit triggers.

### Provider tests

`httpx.MockTransport` simulates Groq responses:

- success;
- malformed JSON;
- timeout;
- 401;
- 404;
- 429;
- 500;
- failover.

This tests provider behavior without internet access.

### Graph tests

These verify:

- pause at review;
- confirm;
- cancel;
- edit;
- additional text;
- checkout;
- expiration;
- duplicate confirmation;
- model outage fallback;
- prompt injection resistance.

### API tests

These verify:

- login;
- health;
- JWT requirements;
- role requirements;
- tenant isolation;
- Swagger authorization;
- HTTP registration flow.

### Evaluation tests

These measure whether the whole system is correct, not merely whether a model
returned parseable JSON.

---

## 9. How to read the project in the best order

For study, read in this order:

1. [README.md](../README.md)
2. [docker-compose.yml](../docker-compose.yml)
3. [frontend/src/App.jsx](../frontend/src/App.jsx)
4. [frontend/src/lib/api.js](../frontend/src/lib/api.js)
5. [frontend/src/components/Gate.jsx](../frontend/src/components/Gate.jsx)
6. [backend/app/main.py](../backend/app/main.py)
7. [backend/app/graph.py](../backend/app/graph.py)
8. [backend/app/understanding.py](../backend/app/understanding.py)
9. [backend/app/grounding.py](../backend/app/grounding.py)
10. [backend/app/verify.py](../backend/app/verify.py)
11. [backend/app/rules.py](../backend/app/rules.py)
12. [backend/app/directory.py](../backend/app/directory.py)
13. [backend/app/commit.py](../backend/app/commit.py)
14. [backend/app/audit.py](../backend/app/audit.py)
15. [backend/app/migrations/001_init.sql](../backend/app/migrations/001_init.sql)
16. [backend/app/db.py](../backend/app/db.py)
17. provider files under [backend/app/llm/](../backend/app/llm/)
18. tests for each stage.

This order follows the request path from user interface to database.

---

## 10. Examiner-style summary

### What is the role of AI?

Information extraction only. The model proposes intent and fields with evidence.

### What is the role of deterministic code?

Grounding, normalization, identity resolution, rule evaluation, authorization,
and committing.

### What is the role of LangGraph?

To model a durable, pausable workflow with human review and resume behavior.

### What is the role of PostgreSQL?

To provide relational persistence, constraints, transactions, fuzzy search,
workflow checkpoints, concurrency control, notification outbox, and audit history.

### What is the most important security property?

The AI has no direct database write path. The final commit rechecks everything.

### What is the most important DBMS property?

The visit, notification, and audit event are atomic, and idempotency prevents
duplicate writes under retries.

### What is the most important UX property?

The guard sees what the system understood, what evidence supported it, what rules
failed, and must explicitly confirm before saving.

### What is the project in one technical sentence?

It is a tenant-scoped, JWT-authenticated, PostgreSQL-backed, human-in-the-loop
workflow system where an LLM produces an evidenced proposal and deterministic
application/database controls decide and atomically persist the outcome.
