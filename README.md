# Doc-Slim

Token-optimized document-to-Markdown converter for AI workflows. Runs 100% in the browser for instant use, with an optional Windows Local Engine for native WinRT OCR, HWP/HWPX/PDF/Office heavy lifting, and direct local folder conversion.

## Architecture

- **`web/`** — Vite + TypeScript PWA (`https://slkamg0-ai.github.io/doc-slim-app/`). Parses text, code, CSV/TSV, JSON, HTML, RTF, EPUB, Office (`docx`, `xlsx`, `pptx`), HWP/HWPX, and PDF directly in-browser, and exports `_AI_BUNDLE.md` or ZIP archives.
- **`local-engine/`** — FastAPI server on `127.0.0.1:8765` (`docslim/`) providing PyMuPDF + Windows built-in WinRT OCR, HWP/HWPX/Office parsing, and read-only local folder conversion & safe `.md` export.

## Quick Start

### 1. Web App (`web/`)

```bash
cd web
npm install
npm run dev
```

Run tests and production build:

```bash
cd web
npx vitest run
npm run build
```

### 2. Local Engine (`local-engine/`)

```bat
cd local-engine
pip install -r requirements.txt
start-local.bat
```

`start-local.bat` generates a random session token (unless `DOCSLIM_TOKEN` is already set), starts `uvicorn docslim.server:app --host 127.0.0.1 --port 8765`, and opens the web app with `#token=<TOKEN>` for automatic pairing.

Run backend tests:

```bash
cd local-engine
python -m pytest -v
```

## Security Model

- **Localhost-only binding**: Binds exclusively to `127.0.0.1:8765`.
- **Strict CORS + Private Network Access (PNA)**: Never uses `Access-Control-Allow-Origin: *`. Allows `https://slkamg0-ai.github.io`, `http://localhost:*`, `http://127.0.0.1:*`, and optional `DOCSLIM_ALLOWED_ORIGINS`, returning `Access-Control-Allow-Private-Network: true` only for allowed origins.
- **Session Token Auth**: Filesystem endpoints (`/api/convert/folder`, `/api/save`, `/api/pick-folder` and aliases) require a valid `X-DocSlim-Token` header and return `401` on missing/invalid tokens.
- **Non-destructive**: Source files are read strictly read-only; outputs are written as `.md` files to the chosen output directory without modifying originals.
