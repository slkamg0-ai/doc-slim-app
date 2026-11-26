"""Tests for FastAPI local server, CORS/PNA security middleware, and token auth."""

from __future__ import annotations

import json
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
