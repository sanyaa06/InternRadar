import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parents[1] / ".env")


@dataclass(frozen=True)
class Settings:
    gemini_api_key: str = os.getenv("GEMINI_API_KEY", "")
    gemini_model: str = os.getenv("GEMINI_MODEL", "gemini-2.5-flash")
    host: str = os.getenv("INTERNRADAR_HOST", "127.0.0.1")
    port: int = int(os.getenv("INTERNRADAR_PORT", "8000"))
    cache_db: str = os.getenv("INTERNRADAR_CACHE_DB", ".internradar-cache.sqlite3")
    allowed_origins: tuple[str, ...] = ("chrome-extension://*",)


settings = Settings()
