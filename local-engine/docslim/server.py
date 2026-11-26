"""Local FastAPI server for Doc-Slim with PNA/CORS security and session token auth."""

from __future__ import annotations

import asyncio
import base64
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

from .converter import IGNORED_DIR_NAMES, convert_bytes, convert_file_path, is_ignored_relpath
from .ir import ConvertOptions, DEFAULT_CONVERT_OPTIONS
from .ocr import is_winrt_ocr_available
from .parsers.hwp_parser import HWP_TO_HWPX_EXE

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
    return bool(HWP_TO_HWPX_EXE.is_file() or shutil.which("hwp.exe") or shutil.which("Hwp.exe") or shutil.which("hwp"))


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

    output_mode = raw.get("outputMode", raw.get("output_mode", DEFAULT_CONVERT_OPTIONS.output_mode))
    if output_mode not in ("smart", "all-md"):
        output_mode = DEFAULT_CONVERT_OPTIONS.output_mode

    existing_modern = raw.get(
        "existingModernAction",
        raw.get("existing_modern_action", DEFAULT_CONVERT_OPTIONS.existing_modern_action),
    )
    if existing_modern not in ("keep", "to-md"):
        existing_modern = DEFAULT_CONVERT_OPTIONS.existing_modern_action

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
        output_mode=output_mode,
        existing_modern_action=existing_modern,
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
        "outputExt": res.get("output_ext", ".md"),
    }
    if res.get("status_note"):
        out["statusNote"] = res["status_note"]
    if res.get("output_base64"):
        out["outputBase64"] = res["output_base64"]
    if res.get("passthrough"):
        out["passthrough"] = True
    return out


def _require_token(
    request: Request,
    x_docslim_token: str | None = Header(default=None, alias="X-DocSlim-Token"),
) -> None:
    expected: str = request.app.state.session_token
    if not x_docslim_token or not secrets.compare_digest(x_docslim_token.strip(), expected):
        raise HTTPException(status_code=401, detail="Invalid or missing X-DocSlim-Token")


def _safe_markdown_relpath(rel_path: str, output_ext: str = ".md") -> Path:
    if "\x00" in rel_path:
        raise HTTPException(status_code=400, detail=f"Invalid relativePath: {rel_path}")
    normalized = rel_path.replace("\\", "/").strip("/")
    parts = [p for p in normalized.split("/") if p and p != "."]
    if not parts or any(p == ".." or ":" in p or "\x00" in p for p in parts):
        raise HTTPException(status_code=400, detail=f"Invalid relativePath: {rel_path}")
    candidate = Path(*parts)
    if candidate.is_absolute() or candidate.drive:
        raise HTTPException(status_code=400, detail=f"Invalid relativePath: {rel_path}")
    ext = output_ext if output_ext.startswith(".") else f".{output_ext}"
    if ext not in (".md", ".xlsx", ".xlsm", ".hwpx"):
        ext = ".md"
    if candidate.suffix:
        return candidate.with_suffix(ext)
    return Path(f"{candidate.as_posix()}{ext}")


def _dedup_markdown_path(rel_md: Path, used_targets: set[str]) -> Path:
    """Return a unique relative .md path, appending _2, _3, ... before .md on collision."""
    posix = rel_md.as_posix()
    if posix.lower() not in used_targets:
        used_targets.add(posix.lower())
        return rel_md

    parent = rel_md.parent
    stem = rel_md.stem
    suffix = rel_md.suffix or ".md"
    idx = 2
    while True:
        candidate_name = f"{stem}_{idx}{suffix}"
        candidate = (parent / candidate_name) if str(parent) != "." else Path(candidate_name)
        cand_posix = candidate.as_posix()
        if cand_posix.lower() not in used_targets:
            used_targets.add(cand_posix.lower())
            return candidate
        idx += 1


async def _read_json_dict(request: Request) -> dict[str, Any]:
    try:
        payload = await request.json()
    except (json.JSONDecodeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"Invalid JSON body: {exc}") from exc
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="Request body must be a JSON object")
    return payload


def _convert_folder_sync(folder: Path, opts: ConvertOptions) -> list[dict[str, Any]]:
    converted: list[dict[str, Any]] = []
    folder_resolved = folder.resolve()

    for dirpath, dirnames, filenames in os.walk(folder_resolved, followlinks=False):
        dir_p = Path(dirpath)
        kept_dirs: list[str] = []
        for d in sorted(dirnames):
            if d in IGNORED_DIR_NAMES:
                continue
            cand_dir = dir_p / d
            if cand_dir.is_symlink():
                continue
            try:
                resolved_dir = cand_dir.resolve()
            except OSError:
                continue
            if folder_resolved not in resolved_dir.parents and resolved_dir != folder_resolved:
                continue
            kept_dirs.append(d)
        dirnames[:] = kept_dirs

        for fname in sorted(filenames):
            file_path = dir_p / fname
            if file_path.is_symlink():
                continue
            try:
                resolved_file = file_path.resolve()
            except OSError:
                continue
            if folder_resolved not in resolved_file.parents or not resolved_file.is_file():
                continue
            rel_path = resolved_file.relative_to(folder_resolved).as_posix()
            if is_ignored_relpath(rel_path):
                continue
            res = convert_file_path(resolved_file, rel_path, opts)
            converted.append(_to_client_result(res))

    return converted


def _save_local_sync(base_dir: Path, mode: str, items: list[dict[str, Any]]) -> list[str]:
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
        used_targets: set[str] = set()
        with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for item in items:
                out_ext = str(item.get("outputExt") or ".md")
                rel_out = _safe_markdown_relpath(str(item.get("relativePath") or "document.md"), out_ext)
                unique_out = _dedup_markdown_path(rel_out, used_targets)
                b64 = item.get("outputBase64")
                if isinstance(b64, str) and b64:
                    zf.writestr(unique_out.as_posix(), base64.b64decode(b64))
                else:
                    zf.writestr(unique_out.as_posix(), str(item.get("markdown") or ""))
        saved_paths.append(str(zip_path))
    elif mode == "flat":
        used_targets = set()
        for item in items:
            out_ext = str(item.get("outputExt") or ".md")
            rel_out = _safe_markdown_relpath(str(item.get("relativePath") or "document.md"), out_ext)
            unique_out = _dedup_markdown_path(Path(rel_out.name), used_targets)
            target = (base_dir / unique_out).resolve()
            if base_dir not in target.parents:
                raise HTTPException(status_code=400, detail="Unsafe output path")
            b64 = item.get("outputBase64")
            if isinstance(b64, str) and b64:
                target.write_bytes(base64.b64decode(b64))
            else:
                target.write_text(str(item.get("markdown") or ""), encoding="utf-8")
            saved_paths.append(str(target))
    else:
        # "tree" / "per-file"
        used_targets = set()
        for item in items:
            out_ext = str(item.get("outputExt") or ".md")
            rel_out = _safe_markdown_relpath(str(item.get("relativePath") or "document.md"), out_ext)
            unique_out = _dedup_markdown_path(rel_out, used_targets)
            target = (base_dir / unique_out).resolve()
            if base_dir not in target.parents and target != base_dir:
                raise HTTPException(status_code=400, detail="Unsafe output path")
            target.parent.mkdir(parents=True, exist_ok=True)
            b64 = item.get("outputBase64")
            if isinstance(b64, str) and b64:
                target.write_bytes(base64.b64decode(b64))
            else:
                target.write_text(str(item.get("markdown") or ""), encoding="utf-8")
            saved_paths.append(str(target))

    return saved_paths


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
                parsed_opts = json.loads(options)
            except (json.JSONDecodeError, ValueError) as exc:
                raise HTTPException(status_code=400, detail=f"Invalid options JSON: {exc}") from exc
            if not isinstance(parsed_opts, dict):
                raise HTTPException(status_code=400, detail="options must be a JSON object")
            raw_opts = parsed_opts

        opts = _parse_convert_options(raw_opts)
        filename = file.filename or "document.txt"
        data = await file.read()
        result = await asyncio.to_thread(convert_bytes, filename, data, opts, rel_path=relativePath or filename)
        return _to_client_result(result)

    app.post("/api/convert/upload")(_handle_convert_upload)
    app.post("/api/convert-upload")(_handle_convert_upload)

    async def _handle_convert_folder(
        request: Request,
        _: None = Depends(_require_token),
    ) -> dict[str, Any]:
        payload = await _read_json_dict(request)
        folder_raw = payload.get("path") or payload.get("folderPath")
        if not folder_raw or not isinstance(folder_raw, str):
            raise HTTPException(status_code=400, detail="Missing folder path")

        folder = Path(folder_raw).expanduser().resolve()
        if not folder.is_dir():
            raise HTTPException(status_code=400, detail=f"Folder not found: {folder}")

        raw_opts = payload.get("options")
        if raw_opts is not None and not isinstance(raw_opts, dict):
            raise HTTPException(status_code=400, detail="options must be a JSON object")

        opts = _parse_convert_options(raw_opts)
        converted = await asyncio.to_thread(_convert_folder_sync, folder, opts)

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
        payload = await _read_json_dict(request)
        dir_raw = payload.get("dir") or payload.get("outputDir")
        if not dir_raw or not isinstance(dir_raw, str):
            raise HTTPException(status_code=400, detail="Missing output directory")

        mode_raw = payload.get("mode")
        mode = (str(mode_raw) if mode_raw is not None else "tree").lower()
        if mode not in {"tree", "per-file", "flat", "bundle", "zip"}:
            raise HTTPException(status_code=400, detail=f"Unsupported save mode: {mode}")

        items = payload.get("items")
        if items is None:
            items = []
        if not isinstance(items, list) or not all(isinstance(it, dict) for it in items):
            raise HTTPException(status_code=400, detail="items must be a list of objects")

        base_dir = Path(dir_raw).expanduser().resolve()
        saved_paths = await asyncio.to_thread(_save_local_sync, base_dir, mode, items)

        return {"savedPaths": saved_paths}

    app.post("/api/save")(_handle_save_local)
    app.post("/api/save-local")(_handle_save_local)

    @app.post("/api/pick-folder")
    def pick_folder(_: None = Depends(_require_token)) -> dict[str, str | None]:
        picked = _pick_folder_native()
        return {"path": picked, "folderPath": picked}

    return app


app = create_app()
