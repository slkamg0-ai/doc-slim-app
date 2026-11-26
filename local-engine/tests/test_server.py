"""Tests for FastAPI local server, CORS/PNA security middleware, and token auth."""

from __future__ import annotations

import json
import zipfile
from pathlib import Path

from fastapi.testclient import TestClient

from docslim.server import create_app


def test_pna_and_cors_headers() -> None:
    app = create_app(session_token="test-token-123")
    client = TestClient(app)

    # Allowed GitHub Pages origin with Private Network Access preflight
    res = client.options(
        "/api/health",
        headers={
            "Origin": "https://slkamg0-ai.github.io",
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Private-Network": "true",
        },
    )
    assert res.status_code in (200, 204)
    assert res.headers.get("access-control-allow-origin") == "https://slkamg0-ai.github.io"
    assert res.headers.get("access-control-allow-origin") != "*"
    assert res.headers.get("access-control-allow-private-network") == "true"

    # Allowed localhost origin
    res_local = client.options(
        "/api/health",
        headers={
            "Origin": "http://localhost:5173",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Private-Network": "true",
        },
    )
    assert res_local.status_code in (200, 204)
    assert res_local.headers.get("access-control-allow-origin") == "http://localhost:5173"
    assert res_local.headers.get("access-control-allow-private-network") == "true"

    # Unknown origin must NOT receive Access-Control-Allow-Origin
    res_evil = client.options(
        "/api/health",
        headers={
            "Origin": "https://evil.example",
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Private-Network": "true",
        },
    )
    assert res_evil.headers.get("access-control-allow-origin") is None


def test_health_endpoint() -> None:
    app = create_app(session_token="test-token-123")
    client = TestClient(app)

    res = client.get("/api/health", headers={"Origin": "http://127.0.0.1:4173"})
    assert res.status_code == 200
    assert res.headers.get("access-control-allow-origin") == "http://127.0.0.1:4173"
    body = res.json()
    assert body["status"] == "ok"
    assert body["version"] == "0.1.0"
    assert isinstance(body["ocrAvailable"], bool)
    assert isinstance(body["hwpExeAvailable"], bool)


def test_filesystem_endpoints_require_token(tmp_path: Path) -> None:
    app = create_app(session_token="secret-token-xyz")
    client = TestClient(app)

    endpoints = [
        ("/api/convert/folder", {"path": str(tmp_path), "options": {}}),
        ("/api/convert-local-folder", {"folderPath": str(tmp_path), "options": {}}),
        ("/api/save", {"dir": str(tmp_path), "mode": "per-file", "items": []}),
        ("/api/save-local", {"outputDir": str(tmp_path), "mode": "tree", "items": []}),
        ("/api/pick-folder", {}),
    ]

    for url, payload in endpoints:
        # Missing token
        res_missing = client.post(url, json=payload)
        assert res_missing.status_code == 401, f"{url} without token returned {res_missing.status_code}"

        # Wrong token
        res_wrong = client.post(
            url,
            json=payload,
            headers={"X-DocSlim-Token": "wrong-token"},
        )
        assert res_wrong.status_code == 401, f"{url} with wrong token returned {res_wrong.status_code}"


def test_local_folder_convert_and_save_preserves_originals(tmp_path: Path) -> None:
    token = "valid-session-token"
    app = create_app(session_token=token)
    client = TestClient(app)

    input_dir = tmp_path / "docs"
    sub_dir = input_dir / "sub"
    sub_dir.mkdir(parents=True)

    txt_file = input_dir / "notes.txt"
    csv_file = sub_dir / "data.csv"
    lock_file = input_dir / "~$skip.txt"

    txt_original = "Hello Doc-Slim\nLine 2\n"
    csv_original = "name,score\nAlice,95\nBob,88\n"
    txt_file.write_text(txt_original, encoding="utf-8")
    csv_file.write_text(csv_original, encoding="utf-8")
    lock_file.write_text("temp lock", encoding="utf-8")

    # Convert via /api/convert/folder (localClient.ts endpoint)
    res = client.post(
        "/api/convert/folder",
        headers={"X-DocSlim-Token": token},
        json={
            "path": str(input_dir),
            "options": {
                "tableFormat": "tsv",
                "cleanPdfNoise": True,
                "removeEmptyRows": True,
                "includeMeta": False,
                "includeHiddenSheets": False,
                "includeSpeakerNotes": True,
            },
        },
    )
    assert res.status_code == 200
    data = res.json()
    results = data["results"]
    assert len(results) == 2
    rel_paths = {item["relativePath"] for item in results}
    assert rel_paths == {"notes.txt", "sub/data.csv"}
    for item in results:
        assert item["status"] == "ok"
        assert isinstance(item["beforeTokens"], int)
        assert isinstance(item["afterTokens"], int)
        assert isinstance(item["reductionPct"], (int, float))
        assert item["markdown"]

    # Save in tree / per-file mode
    out_tree = tmp_path / "docs_ai_slim_tree"
    save_items = [
        {"relativePath": item["relativePath"], "markdown": item["markdown"]}
        for item in results
    ]
    res_tree = client.post(
        "/api/save",
        headers={"X-DocSlim-Token": token},
        json={"dir": str(out_tree), "mode": "per-file", "items": save_items},
    )
    assert res_tree.status_code == 200
    saved_tree = res_tree.json()["savedPaths"]
    assert len(saved_tree) == 2
    assert (out_tree / "notes.md").is_file()
    assert (out_tree / "sub" / "data.md").is_file()

    # Save in flat mode via /api/save-local
    out_flat = tmp_path / "docs_ai_slim_flat"
    res_flat = client.post(
        "/api/save-local",
        headers={"X-DocSlim-Token": token},
        json={"outputDir": str(out_flat), "mode": "flat", "items": save_items},
    )
    assert res_flat.status_code == 200
    assert (out_flat / "notes.md").is_file()
    assert (out_flat / "data.md").is_file()

    # Verify original files remain completely untouched
    assert txt_file.read_text(encoding="utf-8") == txt_original
    assert csv_file.read_text(encoding="utf-8") == csv_original
    assert lock_file.read_text(encoding="utf-8") == "temp lock"


def test_convert_upload_endpoint() -> None:
    app = create_app(session_token="upload-token")
    client = TestClient(app)

    csv_bytes = b"col1,col2\nval1,val2\n"
    opts = {
        "tableFormat": "tsv",
        "cleanPdfNoise": True,
        "removeEmptyRows": True,
        "includeMeta": False,
        "includeHiddenSheets": False,
        "includeSpeakerNotes": True,
    }
    res = client.post(
        "/api/convert/upload",
        files={"file": ("sample.csv", csv_bytes, "text/csv")},
        data={
            "relativePath": "folder/sample.csv",
            "options": json.dumps(opts),
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert body["filename"] == "sample.csv"
    assert body["relativePath"] == "folder/sample.csv"
    assert body["status"] == "ok"
    assert "col1\tcol2" in body["markdown"]
    assert body["beforeTokens"] >= 0
    assert body["afterTokens"] >= 0


def test_malformed_json_and_schema_validation_return_400(tmp_path: Path) -> None:
    token = "valid-token"
    app = create_app(session_token=token)
    client = TestClient(app)
    headers = {"X-DocSlim-Token": token, "Content-Type": "application/json"}

    # Malformed JSON on /api/convert/folder
    res_bad_json_folder = client.post("/api/convert/folder", headers=headers, content=b"{not-json")
    assert res_bad_json_folder.status_code == 400

    # Non-dict JSON body on /api/save
    res_list_body = client.post("/api/save", headers=headers, content=b"[]")
    assert res_list_body.status_code == 400

    # Unknown save mode on /api/save
    res_bad_mode = client.post(
        "/api/save",
        headers={"X-DocSlim-Token": token},
        json={"dir": str(tmp_path), "mode": "unknown-mode", "items": []},
    )
    assert res_bad_mode.status_code == 400

    # Non-dict items element on /api/save
    res_bad_items = client.post(
        "/api/save",
        headers={"X-DocSlim-Token": token},
        json={"dir": str(tmp_path), "mode": "tree", "items": ["not-a-dict"]},
    )
    assert res_bad_items.status_code == 400

    # Non-dict options on /api/convert/upload
    res_bad_upload_opts = client.post(
        "/api/convert/upload",
        files={"file": ("a.txt", b"hello", "text/plain")},
        data={"options": "[]"},
    )
    assert res_bad_upload_opts.status_code == 400


def test_save_rejects_traversal_and_windows_drive_paths(tmp_path: Path) -> None:
    token = "valid-token"
    app = create_app(session_token=token)
    client = TestClient(app)

    for bad_rel in ("../secret.txt", "sub/../../escape.txt", "C:foo.txt", "docs/file:ads.txt"):
        res = client.post(
            "/api/save",
            headers={"X-DocSlim-Token": token},
            json={
                "dir": str(tmp_path / "out"),
                "mode": "tree",
                "items": [{"relativePath": bad_rel, "markdown": "bad"}],
            },
        )
        assert res.status_code == 400, f"Expected 400 for {bad_rel}, got {res.status_code}"


def test_save_dedups_same_stem_collisions_in_tree_and_zip(tmp_path: Path) -> None:
    token = "valid-token"
    app = create_app(session_token=token)
    client = TestClient(app)

    items = [
        {"relativePath": "docs/report.pdf", "markdown": "PDF content"},
        {"relativePath": "docs/report.docx", "markdown": "DOCX content"},
    ]

    # Tree mode
    out_tree = tmp_path / "out_tree"
    res_tree = client.post(
        "/api/save",
        headers={"X-DocSlim-Token": token},
        json={"dir": str(out_tree), "mode": "tree", "items": items},
    )
    assert res_tree.status_code == 200
    assert (out_tree / "docs" / "report.md").read_text(encoding="utf-8") == "PDF content"
    assert (out_tree / "docs" / "report_2.md").read_text(encoding="utf-8") == "DOCX content"

    # Zip mode
    out_zip_dir = tmp_path / "out_zip"
    res_zip = client.post(
        "/api/save",
        headers={"X-DocSlim-Token": token},
        json={"dir": str(out_zip_dir), "mode": "zip", "items": items},
    )
    assert res_zip.status_code == 200
    zip_path = out_zip_dir / "doc-slim-bundle.zip"
    assert zip_path.is_file()
    with zipfile.ZipFile(zip_path, "r") as zf:
        names = set(zf.namelist())
        assert names == {"docs/report.md", "docs/report_2.md"}
        assert zf.read("docs/report.md").decode("utf-8") == "PDF content"
        assert zf.read("docs/report_2.md").decode("utf-8") == "DOCX content"


def test_convert_folder_prunes_ignored_directories(tmp_path: Path) -> None:
    token = "valid-token"
    app = create_app(session_token=token)
    client = TestClient(app)

    input_dir = tmp_path / "proj"
    (input_dir / ".git").mkdir(parents=True)
    (input_dir / "node_modules" / "pkg").mkdir(parents=True)
    (input_dir / "src").mkdir(parents=True)

    (input_dir / ".git" / "config.txt").write_text("git", encoding="utf-8")
    (input_dir / "node_modules" / "pkg" / "readme.txt").write_text("nm", encoding="utf-8")
    (input_dir / "src" / "main.txt").write_text("hello", encoding="utf-8")

    res = client.post(
        "/api/convert/folder",
        headers={"X-DocSlim-Token": token},
        json={"path": str(input_dir)},
    )
    assert res.status_code == 200
    rel_paths = [r["relativePath"] for r in res.json()["results"]]
    assert rel_paths == ["src/main.txt"]


def test_smart_mode_keeps_existing_xlsx_and_saves_binary(tmp_path: Path) -> None:
    import base64

    token = "valid-token"
    app = create_app(session_token=token)
    client = TestClient(app)

    fake_xlsx = b"PK\x03\x04fake-xlsx-content"
    res = client.post(
        "/api/convert/upload",
        files={"file": ("budget.xlsx", fake_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        data={"options": json.dumps({"outputMode": "smart", "existingModernAction": "keep"})},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "ok"
    assert body["outputExt"] == ".xlsx"
    assert body["passthrough"] is True
    assert base64.b64decode(body["outputBase64"]) == fake_xlsx

    out_dir = tmp_path / "smart_out"
    save_res = client.post(
        "/api/save",
        headers={"X-DocSlim-Token": token},
        json={
            "dir": str(out_dir),
            "mode": "tree",
            "items": [
                {
                    "relativePath": "sub/budget.xlsx",
                    "markdown": body["markdown"],
                    "outputExt": body["outputExt"],
                    "outputBase64": body["outputBase64"],
                }
            ],
        },
    )
    assert save_res.status_code == 200
    assert (out_dir / "sub" / "budget.xlsx").read_bytes() == fake_xlsx
