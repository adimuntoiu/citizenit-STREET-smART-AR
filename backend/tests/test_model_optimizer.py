import json
import struct
import sys
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = BACKEND_DIR.parent
sys.path.insert(0, str(BACKEND_DIR))

from app.main import app, optimize_limiter
from app.model_optimizer import (
    ModelValidationError,
    optimize_glb_sandboxed,
    validate_glb_bytes,
)
from app.rate_limit import SlidingWindowRateLimiter


def make_minimal_glb() -> bytes:
    gltf = json.dumps({"asset": {"version": "2.0"}}).encode("utf-8")
    pad = (4 - (len(gltf) % 4)) % 4
    gltf_padded = gltf + (b" " * pad)
    total = 12 + 8 + len(gltf_padded)
    return (
        struct.pack("<4sII", b"glTF", 2, total)
        + struct.pack("<II", len(gltf_padded), 0x4E4F534A)
        + gltf_padded
    )


class ModelOptimizerTests(unittest.TestCase):
    def test_validate_rejects_empty_and_malformed(self):
        with self.assertRaises(ModelValidationError):
            validate_glb_bytes(b"")
        with self.assertRaises(ModelValidationError):
            validate_glb_bytes(b"not-a-glb-file-at-all")
        # Valid magic/version, corrupted total length
        bad = struct.pack("<4sII", b"glTF", 2, 99999) + b"{}"
        with self.assertRaises(ModelValidationError):
            validate_glb_bytes(bad)

    def test_validate_rejects_oversized(self):
        big = b"glTF" + b"\x00" * (2 * 1024 * 1024)
        with self.assertRaises(ModelValidationError):
            validate_glb_bytes(big, max_mb=1)

    def test_optimize_sandboxed_real_models(self):
        default_glb = (REPO_ROOT / "static" / "demo" / "models" / "default.glb").read_bytes()
        res_small = optimize_glb_sandboxed(default_glb)
        self.assertEqual(len(res_small["content_hash"]), 64)
        self.assertIn("tiny", res_small["variants"])
        self.assertIn("mid", res_small["variants"])
        self.assertIn("high", res_small["variants"])

        heavy_path = REPO_ROOT / "static" / "demo" / "models" / "irlo2_single.glb"
        if heavy_path.is_file():
            heavy_bytes = heavy_path.read_bytes()
            res_heavy = optimize_glb_sandboxed(heavy_bytes)
            self.assertLess(res_heavy["variants"]["tiny"]["bytes"], len(heavy_bytes))
            self.assertLess(res_heavy["variants"]["mid"]["bytes"], len(heavy_bytes))

    def test_rate_limiter_blocks_excess(self):
        limiter = SlidingWindowRateLimiter(max_requests=2, window_seconds=60)
        self.assertTrue(limiter.check("client-1")[0])
        self.assertTrue(limiter.check("client-1")[0])
        allowed, retry = limiter.check("client-1")
        self.assertFalse(allowed)
        self.assertGreaterEqual(retry, 1)

    def test_fastapi_optimize_endpoint_validation(self):
        with optimize_limiter._lock:
            optimize_limiter._hits.clear()

        client = TestClient(app)

        # Reject non-.glb filename
        resp = client.post(
            "/api/models/optimize",
            files={"file": ("model.obj", b"v 0 0 0", "text/plain")},
        )
        self.assertEqual(resp.status_code, 400)

        # Reject malformed .glb without crashing
        resp = client.post(
            "/api/models/optimize",
            files={"file": ("bad.glb", b"corrupt data", "model/gltf-binary")},
        )
        self.assertEqual(resp.status_code, 400)

        # Valid minimal .glb succeeds
        resp = client.post(
            "/api/models/optimize",
            files={"file": ("valid.glb", make_minimal_glb(), "model/gltf-binary")},
        )
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["status"], "ready")
        self.assertIn("tiny", body["variants"])
        self.assertIn("mid", body["variants"])
        self.assertIn("high", body["variants"])


if __name__ == "__main__":
    unittest.main()
