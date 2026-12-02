"""
LLM Usage Analytics — ops_admin-only REST endpoints.
Supports date-wise, category, feature, model, and provider filtering.
"""
from datetime import datetime, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import desc, func, select as sa_select
from sqlmodel.ext.asyncio.session import AsyncSession

from app.core.auth import get_current_user
from app.core.database import get_session
from app.models.llm_usage import LLMUsageLog
from app.models.user import User
from app.services.usage_tracker import (
    CATEGORY_ORDER,
    compute_cost,
    get_cost_breakdown,
    get_feature_category,
)

router = APIRouter()


async def require_ops_admin(current_user: User = Depends(get_current_user)) -> User:
    if current_user.role != "ops_admin":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Ops admin access required")
    return current_user


def _parse_date_bound(val: Optional[str], is_end: bool = False) -> Optional[datetime]:
    """Parse YYYY-MM-DD or ISO datetime string; end dates extend to end of day (< next day)."""
    if not val or not val.strip():
        return None
    raw = val.strip()
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00")).replace(tzinfo=None)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=f"Invalid date format: {val!r}") from exc
    if is_end and len(raw) == 10:
        return dt + timedelta(days=1)
    return dt


def _apply_filters(
    stmt,
    *,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
    category: Optional[str] = None,
    feature_name: Optional[str] = None,
    model: Optional[str] = None,
    provider: Optional[str] = None,
    known_features: Optional[list[str]] = None,
):
    start_dt = _parse_date_bound(start_date, is_end=False)
    end_dt = _parse_date_bound(end_date, is_end=True)

    if start_dt is not None:
        stmt = stmt.where(LLMUsageLog.created_at >= start_dt)
    if end_dt is not None:
        stmt = stmt.where(LLMUsageLog.created_at < end_dt)
    if feature_name:
        stmt = stmt.where(LLMUsageLog.feature_name == feature_name)
    if model:
        stmt = stmt.where(LLMUsageLog.model == model)
    if provider:
        stmt = stmt.where(LLMUsageLog.provider == provider)
    if category:
        if known_features is not None:
            matching = [f for f in known_features if get_feature_category(f) == category]
            if not matching:
                # Force empty result cleanly
                stmt = stmt.where(LLMUsageLog.feature_name == "__no_match__")
            else:
                stmt = stmt.where(LLMUsageLog.feature_name.in_(matching))
    return stmt


async def _get_distinct_features(session: AsyncSession) -> list[str]:
    res = await session.execute(sa_select(LLMUsageLog.feature_name).distinct())
    return [r[0] for r in res.all() if r[0]]


@router.get("/filters")
async def get_filter_options(
    session: AsyncSession = Depends(get_session),
    _: User = Depends(require_ops_admin),
):
    """Return distinct models, features, providers, and categories available in logs."""
    models_res = await session.execute(sa_select(LLMUsageLog.model).distinct().order_by(LLMUsageLog.model))
    providers_res = await session.execute(sa_select(LLMUsageLog.provider).distinct().order_by(LLMUsageLog.provider))
    features = sorted(await _get_distinct_features(session))
    categories_present = {get_feature_category(f) for f in features}
    categories = [c for c in CATEGORY_ORDER if c in categories_present] or CATEGORY_ORDER[:-1]
    return {
        "categories": categories,
        "models": [r[0] for r in models_res.all() if r[0]],
        "providers": [r[0] for r in providers_res.all() if r[0]],
        "features": [{"feature_name": f, "category": get_feature_category(f)} for f in features],
    }


@router.get("/summary")
async def get_summary(
    start_date: Optional[str] = Query(None),
    end_date: Optional[str] = Query(None),
    category: Optional[str] = Query(None),
    feature_name: Optional[str] = Query(None),
    model: Optional[str] = Query(None),
    provider: Optional[str] = Query(None),
    session: AsyncSession = Depends(get_session),
    _: User = Depends(require_ops_admin),
):
    """Overall totals: calls, tokens, cost (filterable by date/category/feature/model)."""
    known_features = await _get_distinct_features(session) if category else None
    stmt = sa_select(
        func.count(LLMUsageLog.id).label("total_calls"),
        func.coalesce(func.sum(LLMUsageLog.total_tokens), 0).label("total_tokens"),
        func.coalesce(func.sum(LLMUsageLog.input_tokens), 0).label("total_input_tokens"),
        func.coalesce(func.sum(LLMUsageLog.output_tokens), 0).label("total_output_tokens"),
        func.coalesce(func.sum(LLMUsageLog.cost), 0.0).label("total_cost"),
    )
    stmt = _apply_filters(
        stmt,
        start_date=start_date,
        end_date=end_date,
        category=category,
        feature_name=feature_name,
        model=model,
        provider=provider,
        known_features=known_features,
    )
    row = (await session.execute(stmt)).mappings().one()
    return {
        "total_calls": row["total_calls"],
        "total_tokens": row["total_tokens"],
        "total_input_tokens": row["total_input_tokens"],
        "total_output_tokens": row["total_output_tokens"],
        "total_cost_usd": round(float(row["total_cost"]), 6),
    }


@router.get("/by-category")
async def get_by_category(
    start_date: Optional[str] = Query(None),
    end_date: Optional[str] = Query(None),
    model: Optional[str] = Query(None),
    provider: Optional[str] = Query(None),
    session: AsyncSession = Depends(get_session),
    _: User = Depends(require_ops_admin),
):
    """Cost and token usage rolled up by broad feature category."""
    stmt = sa_select(
        LLMUsageLog.feature_name,
        func.count(LLMUsageLog.id).label("calls"),
        func.coalesce(func.sum(LLMUsageLog.input_tokens), 0).label("input_tokens"),
        func.coalesce(func.sum(LLMUsageLog.output_tokens), 0).label("output_tokens"),
        func.coalesce(func.sum(LLMUsageLog.total_tokens), 0).label("total_tokens"),
        func.coalesce(func.sum(LLMUsageLog.cost), 0.0).label("total_cost"),
    ).group_by(LLMUsageLog.feature_name)

    stmt = _apply_filters(stmt, start_date=start_date, end_date=end_date, model=model, provider=provider)
    rows = (await session.execute(stmt)).mappings().all()

    buckets: dict[str, dict] = {}
    grand_total_cost = 0.0
    for r in rows:
        cat = get_feature_category(r["feature_name"])
        cost = float(r["total_cost"])
        grand_total_cost += cost
        b = buckets.setdefault(
            cat,
            {
                "category": cat,
                "calls": 0,
                "input_tokens": 0,
                "output_tokens": 0,
                "total_tokens": 0,
                "total_cost_usd": 0.0,
                "features": [],
            },
        )
        b["calls"] += int(r["calls"])
        b["input_tokens"] += int(r["input_tokens"])
        b["output_tokens"] += int(r["output_tokens"])
        b["total_tokens"] += int(r["total_tokens"])
        b["total_cost_usd"] += cost
        b["features"].append(r["feature_name"])

    result = []
    for b in buckets.values():
        b["cost_share_pct"] = round((b["total_cost_usd"] / grand_total_cost) * 100, 1) if grand_total_cost > 0 else 0.0
        b["total_cost_usd"] = round(b["total_cost_usd"], 6)
        b["features"] = sorted(b["features"])
        result.append(b)

    result.sort(key=lambda x: (-x["total_cost_usd"], -x["calls"]))
    return result


@router.get("/by-model")
async def get_by_model(
    start_date: Optional[str] = Query(None),
    end_date: Optional[str] = Query(None),
    category: Optional[str] = Query(None),
    feature_name: Optional[str] = Query(None),
    provider: Optional[str] = Query(None),
    session: AsyncSession = Depends(get_session),
    _: User = Depends(require_ops_admin),
):
    """Cost and token usage broken down by model."""
    known_features = await _get_distinct_features(session) if category else None
    stmt = (
        sa_select(
            LLMUsageLog.provider,
            LLMUsageLog.model,
            func.count(LLMUsageLog.id).label("calls"),
            func.coalesce(func.sum(LLMUsageLog.total_tokens), 0).label("total_tokens"),
            func.coalesce(func.sum(LLMUsageLog.cost), 0.0).label("total_cost"),
        )
        .group_by(LLMUsageLog.provider, LLMUsageLog.model)
        .order_by(desc("total_cost"))
    )
    stmt = _apply_filters(
        stmt,
        start_date=start_date,
        end_date=end_date,
        category=category,
        feature_name=feature_name,
        provider=provider,
        known_features=known_features,
    )
    rows = (await session.execute(stmt)).mappings().all()
    return [
        {
            "provider": r["provider"],
            "model": r["model"],
            "calls": r["calls"],
            "total_tokens": r["total_tokens"],
            "total_cost_usd": round(float(r["total_cost"]), 6),
        }
        for r in rows
    ]


@router.get("/by-feature")
async def get_by_feature(
    start_date: Optional[str] = Query(None),
    end_date: Optional[str] = Query(None),
    category: Optional[str] = Query(None),
    model: Optional[str] = Query(None),
    provider: Optional[str] = Query(None),
    session: AsyncSession = Depends(get_session),
    _: User = Depends(require_ops_admin),
):
    """Cost and token usage broken down by feature (with category tag)."""
    known_features = await _get_distinct_features(session) if category else None
    stmt = (
        sa_select(
            LLMUsageLog.feature_name,
            func.count(LLMUsageLog.id).label("calls"),
            func.coalesce(func.sum(LLMUsageLog.total_tokens), 0).label("total_tokens"),
            func.coalesce(func.sum(LLMUsageLog.cost), 0.0).label("total_cost"),
        )
        .group_by(LLMUsageLog.feature_name)
        .order_by(desc("total_cost"))
    )
    stmt = _apply_filters(
        stmt,
        start_date=start_date,
        end_date=end_date,
        category=category,
        model=model,
        provider=provider,
        known_features=known_features,
    )
    rows = (await session.execute(stmt)).mappings().all()
    return [
        {
            "feature_name": r["feature_name"],
            "category": get_feature_category(r["feature_name"]),
            "calls": r["calls"],
            "total_tokens": r["total_tokens"],
            "total_cost_usd": round(float(r["total_cost"]), 6),
        }
        for r in rows
    ]


@router.get("/daily")
async def get_daily_usage(
    start_date: Optional[str] = Query(None),
    end_date: Optional[str] = Query(None),
    category: Optional[str] = Query(None),
    feature_name: Optional[str] = Query(None),
    model: Optional[str] = Query(None),
    provider: Optional[str] = Query(None),
    session: AsyncSession = Depends(get_session),
    _: User = Depends(require_ops_admin),
):
    """Date-wise usage time series (calls, tokens, cost per day)."""
    known_features = await _get_distinct_features(session) if category else None
    day_col = func.date(LLMUsageLog.created_at).label("day")
    stmt = (
        sa_select(
            day_col,
            func.count(LLMUsageLog.id).label("calls"),
            func.coalesce(func.sum(LLMUsageLog.input_tokens), 0).label("input_tokens"),
            func.coalesce(func.sum(LLMUsageLog.output_tokens), 0).label("output_tokens"),
            func.coalesce(func.sum(LLMUsageLog.total_tokens), 0).label("total_tokens"),
            func.coalesce(func.sum(LLMUsageLog.cost), 0.0).label("total_cost"),
        )
        .group_by(day_col)
        .order_by(day_col.asc())
    )
    stmt = _apply_filters(
        stmt,
        start_date=start_date,
        end_date=end_date,
        category=category,
        feature_name=feature_name,
        model=model,
        provider=provider,
        known_features=known_features,
    )
    rows = (await session.execute(stmt)).mappings().all()
    return [
        {
            "date": str(r["day"]),
            "calls": int(r["calls"]),
            "input_tokens": int(r["input_tokens"]),
            "output_tokens": int(r["output_tokens"]),
            "total_tokens": int(r["total_tokens"]),
            "total_cost_usd": round(float(r["total_cost"]), 6),
        }
        for r in rows
    ]


@router.get("/logs")
async def get_logs(
    page: int = Query(1, ge=1),
    limit: int = Query(50, ge=1, le=200),
    start_date: Optional[str] = Query(None),
    end_date: Optional[str] = Query(None),
    category: Optional[str] = Query(None),
    feature_name: Optional[str] = Query(None),
    model: Optional[str] = Query(None),
    provider: Optional[str] = Query(None),
    session: AsyncSession = Depends(get_session),
    _: User = Depends(require_ops_admin),
):
    """Paginated raw usage log with date/category/feature/model filters."""
    known_features = await _get_distinct_features(session) if category else None
    query = sa_select(LLMUsageLog).order_by(desc(LLMUsageLog.created_at))
    query = _apply_filters(
        query,
        start_date=start_date,
        end_date=end_date,
        category=category,
        feature_name=feature_name,
        model=model,
        provider=provider,
        known_features=known_features,
    )
    query = query.offset((page - 1) * limit).limit(limit)
    rows = (await session.execute(query)).scalars().all()
    return [
        {
            "id": r.id,
            "provider": r.provider,
            "model": r.model,
            "feature_name": r.feature_name,
            "category": get_feature_category(r.feature_name),
            "input_tokens": r.input_tokens,
            "output_tokens": r.output_tokens,
            "total_tokens": r.total_tokens,
            "cost_usd": round(float(r.cost), 8),
            "user_id": r.user_id,
            "created_at": r.created_at.isoformat(),
            **{
                k: v
                for k, v in get_cost_breakdown(r.model, r.input_tokens, r.output_tokens).items()
                if k in {"input_rate_per_1m", "output_rate_per_1m", "input_cost_usd", "output_cost_usd", "tier_note"}
            },
        }
        for r in rows
    ]


@router.post("/recalculate-costs")
async def recalculate_costs(
    session: AsyncSession = Depends(get_session),
    _: User = Depends(require_ops_admin),
):
    """Recompute costs AND relabel any 'unknown' feature records."""
    BATCH = 500
    offset = 0
    cost_updated = 0
    relabeled = 0

    while True:
        result = await session.execute(sa_select(LLMUsageLog).offset(offset).limit(BATCH))
        rows = result.scalars().all()
        if not rows:
            break

        for row in rows:
            if row.feature_name == "unknown":
                row.feature_name = "doc_intelligence"
                relabeled += 1

            correct = compute_cost(row.model, row.input_tokens, row.output_tokens)
            if abs(float(row.cost) - correct) > 1e-10:
                row.cost = correct
                cost_updated += 1

        await session.commit()
        offset += BATCH
        if len(rows) < BATCH:
            break

    return {
        "cost_updated": cost_updated,
        "relabeled": relabeled,
        "message": f"Recalculated costs for {cost_updated} records, relabeled {relabeled} unknown → doc_intelligence.",
    }
