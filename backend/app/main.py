from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.config import settings
from app.routers.intelligence import router, service


app = FastAPI(title="InternRadar Intelligence", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"^chrome-extension://[a-z]{32}$",
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
)
app.include_router(router)


@app.get("/health")
async def health():
    readiness = service.readiness()
    return {
        "status": "ok",
        "ai_configured": readiness["ai_configured"],
        "provider": readiness["provider"],
        "model": readiness["model"],
    }
