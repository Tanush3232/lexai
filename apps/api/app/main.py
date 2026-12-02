"""
LexAI FastAPI Application Entry Point
"""
from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.core.config import settings
from app.core.database import init_db, engine
from app.core.logging import setup_logging
from app.core.storage import init_storage
from app.core.vector_store import init_vector_store, close_vector_client
from app.core.graph_db import init_graph_db, close_graph_driver
from app.core.elasticsearch import init_elasticsearch, close_es_client

from app.api.v1 import (
    auth,
    folders,
    documents,
    chat,
    drafts,
    draft_sessions,     # ← Enterprise agentic drafting
    translations,
    audit,
    clauses,
    usage,
    acts,
    users,
    sharepoint,        # ← Legal Ticketing — SharePoint webhooks
    web_search,        # ← Web Search Feature
    tickets,
)



setup_logging()


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Initialize all connections on startup and clean up on shutdown."""
    import asyncio
    await init_db()
    await init_storage()
    # Non-blocking inits with 10s timeout — server starts even if these are slow
    for name, coro in [
        ("vector_store", init_vector_store()),
        ("elasticsearch", init_elasticsearch()),
        ("graph_db", asyncio.to_thread(init_graph_db)),
    ]:
        try:
            await asyncio.wait_for(coro, timeout=10)
        except Exception:
            pass
    yield
    await close_es_client()
    await close_vector_client()
    close_graph_driver()
    await engine.dispose()


app = FastAPI(
    title="LexAI — Legal Operations Platform",
    description="Production-grade legal AI powered by Gemini",
    version="1.0.0",
    lifespan=lifespan,
    docs_url="/api/docs",
    redoc_url="/api/redoc",
)

# CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.CORS_ORIGINS,
    allow_origin_regex=r".*",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Routers
app.include_router(auth.router, prefix="/api/v1/auth", tags=["auth"])
app.include_router(folders.router, prefix="/api/v1/folders", tags=["folders"])
app.include_router(documents.router, prefix="/api/v1/documents", tags=["documents"])
app.include_router(chat.router, prefix="/api/v1/chat", tags=["chat"])
app.include_router(clauses.router, prefix="/api/v1/clauses", tags=["clauses"])
app.include_router(drafts.router, prefix="/api/v1/drafts", tags=["drafts"])
app.include_router(draft_sessions.router, prefix="/api/v1/drafts", tags=["draft-sessions"])  # SSE agentic flow
app.include_router(translations.router, prefix="/api/v1/translations", tags=["translations"])
app.include_router(audit.router, prefix="/api/v1/audit", tags=["audit"])
app.include_router(usage.router, prefix="/api/v1/usage", tags=["usage"])
app.include_router(acts.router, prefix="/api/v1/acts", tags=["acts"])
app.include_router(users.router, prefix="/api/v1/users", tags=["users"])
app.include_router(tickets.router, prefix="/api/v1/tickets", tags=["tickets"])
# Legal Ticketing — SharePoint webhooks
app.include_router(sharepoint.router, prefix="/api/v1/sharepoint", tags=["sharepoint"])
# Web Search Feature
app.include_router(web_search.router, prefix="/api/v1/web-search", tags=["web-search"])

@app.get("/api/health")
async def health():
    return {"status": "ok", "service": "lexai-api"}
