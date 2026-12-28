import asyncio
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.config import settings
from app.routers.intelligence import router, service
from app.routers import discovery
from app.routers import contacts, gmail, investigations


@asynccontextmanager
async def lifespan(app):
    discovery.store.initialize()
    investigations.investigation().recover()
    gmail.protect_logs()
    tasks = [asyncio.create_task(discovery.scheduler()), asyncio.create_task(gmail.scheduler())]
    try:
        yield
    finally:
        for task in tasks:
            task.cancel()
        for task in tasks:
            with suppress(asyncio.CancelledError):
                await task


app = FastAPI(title="InternRadar Intelligence", version="1.0.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"^chrome-extension://[a-z]{32}$",
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
    allow_headers=["Content-Type"],
)
app.include_router(router)
app.include_router(discovery.router)
app.include_router(discovery.settings_router)
app.include_router(contacts.router)
app.include_router(investigations.router)
app.include_router(gmail.router)
app.include_router(gmail.callback)


@app.get("/health")
async def health():
    readiness = service.readiness()
    return {
        "status": "ok",
        "ai_configured": readiness["ai_configured"],
        "provider": readiness["provider"],
        "model": readiness["model"],
    }
