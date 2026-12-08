from pathlib import Path
from pydantic import AliasChoices, Field
from pydantic_settings import BaseSettings, SettingsConfigDict

BASE_DIR = Path(__file__).resolve().parent.parent


class Settings(BaseSettings):
    # Minimum RANSAC inliers (matching feature points) to accept a painting.
    min_inliers: int = 15
    # Lowe ratio test for feature matching (lower = stricter).
    ratio_test: float = 0.75
    # Camera frames are downscaled so the longest side is at most this many px.
    frame_max_side: int = 640
    # Reference images are downscaled to this longest side before indexing.
    reference_max_side: int = 800
    data_dir: Path = BASE_DIR / "data"

    # Supabase (optional). When URL + key are set, paintings are loaded from the
    # `paintings` table and the storage bucket; otherwise the local
    # data/paintings.json catalog is used. Local files are also the fallback
    # if Supabase is unreachable.
    supabase_url: str = Field(
        default="", validation_alias=AliasChoices("SUPABASE_URL", "PUBLIC_SUPABASE_URL")
    )
    # Accepts SUPABASE_SERVICE_ROLE_KEY, SUPABASE_SERVICE_KEY, SUPABASE_SECKEY or SUPABASE_KEY
    supabase_service_key: str = Field(
        default="",
        validation_alias=AliasChoices(
            "SUPABASE_SERVICE_ROLE_KEY",
            "SUPABASE_SERVICE_KEY",
            "SUPABASE_SECKEY",
            "SUPABASE_KEY",
        ),
    )
    supabase_bucket: str = "paintings"
    supabase_models_bucket: str = "models"
    supabase_table: str = "paintings"
    supabase_timeout_s: float = 10.0

    # Phase 2 upload & sandboxed model optimization limits
    model_max_upload_mb: int = 200
    frame_max_upload_mb: int = 10
    optimizer_cpu_limit_s: int = 120
    optimizer_memory_limit_mb: int = 2048
    optimizer_timeout_s: int = 180
    optimize_rate_limit_per_min: int = 10

    # Security: comma-separated list of allowed CORS origins (empty = same-origin only)
    # and whether to trust X-Forwarded-For (only enable behind a trusted reverse proxy).
    cors_allowed_origins: str = ""
    trust_proxy_headers: bool = False
    # Shared secret the SvelteKit proxy sends in `x-internal-token`; when set, the
    # backend rejects mutating requests without it.
    internal_api_token: str = ""

    model_config = SettingsConfigDict(
        env_file=[BASE_DIR / ".env", BASE_DIR.parent / ".env"],
        env_file_encoding="utf-8",
        extra="ignore",
    )

    @property
    def supabase_enabled(self) -> bool:
        return bool(self.supabase_url.strip() and self.supabase_service_key.strip())


settings = Settings()
