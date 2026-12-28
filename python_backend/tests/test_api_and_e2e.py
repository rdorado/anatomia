"""HTTP API error-handling, security, CORS, and end-to-end backend workflow tests."""

from __future__ import annotations

import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from python_backend.server import AnatomiaHTTPServer, MAX_BODY_BYTES, build_default_router
from python_backend.services.preset_service import PresetService
from python_backend.models.loader import ModelLoader

ROOT = Path(__file__).resolve().parent.parent.parent
MODELS_DIR = ROOT / "data" / "models"


class ApiSecurityAndE2ETests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = tempfile.TemporaryDirectory()
        router = build_default_router(cls.tmp.name, MODELS_DIR)
        cls.server = AnatomiaHTTPServer(("127.0.0.1", 0), router)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(
            target=cls.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.tmp.cleanup()

    def _raw_req(
        self,
        method: str,
        path: str,
        body_bytes: Optional[bytes] = None,
        headers: Optional[Dict[str, str]] = None,
    ) -> Tuple[int, Dict[str, str], Dict[str, Any]]:
        url = f"http://127.0.0.1:{self.port}{path}"
        req_headers = {"Content-Type": "application/json"}
        if headers:
            req_headers.update(headers)
        req = urllib.request.Request(url, data=body_bytes, method=method, headers=req_headers)
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                raw = resp.read()
                payload = json.loads(raw.decode("utf-8")) if raw else {}
                return resp.status, dict(resp.headers.items()), payload
        except urllib.error.HTTPError as err:
            raw = err.read()
            payload = json.loads(raw.decode("utf-8")) if raw else {}
            return err.code, dict(err.headers.items()), payload

    def test_invalid_requests_and_security_boundaries(self) -> None:
        # Unknown route
        st, _, _ = self._raw_req("GET", "/api/does-not-exist")
        self.assertEqual(st, 404)

        # Path traversal & invalid model IDs
        for bad_path in (
            "/api/models/%2e%2e",
            "/api/models/bad!id",
            "/api/models/human/presets/..%2fsecret",
        ):
            st, _, _ = self._raw_req("GET" if "presets" not in bad_path else "DELETE", bad_path)
            self.assertEqual(st, 400, bad_path)

        # Invalid JSON body
        st, _, _ = self._raw_req("POST", "/api/models/human/generate", b"{broken json")
        self.assertEqual(st, 400)

        # Non-object JSON body
        st, _, _ = self._raw_req("POST", "/api/models/human/generate", b"[1, 2, 3]")
        self.assertEqual(st, 400)

        # Oversized body (> 2 MiB) via Content-Length header avoids urllib sendall BrokenPipe race
        import http.client

        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.putrequest("POST", "/api/models/human/generate")
        conn.putheader("Content-Type", "application/json")
        conn.putheader("Content-Length", str(MAX_BODY_BYTES + 16))
        conn.endheaders()
        resp = conn.getresponse()
        st = resp.status
        resp.read()
        conn.close()
        self.assertEqual(st, 413)

        # Missing preset name
        st, _, _ = self._raw_req("POST", "/api/models/human/presets", json.dumps({"name": "  "}).encode("utf-8"))
        self.assertEqual(st, 400)

        # Deleting missing preset
        st, _, _ = self._raw_req("DELETE", "/api/models/human/presets/nonexistent-preset-123")
        self.assertEqual(st, 404)

        # CORS preflight allows localhost and Electron null origin, rejects external origin
        st, hdrs, _ = self._raw_req("OPTIONS", "/api/health", headers={"Origin": "http://localhost:3000"})
        self.assertEqual(st, 204)
        self.assertEqual(hdrs.get("Access-Control-Allow-Origin"), "http://localhost:3000")

        st, hdrs, _ = self._raw_req("OPTIONS", "/api/health", headers={"Origin": "null"})
        self.assertEqual(st, 204)
        self.assertEqual(hdrs.get("Access-Control-Allow-Origin"), "null")

        st, _, _ = self._raw_req("OPTIONS", "/api/health", headers={"Origin": "https://evil.example"})
        self.assertEqual(st, 403)

    def test_end_to_end_character_workflow(self) -> None:
        st, _, health = self._raw_req("GET", "/api/health")
        self.assertEqual(st, 200)
        self.assertIn("human", health["models"])

        st, _, detail = self._raw_req("GET", "/api/models/human")
        self.assertEqual(st, 200)
        self.assertEqual(detail["modelId"], "human")

        custom_vals = {"gender": -0.6, "earPoint": 0.75, "waistWidth": -0.25}
        st, _, gen = self._raw_req(
            "POST",
            "/api/models/human/generate",
            json.dumps({"values": custom_vals, "resolution": "low", "includeBody": True}).encode("utf-8"),
        )
        self.assertEqual(st, 200)
        self.assertIn("components", gen)
        self.assertIn("head", gen["components"])
        self.assertIn("body", gen["components"])

        st, _, created = self._raw_req(
            "POST",
            "/api/models/human/presets",
            json.dumps({"name": "E2E Character", "values": custom_vals}).encode("utf-8"),
        )
        self.assertEqual(st, 201)
        pid = created["preset"]["id"]

        # Verify persisted on disk by reading with a brand-new PresetService instance
        reloaded = PresetService(self.tmp.name).list_presets(
            ModelLoader(MODELS_DIR).load("human"), include_built_in=False
        )
        self.assertTrue(any(p["id"] == pid for p in reloaded))

        st, _, exp = self._raw_req(
            "POST",
            "/api/models/human/export/obj",
            json.dumps(
                {"values": custom_vals, "resolution": "low", "includeBody": True, "includeMtl": True, "filename": "e2e.obj"}
            ).encode("utf-8"),
        )
        self.assertEqual(st, 200)
        self.assertIn("o Head_Neck", exp["objContent"])
        self.assertIn("o Torso", exp["objContent"])
        self.assertIn("newmtl Skin_Sculpt", exp["mtlContent"])

        st, _, deleted = self._raw_req("DELETE", f"/api/models/human/presets/{pid}")
        self.assertEqual(st, 200)
        self.assertTrue(deleted["deleted"])

    def test_unknown_model_404_internal_error_500_and_preset_validation(self) -> None:
        # Unknown model on GET endpoints returns 404 with consistent JSON error
        for path in (
            "/api/models/unknown-model",
            "/api/models/unknown-model/parameters",
            "/api/models/unknown-model/components",
            "/api/models/unknown-model/capabilities",
            "/api/models/unknown-model/presets",
        ):
            st, _, payload = self._raw_req("GET", path)
            self.assertEqual(st, 404, path)
            self.assertIn("error", payload, path)
            self.assertIn("unknown-model", payload["error"], path)

        # Unknown model on POST endpoints returns 404 with consistent JSON error
        for path in (
            "/api/models/unknown-model/generate",
            "/api/models/unknown-model/randomize",
            "/api/models/unknown-model/stats",
            "/api/models/unknown-model/export/obj",
            "/api/models/unknown-model/presets",
        ):
            st, _, payload = self._raw_req("POST", path, json.dumps({"name": "X"}).encode("utf-8"))
            self.assertEqual(st, 404, path)
            self.assertIn("error", payload, path)
            self.assertIn("unknown-model", payload["error"], path)

        # Genuine internal KeyError on existing model MUST return HTTP 500, not 404 or 400
        router = self.server.router
        orig_detail = router.models.get_model_detail
        orig_get_model = router.models.get_model
        try:
            def boom_detail(_model_id: str) -> Dict[str, Any]:
                raise KeyError("unexpected_internal_key")

            def boom_model(_model_id: str) -> Any:
                raise KeyError("unexpected_internal_key")

            router.models.get_model_detail = boom_detail  # type: ignore[method-assign]
            st, _, payload = self._raw_req("GET", "/api/models/human")
            self.assertEqual(st, 500)
            self.assertIn("error", payload)

            router.models.get_model = boom_model  # type: ignore[method-assign]
            st, _, payload = self._raw_req(
                "POST", "/api/models/human/generate", json.dumps({"resolution": "low"}).encode("utf-8")
            )
            self.assertEqual(st, 500)
            self.assertIn("error", payload)
        finally:
            router.models.get_model_detail = orig_detail  # type: ignore[method-assign]
            router.models.get_model = orig_get_model  # type: ignore[method-assign]

        # Preset creation rejects unknown parameters and invalid values with HTTP 400
        st, _, payload = self._raw_req(
            "POST",
            "/api/models/human/presets",
            json.dumps({"name": "Bad Unknown", "values": {"notARealParam": 0.5}}).encode("utf-8"),
        )
        self.assertEqual(st, 400)
        self.assertIn("notARealParam", payload["error"])

        st, _, payload = self._raw_req(
            "POST",
            "/api/models/human/presets",
            json.dumps({"name": "Bad Range", "values": {"gender": 99.0}}).encode("utf-8"),
        )
        self.assertEqual(st, 400)
        self.assertIn("gender", payload["error"])

    def test_client_disconnect_handled_gracefully(self) -> None:
        import io
        import socket
        from contextlib import redirect_stderr

        body = json.dumps({"resolution": "low"}).encode("utf-8")
        stderr_buf = io.StringIO()
        with redirect_stderr(stderr_buf):
            sock = socket.create_connection(("127.0.0.1", self.port), timeout=5)
            req = (
                f"POST /api/models/human/generate HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{self.port}\r\n"
                f"Content-Type: application/json\r\n"
                f"Content-Length: {len(body)}\r\n"
                f"Connection: close\r\n\r\n"
            ).encode("ascii") + body
            sock.sendall(req)
            # Abort connection immediately before reading the response
            sock.close()

            # Follow-up health check confirms server stayed healthy and thread finished cleanly
            st, _, health = self._raw_req("GET", "/api/health")
            self.assertEqual(st, 200)
            self.assertEqual(health["status"], "ok")

        err_text = stderr_buf.getvalue()
        self.assertNotIn("ConnectionAbortedError", err_text)
        self.assertNotIn("BrokenPipeError", err_text)
        self.assertNotIn("ConnectionResetError", err_text)


if __name__ == "__main__":
    unittest.main()
