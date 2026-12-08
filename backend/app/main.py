from contextlib import asynccontextmanager
import hmac
import logging
import re

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from .config import settings
from .model_optimizer import (
    ModelOptimizationError,
    ModelValidationError,
    optimize_glb_sandboxed,
    persist_optimized_model_to_supabase,
)
from .rate_limit import SlidingWindowRateLimiter
from .recognizer import detector

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)

optimize_limiter = SlidingWindowRateLimiter(settings.optimize_rate_limit_per_min, 60)
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)


def _client_ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded and settings.trust_proxy_headers:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


async def _read_upload_limited(upload: UploadFile, max_bytes: int, label: str) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await upload.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(
                status_code=413,
                detail=f"{label} exceeds maximum allowed size of {max_bytes // (1024 * 1024)} MB.",
            )
        chunks.append(chunk)
    return b"".join(chunks)


@asynccontextmanager
async def lifespan(app: FastAPI):
    detector.load()
    yield


app = FastAPI(title="Painting Detection API", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[o.strip() for o in settings.cors_allowed_origins.split(",") if o.strip()],
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type", "x-internal-token"],
)


@app.middleware("http")
async def require_internal_token(request: Request, call_next):
    expected = settings.internal_api_token
    if expected and request.method == "POST":
        supplied = request.headers.get("x-internal-token", "")
        if not hmac.compare_digest(supplied, expected):
            return JSONResponse(status_code=401, content={"detail": "Unauthorized"})
    return await call_next(request)


@app.get("/api/health")
def health():
    return {
        "status": "ok",
        "paintings": [r["id"] for r in detector.refs],
        "source": detector.source,
        "min_inliers": settings.min_inliers,
    }


@app.post("/api/recognize")
async def recognize(file: UploadFile = File(...)):
    if not file.content_type or not file.content_type.startswith("image/"):
        raise HTTPException(status_code=400, detail="Uploaded file must be an image")
    data = await _read_upload_limited(
        file, settings.frame_max_upload_mb * 1024 * 1024, "Camera frame"
    )
    if not data:
        raise HTTPException(status_code=400, detail="Empty image file")
    return detector.detect(data)


@app.post("/api/models/optimize")
async def optimize_model(
    request: Request,
    file: UploadFile = File(...),
    owner_id: str | None = Form(default=None),
    artwork_id: str | None = Form(default=None),
):
    allowed, retry_after = optimize_limiter.check(_client_ip(request))
    if not allowed:
        raise HTTPException(
            status_code=429,
            detail="Rate limit exceeded for model optimization.",
            headers={"Retry-After": str(retry_after)},
        )

    filename = (file.filename or "").lower()
    if filename and not filename.endswith(".glb"):
        raise HTTPException(status_code=400, detail="Only binary glTF (.glb) files are supported.")

    data = await _read_upload_limited(
        file, settings.model_max_upload_mb * 1024 * 1024, "3D model"
    )

    try:
        result = optimize_glb_sandboxed(data)
    except ModelValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ModelOptimizationError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    persisted = None
    if settings.supabase_enabled and owner_id and UUID_RE.match(owner_id):
        safe_artwork_id = artwork_id if artwork_id and UUID_RE.match(artwork_id) else None
        persisted = persist_optimized_model_to_supabase(
            owner_id=owner_id,
            result=result,
            artwork_id=safe_artwork_id,
        )

    variants_summary = {
        tier: {
            "filename": v["filename"],
            "bytes": v["bytes"],
            "triangles": v["triangles"],
            "url": persisted["urls"].get(tier) if persisted else None,
        }
        for tier, v in result["variants"].items()
    }

    return {
        "ok": True,
        "status": "ready",
        "content_hash": result["content_hash"],
        "engine": result["engine"],
        "ktx2": result["ktx2"],
        "asset_id": persisted["asset_id"] if persisted else None,
        "original": {
            "filename": result["original"]["filename"],
            "bytes": result["original"]["bytes"],
            "triangles": result["original"]["triangles"],
            "url": persisted["urls"].get("original") if persisted else None,
        },
        "variants": variants_summary,
    }
