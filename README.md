# checkIn.ai

Say or type one sentence; the system turns it into a checked, saved, audited visitor record.
**The AI proposes, plain code decides.** The full step-by-step guide is in `docs/`.

## Run everything with one command (Docker, PowerShell)
    # From the repository root. Keep an existing .env; only create it if missing.
    if (-not (Test-Path .env)) { Copy-Item .env.example .env }
    # Add an AI provider key to .env if you want natural-language extraction.
    docker compose up --build   # database + backend + frontend; demo data is loaded automatically
    # Open http://localhost:5173
    # Demo users: guard_uiet / admin_uiet / guard_greenview / admin_greenview
    # Demo password: changeme123
    # API docs: http://localhost:8000/docs

## Admin profile and email alerts
Administrators can edit organization details, required fields, validation rules, approval policies, and the overstay threshold from **Configuration**. Host names, departments, emails, and aliases remain editable in **People**.

Email messages are stored in the outbox and sent only when an SMTP relay is configured. Set `SMTP_HOST` and `SMTP_FROM` in your local `.env`; configure `SMTP_PORT`, `SMTP_STARTTLS`, and, if required by your provider, `SMTP_USERNAME` and `SMTP_PASSWORD`. Then set the admin alert recipient in **Configuration**. Approval and overstay alerts go to that address; approved-arrival emails go to the host's address in **People**. Blocked attempts remain dashboard-only. Never commit your `.env`.

## Or run with two terminals (database in Docker)
    docker compose up -d db
    # Terminal 1 (backend), from the repository root:
    Set-Location backend
    if (-not (Test-Path .venv)) { python -m venv .venv }
    .\.venv\Scripts\Activate.ps1
    pip install -r requirements.txt
    python -m app.seed
    uvicorn app.main:app_factory --factory --reload --port 8000
    # Terminal 2 (frontend), from the repository root:
    Set-Location frontend
    npm install
    npm run dev

## Tests (create the test database once: docker compose exec db psql -U postgres -c "CREATE DATABASE checkin_test;")
    cd backend && python -m pytest -q        # 234 tests, real PostgreSQL
    cd frontend && npm install && npm test   # 7 helper tests
    cd frontend && npm run test:ui           # renders the frontend screens against real API responses (jsdom)

After changing any API response, refresh the saved responses the screen checks use:
    cd backend && python scripts/make_ui_fixtures.py

## Which AI model?
Set LLM_PROVIDER=groq,gemini in .env (Groq first, Gemini as backup). Check speed and connection:  python scripts/smoke_llm.py
Compare models on Hindi/Punjabi:  python -m eval.compare --models llama-3.3-70b-versatile,llama-3.1-8b-instant --limit 4 --sleep 6

## Try local extraction with Ollama
The registration screen has a separate **Local model · Ollama** choice. The existing Groq/Gemini provider chain remains the default; selecting Ollama never calls that chain as a fallback. Install Ollama, download a model once (for example `ollama pull qwen2.5:3b`), then select Ollama on the Register a visit screen.

`OLLAMA_MODEL` in `.env` must match a model shown by `ollama list`. For Docker Desktop on Windows the default `OLLAMA_BASE_URL` is `http://host.docker.internal:11434`; if you run the backend directly on Windows, set it to `http://localhost:11434`. The backend must be able to reach Ollama on port 11434. Ollama normally binds to localhost; if you change its bind address for Docker access, restrict port 11434 with your firewall and do not expose the unauthenticated Ollama API to untrusted networks. Model download requires internet once; inference runs on your machine.
