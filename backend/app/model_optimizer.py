import hashlib
import json
import logging
import os
import resource
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path
from typing import Any

from .config import settings

logger = logging.getLogger(__name__)

GLB_MAGIC = b"glTF"
GLB_JSON_CHUNK = 0x4E4F534A
GLB_BIN_CHUNK = 0x004E4942

BACKEND_DIR = Path(__file__).resolve().parent.parent
OPTIMIZER_SCRIPT = BACKEND_DIR / "optimizer" / "optimize.mjs"
OPTIMIZER_NODE_MODULES = BACKEND_DIR / "optimizer" / "node_modules"
PYTHON_FALLBACK_SCRIPT = Path(__file__).resolve().parent / "python_glb_fallback.py"


class ModelValidationError(ValueError):
    """Raised when an uploaded .glb fails structural, size, or format checks."""


class ModelOptimizationError(RuntimeError):
    """Raised when the sandboxed optimizer fails or times out."""


def validate_glb_bytes(data: bytes, max_mb: int | None = None) -> dict[str, Any]:
    """Validates binary glTF 2.0 header, JSON chunk, and chunk bounds."""
    if not data:
        raise ModelValidationError("Uploaded 3D model is empty.")

    limit_mb = max_mb if max_mb is not None else settings.model_max_upload_mb
    max_bytes = limit_mb * 1024 * 1024
    if len(data) > max_bytes:
        raise ModelValidationError(
            f"3D model exceeds maximum upload limit of {limit_mb} MB."
        )

    if len(data) < 12:
        raise ModelValidationError("Invalid .glb: file is smaller than 12-byte header.")

    magic, version, total_length = struct.unpack_from("<4sII", data, 0)
    if magic != GLB_MAGIC:
        raise ModelValidationError("Invalid .glb: missing 'glTF' binary magic header.")
    if version != 2:
        raise ModelValidationError(f"Unsupported glTF binary version: {version}.")
    if total_length < 12 or total_length > len(data):
        raise ModelValidationError("Invalid .glb: header length does not match file size.")

    if len(data) < 20:
        raise ModelValidationError("Invalid .glb: missing JSON scene chunk.")

    json_len, json_type = struct.unpack_from("<II", data, 12)
    if json_type != GLB_JSON_CHUNK:
        raise ModelValidationError("Invalid .glb: first chunk is not JSON.")
    if 20 + json_len > total_length:
        raise ModelValidationError("Invalid .glb: JSON chunk exceeds declared length.")

    try:
        gltf = json.loads(data[20 : 20 + json_len].decode("utf-8"))
    except Exception as exc:
        raise ModelValidationError(f"Invalid .glb: malformed JSON chunk ({exc}).") from exc

    if not isinstance(gltf, dict) or "asset" not in gltf:
        raise ModelValidationError("Invalid .glb: missing required glTF 'asset' metadata.")

    bin_offset = 20 + json_len
    if bin_offset < total_length:
        if bin_offset + 8 > total_length:
            raise ModelValidationError("Invalid .glb: truncated binary chunk header.")
        bin_len, bin_type = struct.unpack_from("<II", data, bin_offset)
        if bin_type != GLB_BIN_CHUNK or bin_offset + 8 + bin_len > total_length:
            raise ModelValidationError("Invalid .glb: invalid or truncated binary chunk.")

    accessors = gltf.get("accessors", [])
    meshes = gltf.get("meshes", [])
    triangles = 0
    for mesh in meshes:
        for prim in mesh.get("primitives", []):
            idx = prim.get("indices")
            if idx is not None and 0 <= idx < len(accessors):
                triangles += accessors[idx].get("count", 0) // 3
            else:
                pos = prim.get("attributes", {}).get("POSITION")
                if pos is not None and 0 <= pos < len(accessors):
                    triangles += accessors[pos].get("count", 0) // 3

    return {
        "sha256": hashlib.sha256(data).hexdigest(),
        "bytes": len(data),
        "triangles": triangles,
        "meshes": len(meshes),
    }


def _make_sandbox_preexec(cpu_limit_s: int, memory_limit_mb: int, fsize_mb: int = 256):
    def _preexec() -> None:
        os.setsid()
        resource.setrlimit(resource.RLIMIT_CPU, (cpu_limit_s, cpu_limit_s))
        mem_bytes = memory_limit_mb * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_DATA, (mem_bytes, mem_bytes))
        fsize_bytes = fsize_mb * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_FSIZE, (fsize_bytes, fsize_bytes))

    return _preexec


def _node_optimizer_available() -> bool:
    return (
        shutil.which("node") is not None
        and OPTIMIZER_SCRIPT.is_file()
        and OPTIMIZER_NODE_MODULES.is_dir()
    )


def optimize_glb_sandboxed(
    data: bytes,
    max_mb: int | None = None,
    cpu_limit_s: int | None = None,
    memory_limit_mb: int | None = None,
    timeout_s: int | None = None,
) -> dict[str, Any]:
    """Validates a GLB upload and generates content-hashed LOD variants in an isolated subprocess."""
    meta = validate_glb_bytes(data, max_mb=max_mb)
    content_hash = meta["sha256"]
    hash_prefix = content_hash[:16]

    cpu = cpu_limit_s if cpu_limit_s is not None else settings.optimizer_cpu_limit_s
    mem = memory_limit_mb if memory_limit_mb is not None else settings.optimizer_memory_limit_mb
    timeout = timeout_s if timeout_s is not None else settings.optimizer_timeout_s

    with tempfile.TemporaryDirectory(prefix="artizart_opt_") as tmpdir:
        tmp = Path(tmpdir)
        orig_name = f"{hash_prefix}_original.glb"
        orig_path = tmp / orig_name
        out_dir = tmp / "out"
        out_dir.mkdir()
        orig_path.write_bytes(data)

        if _node_optimizer_available():
            cmd = ["node", str(OPTIMIZER_SCRIPT), str(orig_path), str(out_dir), hash_prefix]
            engine = "gltf-transform-meshopt"
        else:
            cmd = [sys.executable, str(PYTHON_FALLBACK_SCRIPT), str(orig_path), str(out_dir), hash_prefix]
            engine = "python-fallback"

        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            cwd=str(BACKEND_DIR),
            preexec_fn=_make_sandbox_preexec(cpu, mem),
        )
        try:
            stdout, stderr = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired as exc:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
            raise ModelOptimizationError(f"Model optimization timed out after {timeout}s.") from exc

        if proc.returncode != 0:
            raise ModelOptimizationError(
                f"Model optimizer failed (exit {proc.returncode}): {(stderr or stdout).strip()[:300]}"
            )

        try:
            summary = json.loads(stdout.strip())
        except Exception as exc:
            raise ModelOptimizationError(f"Optimizer returned invalid JSON output: {exc}") from exc

        variants_with_bytes: dict[str, dict[str, Any]] = {}
        for tier, info in summary.get("variants", {}).items():
            variant_file = out_dir / info["filename"]
            variant_bytes = variant_file.read_bytes()
            variants_with_bytes[tier] = {
                "filename": info["filename"],
                "bytes": len(variant_bytes),
                "triangles": info.get("triangles", meta["triangles"]),
                "data": variant_bytes,
            }

        return {
            "content_hash": content_hash,
            "hash_prefix": hash_prefix,
            "engine": engine,
            "ktx2": bool(summary.get("ktx2", False)),
            "original": {
                "filename": orig_name,
                "bytes": meta["bytes"],
                "triangles": meta["triangles"],
                "data": data,
            },
            "variants": variants_with_bytes,
        }


def _supabase_headers(content_type: str = "application/json") -> dict[str, str]:
    key = settings.supabase_service_key.strip()
    headers = {"apikey": key, "Content-Type": content_type}
    if not key.startswith("sb_"):
        headers["Authorization"] = f"Bearer {key}"
    return headers


def persist_optimized_model_to_supabase(
    owner_id: str,
    result: dict[str, Any],
    artwork_id: str | None = None,
) -> dict[str, Any]:
    """Uploads original + LOD variants under content-hashed keys and records model_assets."""
    base_url = settings.supabase_url.rstrip("/")
    bucket = settings.supabase_models_bucket
    prefix = owner_id.strip("/") or "shared"

    uploaded_paths: dict[str, str] = {}

    def _upload_blob(filename: str, payload: bytes) -> str:
        storage_key = f"{prefix}/{filename}"
        dest_url = f"{base_url}/storage/v1/object/{bucket}/{storage_key}"
        headers = _supabase_headers("model/gltf-binary")
        headers["x-upsert"] = "true"
        headers["Cache-Control"] = "public, max-age=31536000, immutable"
        req = urllib.request.Request(dest_url, data=payload, headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=settings.supabase_timeout_s) as resp:
            if resp.status not in (200, 201):
                raise ModelOptimizationError(f"Storage upload failed ({resp.status})")
        return f"{base_url}/storage/v1/object/public/{bucket}/{storage_key}"

    orig = result["original"]
    uploaded_paths["original"] = _upload_blob(orig["filename"], orig["data"])

    for tier in ("tiny", "mid", "high"):
        if tier in result["variants"]:
            v = result["variants"][tier]
            uploaded_paths[tier] = _upload_blob(v["filename"], v["data"])

    tiny = result["variants"].get("tiny", {})
    mid = result["variants"].get("mid", {})
    high = result["variants"].get("high", {})

    row = {
        "artwork_id": artwork_id,
        "owner_id": owner_id,
        "content_hash": result["content_hash"],
        "status": "ready",
        "original_path": uploaded_paths["original"],
        "original_bytes": orig["bytes"],
        "tiny_path": uploaded_paths.get("tiny"),
        "tiny_bytes": tiny.get("bytes"),
        "tiny_triangles": tiny.get("triangles"),
        "mid_path": uploaded_paths.get("mid"),
        "mid_bytes": mid.get("bytes"),
        "mid_triangles": mid.get("triangles"),
        "high_path": uploaded_paths.get("high"),
        "high_bytes": high.get("bytes"),
        "high_triangles": high.get("triangles"),
        "ktx2_enabled": result["ktx2"],
    }

    headers = _supabase_headers("application/json")
    headers["Prefer"] = "return=representation"
    req = urllib.request.Request(
        f"{base_url}/rest/v1/model_assets",
        data=json.dumps(row).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    asset_id = None
    try:
        with urllib.request.urlopen(req, timeout=settings.supabase_timeout_s) as resp:
            created = json.loads(resp.read().decode("utf-8"))
            if isinstance(created, list) and created:
                asset_id = created[0].get("id")
    except Exception as exc:
        logger.warning("Failed to insert model_assets row: %s", exc)

    return {"asset_id": asset_id, "urls": uploaded_paths}
