import hashlib
import json
import sqlite3
from pathlib import Path


class ResponseCache:
    def __init__(self, db_path: str) -> None:
        self.db_path = db_path
        Path(db_path).parent.mkdir(parents=True, exist_ok=True)
        with sqlite3.connect(db_path) as connection:
            connection.execute("""
                CREATE TABLE IF NOT EXISTS ai_cache (
                    cache_key TEXT PRIMARY KEY,
                    response_json TEXT NOT NULL,
                    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                )
            """)

    @staticmethod
    def key(normalized_input: dict, schema_version: str, prompt_version: str, model: str) -> str:
        payload = json.dumps(
            {"input": normalized_input, "schema_version": schema_version,
             "prompt_version": prompt_version, "model": model},
            sort_keys=True, ensure_ascii=False,
        )
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()

    def get(self, cache_key: str) -> dict | None:
        with sqlite3.connect(self.db_path) as connection:
            row = connection.execute(
                "SELECT response_json FROM ai_cache WHERE cache_key = ?", (cache_key,),
            ).fetchone()
        return json.loads(row[0]) if row else None

    def set(self, cache_key: str, response: dict) -> None:
        with sqlite3.connect(self.db_path) as connection:
            connection.execute(
                "INSERT OR REPLACE INTO ai_cache (cache_key, response_json) VALUES (?, ?)",
                (cache_key, json.dumps(response, ensure_ascii=False)),
            )
