"""Local FastAPI server for Doc-Slim with PNA/CORS security and session token auth."""

from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import subprocess
import zipfile
from pathlib import Path
from typing import Any

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Request, Response, UploadFile
from starlette.middleware.base import BaseHTTPMiddleware

from .converter import convert_bytes, convert_file_path, is_ignored_relpath
from .ir import ConvertOptions, DEFAULT_CONVERT_OPTIONS
from .ocr import is_winrt_ocr_available

_CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
_LOCALHOST_ORIGIN_RE = re.compile(r"^http://(localhost|127\.0\.0\.1)(:\d+)?$", re.IGNORECASE)
_DEFAULT_ALLOWED_ORIGINS = frozenset({"https://slkamg0-ai.github.io"})

_PICK_FOLDER_PS = r"""
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = 'Doc-Slim 폴더 선택'
$dialog.ShowNewFolderButton = $true
$result = $dialog.ShowDialog()
if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Out.Write($dialog.SelectedPath)
}
"""


def _is_hwp_exe_available() -> bool:
    return bool(shutil.which("hwp.exe") or shutil.which("Hwp.exe") or shutil.which("hwp"))


def _build_allowed_origins(extra: list[str] | None = None) -> set[str]:
    origins = set(_DEFAULT_ALLOWED_ORIGINS)
    env_raw = os.environ.get("DOCSLIM_ALLOWED_ORIGINS", "")
    for item in env_raw.split(","):
        cleaned = item.strip().rstrip("/")
        if cleaned:
            origins.add(cleaned)
    if extra:
        for item in extra:
            cleaned = item.strip().rstrip("/")
            if cleaned:
                origins.add(cleaned)
    return origins


def _is_origin_allowed(origin: str | None, allowed_origins: set[str]) -> bool:
    if not origin:
        return False
    normalized = origin.strip().rstrip("/")
    if normalized in allowed_origins:
        return True
    return bool(_LOCALHOST_ORIGIN_RE.match(normalized))


class _SecurityCorsPnaMiddleware(BaseHTTPMiddleware):
    """Strict CORS + Private Network Access (PNA) middleware without wildcard origins."""

    def __init__(self, app: Any, allowed_origins: set[str]) -> None:
        super().__init__(app)
        self._allowed_origins = allowed_origins

    async def dispatch(self, request: Request, call_next: Any) -> Response:
        origin = request.headers.get("origin")
        allowed = _is_origin_allowed(origin, self._allowed_origins)

        if request.method == "OPTIONS":
            headers: dict[str, str] = {"Vary": "Origin"}
            if allowed and origin:
                headers["Access-Control-Allow-Origin"] = origin
                headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
                headers["Access-Control-Allow-Headers"] = "Content-Type, X-DocSlim-Token"
                headers["Access-Control-Allow-Private-Network"] = "true"
                headers["Access-Control-Max-Age"] = "600"
            return Response(status_code=204, headers=headers)

        response = await call_next(request)
        response.headers["Vary"] = "Origin"
        if allowed and origin:
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Access-Control-Allow-Private-Network"] = "true"
        return response


def _parse_convert_options(raw: dict[str, Any] | None) -> ConvertOptions:
    if not raw or not isinstance(raw, dict):
        return DEFAULT_CONVERT_OPTIONS

    table_fmt = raw.get("tableFormat", raw.get("table_format", DEFAULT_CONVERT_OPTIONS.table_format))
    if table_fmt not in ("tsv", "markdown", "toon"):
        table_fmt = DEFAULT_CONVERT_OPTIONS.table_format

    return ConvertOptions(
        table_format=table_fmt,
        clean_pdf_noise=bool(raw.get("cleanPdfNoise", raw.get("clean_pdf_noise", DEFAULT_CONVERT_OPTIONS.clean_pdf_noise))),
        remove_empty_rows=bool(raw.get("removeEmptyRows", raw.get("remove_empty_rows", DEFAULT_CONVERT_OPTIONS.remove_empty_rows))),
        include_meta=bool(raw.get("includeMeta", raw.get("include_meta", DEFAULT_CONVERT_OPTIONS.include_meta))),
        include_hidden_sheets=bool(
            raw.get("includeHiddenSheets", raw.get("include_hidden_sheets", DEFAULT_CONVERT_OPTIONS.include_hidden_sheets))
        ),
        include_speaker_notes=bool(
            raw.get("includeSpeakerNotes", raw.get("include_speaker_notes", DEFAULT_CONVERT_OPTIONS.include_speaker_notes))
        ),
    )


def _to_client_result(res: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {
        "filename": res["filename"],
        "relativePath": res["relative_path"],
        "status": res["status"],
        "markdown": res["markdown"],
        "beforeTokens": res["before_tokens"],
        "afterTokens": res["after_tokens"],
        "reductionPct": res["reduction_pct"],
        "ocrPages": res.get("ocr_pages", 0),
    }
    if res.get("status_note"):
        out["statusNote"] = res["status_note"]
    return out


def _require_token(
    request: Request,
    x_docslim_token: str | None = Header(default=None, alias="X-DocSlim-Token"),
) -> None:
    expected: str = request.app.state.session_token
    if not x_docslim_token or not secrets.compare_digest(x_docslim_token.strip(), expected):
        raise HTTPException(status_code=401, detail="Invalid or missing X-DocSlim-Token")


def _safe_markdown_relpath(rel_path: str) -> Path:
    normalized = rel_path.replace("\\", "/").strip("/")
    parts = [p for p in normalized.split("/") if p and p != "."]
    if not parts or any(p == ".." for p in parts):
        raise HTTPException(status_code=400, detail=f"Invalid relativePath: {rel_path}")
    candidate = Path(*parts)
    if candidate.suffix:
        return candidate.with_suffix(".md")
    return Path(f"{candidate.as_posix()}.md")


def _pick_folder_native() -> str | None:
    if os.name == "nt":
        ps_exe = shutil.which("powershell") or shutil.which("pwsh")
        if ps_exe:
            try:
                proc = subprocess.run(
                    [ps_exe, "-NoProfile", "-NonInteractive", "-STA", "-Command", _PICK_FOLDER_PS],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=120,
                    creationflags=_CREATE_NO_WINDOW,
                )
                picked = proc.stdout.strip()
                if proc.returncode == 0 and picked:
                    return picked
            except Exception:
                pass
    try:
        import tkinter as tk
        from tkinter import filedialog

        root = tk.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        picked = filedialog.askdirectory()
        root.destroy()
        return picked or None
    except Exception:
        return None


def create_app(
    session_token: str | None = None,
    allowed_origins: list[str] | None = None,
) -> FastAPI:
    """Create and configure the Doc-Slim local FastAPI application."""
    app = FastAPI(title="Doc-Slim Local Engine", version="0.1.0")
    token = (session_token or os.environ.get("DOCSLIM_TOKEN", "")).strip() or secrets.token_urlsafe(24)
    app.state.session_token = token

    origins = _build_allowed_origins(allowed_origins)
    app.add_middleware(_SecurityCorsPnaMiddleware, allowed_origins=origins)

    @app.get("/api/health")
    def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "version": "0.1.0",
            "ocrAvailable": is_winrt_ocr_available(),
            "hwpExeAvailable": _is_hwp_exe_available(),
        }

    async def _handle_convert_upload(
        file: UploadFile = File(...),
        relativePath: str | None = Form(default=None),
        options: str | None = Form(default=None),
    ) -> dict[str, Any]:
        raw_opts: dict[str, Any] | None = None
        if options:
            try:
                raw_opts = json.loads(options)
            except json.JSONDecodeError as exc:
                raise HTTPException(status_code=400, detail=f"Invalid options JSON: {exc}") from exc

        opts = _parse_convert_options(raw_opts)
        filename = file.filename or "document.txt"
        data = await file.read()
        result = convert_bytes(filename, data, opts, rel_path=relativePath or filename)
        return _to_client_result(result)

    app.post("/api/convert/upload")(_handle_convert_upload)
    app.post("/api/convert-upload")(_handle_convert_upload)

    async def _handle_convert_folder(
        request: Request,
        _: None = Depends(_require_token),
    ) -> dict[str, Any]:
        payload = await request.json()
        folder_raw = payload.get("path") or payload.get("folderPath")
        if not folder_raw or not isinstance(folder_raw, str):
            raise HTTPException(status_code=400, detail="Missing folder path")

        folder = Path(folder_raw).expanduser().resolve()
        if not folder.is_dir():
            raise HTTPException(status_code=400, detail=f"Folder not found: {folder}")

        opts = _parse_convert_options(payload.get("options"))
        converted: list[dict[str, Any]] = []

        for file_path in sorted(folder.rglob("*")):
            if not file_path.is_file():
                continue
            rel_path = file_path.relative_to(folder).as_posix()
            if is_ignored_relpath(rel_path):
                continue
            res = convert_file_path(file_path, rel_path, opts)
            converted.append(_to_client_result(res))

        return {
            "folderPath": str(folder),
            "results": converted,
            "items": converted,
        }

    app.post("/api/convert/folder")(_handle_convert_folder)
    app.post("/api/convert-local-folder")(_handle_convert_folder)

    async def _handle_save_local(
        request: Request,
        _: None = Depends(_require_token),
    ) -> dict[str, Any]:
        payload = await request.json()
        dir_raw = payload.get("dir") or payload.get("outputDir")
        if not dir_raw or not isinstance(dir_raw, str):
            raise HTTPException(status_code=400, detail="Missing output directory")

        mode = str(payload.get("mode") or "tree").lower()
        items = payload.get("items") or []
        if not isinstance(items, list):
            raise HTTPException(status_code=400, detail="items must be a list")

        base_dir = Path(dir_raw).expanduser().resolve()
        base_dir.mkdir(parents=True, exist_ok=True)
        saved_paths: list[str] = []

        if mode == "bundle":
            bundle_path = base_dir / "_AI_BUNDLE.md"
            parts: list[str] = []
            for item in items:
                rel = str(item.get("relativePath") or "document")
                md = str(item.get("markdown") or "")
                parts.append(f"## {rel}\n\n{md}".rstrip())
            bundle_path.write_text("\n\n---\n\n".join(parts) + ("\n" if parts else ""), encoding="utf-8")
            saved_paths.append(str(bundle_path))
        elif mode == "zip":
            zip_path = base_dir / "doc-slim-bundle.zip"
            with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                for item in items:
                    rel_md = _safe_markdown_relpath(str(item.get("relativePath") or "document.md"))
                    zf.writestr(rel_md.as_posix(), str(item.get("markdown") or ""))
            saved_paths.append(str(zip_path))
        elif mode == "flat":
            used_names: dict[str, int] = {}
            for item in items:
                rel_md = _safe_markdown_relpath(str(item.get("relativePath") or "document.md"))
                stem = rel_md.stem
                count = used_names.get(stem, 0) + 1
                used_names[stem] = count
                out_name = f"{stem}.md" if count == 1 else f"{stem}_{count}.md"
                target = (base_dir / out_name).resolve()
                if base_dir not in target.parents:
                    raise HTTPException(status_code=400, detail="Unsafe output path")
                target.write_text(str(item.get("markdown") or ""), encoding="utf-8")
                saved_paths.append(str(target))
        else:
            # "tree" / "per-file"
            for item in items:
                rel_md = _safe_markdown_relpath(str(item.get("relativePath") or "document.md"))
                target = (base_dir / rel_md).resolve()
                if base_dir not in target.parents and target != base_dir:
                    raise HTTPException(status_code=400, detail="Unsafe output path")
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(str(item.get("markdown") or ""), encoding="utf-8")
                saved_paths.append(str(target))

        return {"savedPaths": saved_paths}

    app.post("/api/save")(_handle_save_local)
    app.post("/api/save-local")(_handle_save_local)

    @app.post("/api/pick-folder")
    def pick_folder(_: None = Depends(_require_token)) -> dict[str, str | None]:
        picked = _pick_folder_native()
        return {"path": picked, "folderPath": picked}

    return app


app = create_app()
