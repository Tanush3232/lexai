"""
LLM Usage Tracker — wraps every LLM call and persists a cost/token record.

Never raises: tracking failures are swallowed silently so they can never
break the primary AI feature.
"""
from typing import Optional

from app.core.logging import get_logger

logger = get_logger("usage_tracker")

# Set to True once the table has been confirmed to exist this process lifetime.
_table_ready: bool = False

# ── Feature → Broad Category Mapping (no DB schema migration required) ────────
CATEGORY_ORDER = [
    "Translation",
    "Ingestion & OCR",
    "Chat & Document Q&A",
    "Contract Drafting",
    "Web Search",
    "Embeddings",
    "Other",
]

FEATURE_CATEGORY_MAP: dict[str, str] = {
    # Translation
    "language_detection": "Translation",
    "translation_block": "Translation",
    "translation_block_fallback": "Translation",
    "translation_table": "Translation",
    "translation_table_fallback": "Translation",
    "translation_metadata": "Translation",
    "translation_validation": "Translation",
    # Ingestion & OCR
    "doc_text_extraction": "Ingestion & OCR",
    "gemini_ocr_structured": "Ingestion & OCR",
    "act_ocr": "Ingestion & OCR",
    "metadata_extraction": "Ingestion & OCR",
    "doc_tree_build": "Ingestion & OCR",
    "doc_intelligence": "Ingestion & OCR",
    # Chat & Document Q&A
    "agent_think": "Chat & Document Q&A",
    "agent_synthesis": "Chat & Document Q&A",
    "page_navigation": "Chat & Document Q&A",
    "page_synthesis": "Chat & Document Q&A",
    "vectorless_analysis": "Chat & Document Q&A",
    "query_improvement": "Chat & Document Q&A",
    "query_rewrite": "Chat & Document Q&A",
    "doc_rerank": "Chat & Document Q&A",
    "doc_analysis": "Chat & Document Q&A",
    "claim_extraction": "Chat & Document Q&A",
    "claim_verification": "Chat & Document Q&A",
    "field_extraction": "Chat & Document Q&A",
    "clause_comparison": "Chat & Document Q&A",
    # Contract Drafting
    "contract_draft": "Contract Drafting",
    "intent_analysis": "Contract Drafting",
    "source_ranking": "Contract Drafting",
    "block_assembly": "Contract Drafting",
    "query_planning": "Contract Drafting",
    "adversarial_red_team": "Contract Drafting",
    "auto_insert_fix": "Contract Drafting",
    "claude_text": "Contract Drafting",
    "claude_web_search": "Contract Drafting",
    # Web Search
    "web_search_fast": "Web Search",
    "web_search_plan": "Web Search",
    "web_search_pro": "Web Search",
    "web_search_deep_plan": "Web Search",
    "web_search_deep_pass1": "Web Search",
    "web_search_gap": "Web Search",
    "web_search_deep_pass2": "Web Search",
    "web_search_deep_synthesis": "Web Search",
    # Embeddings
    "embedding": "Embeddings",
}


def get_feature_category(feature_name: Optional[str]) -> str:
    """Resolve a raw feature_name to its broad product category."""
    fn = (feature_name or "").strip()
    if fn in FEATURE_CATEGORY_MAP:
        return FEATURE_CATEGORY_MAP[fn]
    low = fn.lower()
    if "translat" in low or "language" in low:
        return "Translation"
    if "ocr" in low or "ingest" in low or "tree" in low or "extract" in low:
        return "Ingestion & OCR"
    if "web_search" in low:
        return "Web Search"
    if "draft" in low or "red_team" in low or "block_assembly" in low:
        return "Contract Drafting"
    if "embed" in low:
        return "Embeddings"
    if "agent" in low or "chat" in low or "doc_" in low or "claim" in low or "clause" in low:
        return "Chat & Document Q&A"
    return "Other"


# ── Pricing tables (USD per 1 Million tokens) ───────────────────────────────
PRICING: dict[str, dict[str, float]] = {
    # Gemini 3.8 Flash (output rate applies to both answer + thinking tokens)
    "gemini-3.8-flash":                  {"input": 0.30,   "output": 2.50},
    "gemini-3-flash-preview":            {"input": 0.30,   "output": 2.50},
    # Gemini 2.5 Flash — paid Tier-1
    "gemini-2.5-flash":                  {"input": 0.30,   "output": 2.50},
    "gemini-2.5-flash-preview-04-17":    {"input": 0.30,   "output": 2.50},
    "gemini-2.5-flash-lite":             {"input": 0.10,   "output": 0.40},
    # Gemini Embeddings
    "gemini-embedding-2-preview":        {"input": 0.15,   "output": 0.00},
    "gemini-embedding-2":                {"input": 0.15,   "output": 0.00},
    "gemini-embedding-001":              {"input": 0.15,   "output": 0.00},
    # Gemini 1.x (legacy)
    "gemini-1.5-flash":                  {"input": 0.075,  "output": 0.30},
    "gemini-1.5-pro":                    {"input": 1.25,   "output": 5.00},
    # OpenAI (future)
    "gpt-4o":                            {"input": 2.50,   "output": 10.00},
    "gpt-4o-mini":                       {"input": 0.15,   "output": 0.60},
    # Claude (active + legacy)
    "claude-opus-4-5":                   {"input": 15.00,  "output": 75.00},
    "claude-sonnet-4-5":                 {"input": 3.00,   "output": 15.00},
    "claude-3-5-sonnet-20241022":        {"input": 3.00,   "output": 15.00},
    "claude-3-haiku-20240307":           {"input": 0.25,   "output": 1.25},
}

_PRO_25_TIER = {
    "threshold": 200_000,
    "short": {"input": 1.25,  "output": 10.00},
    "long":  {"input": 2.50,  "output": 15.00},
}

_PRO_31_TIER = {
    "threshold": 200_000,
    "short": {"input": 2.00,  "output": 12.00},
    "long":  {"input": 4.00,  "output": 18.00},
}

TIERED_PRICING: dict[str, dict] = {
    "gemini-2.5-pro":                _PRO_25_TIER,
    "gemini-2.5-pro-exp-03-25":      _PRO_25_TIER,
    "gemini-2.5-pro-preview-03-25":  _PRO_25_TIER,
    "gemini-3.1-pro-preview":        _PRO_31_TIER,
}


def normalise_model_name(raw: str) -> str:
    """Strip 'models/' prefix that the Gemini SDK may prepend."""
    return raw.removeprefix("models/").strip()


def get_provider(model: str) -> str:
    m = model.lower()
    if "gemini" in m:
        return "gemini"
    if "gpt" in m or "openai" in m:
        return "openai"
    if "claude" in m or "anthropic" in m:
        return "claude"
    return "unknown"


def _resolve_rates(model: str, input_tokens: int) -> dict[str, float]:
    """Return the applicable {input, output} rates (USD/1M) for a model + prompt size."""
    if model in TIERED_PRICING:
        tier_cfg = TIERED_PRICING[model]
        return tier_cfg["long"] if input_tokens > tier_cfg["threshold"] else tier_cfg["short"]
    return PRICING.get(model, {"input": 0.0, "output": 0.0})


def compute_cost(model: str, input_tokens: int, output_tokens: int) -> float:
    """Returns USD cost, rounded to 8 decimal places."""
    rates = _resolve_rates(model, input_tokens)
    cost = (input_tokens * rates["input"] + output_tokens * rates["output"]) / 1_000_000
    return round(cost, 8)


def get_cost_breakdown(model: str, input_tokens: int, output_tokens: int) -> dict:
    """Return a full cost breakdown dict mirroring the dashboard analytics format."""
    rates = _resolve_rates(model, input_tokens)
    input_cost = round(input_tokens * rates["input"] / 1_000_000, 8)
    output_cost = round(output_tokens * rates["output"] / 1_000_000, 8)
    total_cost = round(input_cost + output_cost, 8)

    if model in TIERED_PRICING:
        tier_cfg = TIERED_PRICING[model]
        if input_tokens > tier_cfg["threshold"]:
            tier_note = f"Prompt >200k tokens — long-context rate applied (${rates['input']}/1M in, ${rates['output']}/1M out)."
        else:
            tier_note = f"Prompt ≤200k tokens — standard rate applied (${rates['input']}/1M in, ${rates['output']}/1M out)."
    elif rates["input"] == 0.0 and rates["output"] == 0.0:
        tier_note = "Model not in pricing table — cost recorded as $0.00."
    else:
        tier_note = f"Flat rate: ${rates['input']}/1M input tokens, ${rates['output']}/1M output tokens (incl. thinking tokens)."

    return {
        "model": model,
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "total_tokens": input_tokens + output_tokens,
        "input_rate_per_1m": rates["input"],
        "output_rate_per_1m": rates["output"],
        "input_cost_usd": input_cost,
        "output_cost_usd": output_cost,
        "total_cost_usd": total_cost,
        "tier_note": tier_note,
    }


async def log_usage(
    model: str,
    feature_name: str,
    input_tokens: int,
    output_tokens: int,
    user_id: Optional[str] = None,
) -> None:
    """
    Persist one LLM usage record. Fire-and-forget from callers — never raises.
    Uses a scoped NullPool engine disposed in finally so Celery tasks never leak.
    """
    global _table_ready
    engine = None
    try:
        from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker
        from sqlalchemy.pool import NullPool
        from sqlmodel.ext.asyncio.session import AsyncSession

        from app.core.config import settings
        from app.models.llm_usage import LLMUsageLog

        model = normalise_model_name(model)
        total_tokens = input_tokens + output_tokens
        cost = compute_cost(model, input_tokens, output_tokens)
        provider = get_provider(model)

        record = LLMUsageLog(
            provider=provider,
            model=model,
            feature_name=feature_name,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            total_tokens=total_tokens,
            cost=cost,
            user_id=user_id,
        )

        engine = create_async_engine(
            settings.POSTGRES_URL,
            poolclass=NullPool,
            echo=False,
            connect_args={"command_timeout": 10},
        )
        if not _table_ready:
            async with engine.begin() as conn:
                await conn.run_sync(
                    lambda sync_conn: LLMUsageLog.__table__.create(sync_conn, checkfirst=True)
                )
            _table_ready = True

        Session = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)
        async with Session() as session:
            session.add(record)
            await session.commit()

        logger.debug(
            "usage_tracker.logged",
            model=model,
            feature=feature_name,
            tokens=total_tokens,
            cost_usd=cost,
        )

    except Exception as exc:
        logger.warning("usage_tracker.log_failed", error=str(exc))
    finally:
        if engine is not None:
            try:
                await engine.dispose()
            except Exception:
                pass
