# InternRadar Intelligence Backend

Local-only FastAPI service for deterministic/AI opportunity analysis.

## Setup

```bash
cd backend
python -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
cp .env.example .env
```
Set `GEMINI_API_KEY` in `.env`. The API key is never sent to the extension.

The model is configurable with `GEMINI_MODEL`. Use a currently supported Gemini Flash model; for example `gemini-2.5-flash`.

## Run

```bash
cd backend
source .venv/bin/activate
uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
```

## Endpoints

- `GET /health`
- `POST /api/v1/intelligence/analyze`

Example:

```json
{
  "raw_post_text": "WeIntern is hiring a Python Developer Intern",
  "author_metadata": {"name": "Example Author"},
  "captured_application_links": ["https://example.com/apply"],
  "force": false
}
```

## Tests

```bash
cd backend
pytest -q
```

No API key is required for normal mocked tests.
