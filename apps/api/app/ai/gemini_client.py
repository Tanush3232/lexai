"""
Gemini API client — single entry point for all LLM calls in LexAI.
Enforces: one API key, one model family, structured outputs, high-effort thinking,
accurate token tracking (including thinking tokens), and transient-only retries.
"""
import asyncio
import base64
import json
import re
from typing import Any, Dict, List, Optional

import google.generativeai as genai
import httpx
from tenacity import retry, retry_if_exception, stop_after_attempt, wait_exponential

from app.core.config import settings
from app.core.logging import get_logger

logger = get_logger("gemini")

# Kept configured for embedding calls (embed_content)
genai.configure(api_key=settings.GOOGLE_API_KEY)

_flash_model: genai.GenerativeModel | None = None
_pro_model: genai.GenerativeModel | None = None

_GEMINI_REST_BASE = "https://generativelanguage.googleapis.com/v1beta/models"
_TRANSIENT_HTTP_STATUSES = {429, 500, 502, 503, 504}

# ─────────────────────────────────────────────
# Safety Settings — Legal Documents
# ─────────────────────────────────────────────
# Set to BLOCK_NONE to prevent false-positives on standard legal
# terminology (e.g., party disputes, harassment-adjacent terms).
SAFETY_SETTINGS = {
    "HARM_CATEGORY_HARASSMENT": "BLOCK_NONE",
    "HARM_CATEGORY_HATE_SPEECH": "BLOCK_NONE",
    "HARM_CATEGORY_SEXUALLY_EXPLICIT": "BLOCK_NONE",
    "HARM_CATEGORY_DANGEROUS_CONTENT": "BLOCK_NONE",
}

_REST_SAFETY_SETTINGS = [
    {"category": cat, "threshold": thresh} for cat, thresh in SAFETY_SETTINGS.items()
]


class _GeminiTransientError(RuntimeError):
    """Retryable Gemini HTTP/transport failure."""


def _is_retryable(exc: BaseException) -> bool:
    return isinstance(exc, (_GeminiTransientError, httpx.TimeoutException, httpx.TransportError))


def get_flash_model() -> genai.GenerativeModel:
    global _flash_model
    if _flash_model is None:
        _flash_model = genai.GenerativeModel(settings.GEMINI_MODEL)
    return _flash_model


def get_pro_model() -> genai.GenerativeModel:
    global _pro_model
    if _pro_model is None:
        _pro_model = genai.GenerativeModel(settings.GEMINI_PRO_MODEL)
    return _pro_model


@retry(
    retry=retry_if_exception(_is_retryable),
    stop=stop_after_attempt(3),
    wait=wait_exponential(multiplier=1, min=2, max=10),
    reraise=True,
)
async def _call_gemini_rest(
    prompt: str,
    *,
    model_name: str,
    temperature: float,
    feature_name: str,
    timeout: int,
    response_mime_type: Optional[str] = None,
    max_output_tokens: Optional[int] = None,
    file_bytes: Optional[bytes] = None,
    mime_type: Optional[str] = None,
) -> tuple[str, Optional[str]]:
    """
    Call Gemini REST v1beta directly via httpx.AsyncClient so thinkingConfig
    (thinkingLevel="HIGH") and thoughtsTokenCount usage metadata are preserved.
    Returns (text, block_reason_or_none).
    """
    parts: List[Dict[str, Any]] = []
    if file_bytes is not None and mime_type:
        parts.append({
            "inlineData": {
                "mimeType": mime_type,
                "data": base64.b64encode(file_bytes).decode("ascii"),
            }
        })
    parts.append({"text": prompt})

    gen_config: Dict[str, Any] = {"temperature": temperature}
    if response_mime_type:
        gen_config["responseMimeType"] = response_mime_type
    if max_output_tokens is not None:
        gen_config["maxOutputTokens"] = max_output_tokens

    thinking_level = (getattr(settings, "GEMINI_THINKING_LEVEL", "") or "").strip().upper()
    if thinking_level:
        gen_config["thinkingConfig"] = {"thinkingLevel": thinking_level}

    payload = {
        "contents": [{"parts": parts}],
        "generationConfig": gen_config,
        "safetySettings": _REST_SAFETY_SETTINGS,
    }

    url = f"{_GEMINI_REST_BASE}/{model_name}:generateContent"
    async with httpx.AsyncClient(timeout=httpx.Timeout(timeout, connect=15.0)) as client:
        resp = await client.post(url, params={"key": settings.GOOGLE_API_KEY}, json=payload)

    if resp.status_code in _TRANSIENT_HTTP_STATUSES:
        raise _GeminiTransientError(f"Gemini transient HTTP {resp.status_code}: {resp.text[:300]}")
    if resp.status_code >= 400:
        raise RuntimeError(f"Gemini HTTP {resp.status_code}: {resp.text[:500]}")

    data = resp.json()
    candidates = data.get("candidates") or []
    if not candidates:
        reason = (data.get("promptFeedback") or {}).get("blockReason", "UNKNOWN")
        logger.error("gemini.blocked_prompt", reason=reason, feature=feature_name)
        return "", str(reason)

    # Extract text, ignoring any thought-only parts if present
    content_parts = (candidates[0].get("content") or {}).get("parts") or []
    text = "".join(
        p.get("text", "") for p in content_parts if isinstance(p, dict) and not p.get("thought")
    ).strip()

    # ── Token tracking (bill candidates + thinking tokens at output rate) ─────
    try:
        from app.services.usage_tracker import log_usage

        usage = data.get("usageMetadata") or {}
        input_tokens = int(usage.get("promptTokenCount") or (len(prompt) // 4))
        output_tokens = int(usage.get("candidatesTokenCount") or 0) + int(usage.get("thoughtsTokenCount") or 0)
        await log_usage(model_name, feature_name, input_tokens, output_tokens)
    except Exception:
        pass  # tracking must never break the primary path

    return text, None


async def generate_structured(
    prompt: str,
    use_pro: bool = False,
    temperature: float = 0.1,
    schema: Optional[Dict] = None,  # accepted for call-site compatibility; Gemini enforces JSON via mime type
    feature_name: str = "unknown",
    file_bytes: Optional[bytes] = None,
    mime_type: Optional[str] = None,
    timeout: Optional[int] = None,
) -> Dict:
    """
    Generate a structured JSON response from Gemini with thinking enabled.
    Uses responseMimeType=application/json to enforce JSON output.
    """
    model_name = settings.GEMINI_PRO_MODEL if use_pro else settings.GEMINI_MODEL
    req_timeout = timeout or (300 if use_pro else 120)
    raw = ""
    try:
        raw, block_reason = await _call_gemini_rest(
            prompt,
            model_name=model_name,
            temperature=temperature,
            feature_name=feature_name,
            timeout=req_timeout,
            response_mime_type="application/json",
            file_bytes=file_bytes,
            mime_type=mime_type,
        )
        if block_reason is not None:
            raise ValueError(f"Gemini blocked the prompt (Reason: {block_reason}). Please check safety settings.")

        if raw.startswith("```"):
            raw = re.sub(r"^```(?:json)?\s*", "", raw)
            raw = re.sub(r"\s*```$", "", raw)
        return json.loads(raw)
    except (httpx.TimeoutException, asyncio.TimeoutError):
        logger.error("gemini.generate_structured_timeout", prompt_len=len(prompt))
        raise
    except json.JSONDecodeError as e:
        logger.error("gemini.json_parse_error", error=str(e), raw_preview=raw[:200])
        raise
    except Exception as e:
        logger.error("gemini.generate_structured_error", error=str(e), exc_info=True)
        raise


async def generate_text(
    prompt: str,
    use_pro: bool = False,
    temperature: float = 0.2,
    max_tokens: int = 8192,
    feature_name: str = "unknown",
    file_bytes: Optional[bytes] = None,
    mime_type: Optional[str] = None,
    timeout: int = 120,
) -> str:
    """Generate free-form text from Gemini with thinking enabled."""
    model_name = settings.GEMINI_PRO_MODEL if use_pro else settings.GEMINI_MODEL
    text, block_reason = await _call_gemini_rest(
        prompt,
        model_name=model_name,
        temperature=temperature,
        feature_name=feature_name,
        timeout=timeout,
        max_output_tokens=max_tokens,
        file_bytes=file_bytes,
        mime_type=mime_type,
    )
    if block_reason is not None:
        return f"[BLOCKED BY SAFETY FILTER: {block_reason}]"
    return text


# ─────────────────────────────────────────────
# Embeddings — always run synchronously in executor
# to avoid blocking asyncio event loop
# ─────────────────────────────────────────────

def _embed_texts_sync(texts: List[str]) -> List[List[float]]:
    """Synchronous batch embedding — never call directly from async code."""
    embeddings: List[List[float]] = []
    batch_size = 50
    for i in range(0, len(texts), batch_size):
        batch = texts[i:i + batch_size]
        result = genai.embed_content(
            model=settings.EMBEDDING_MODEL,
            content=batch,
            task_type="retrieval_document",
        )
        raw = result.get("embedding", [])
        if raw and isinstance(raw[0], (int, float)):
            embeddings.append(raw)  # single item
        else:
            embeddings.extend(raw)  # batch
    return embeddings


def _embed_query_sync(text: str) -> List[float]:
    """Synchronous single query embedding."""
    result = genai.embed_content(
        model=settings.EMBEDDING_MODEL,
        content=text,
        task_type="retrieval_query",
    )
    return result["embedding"]


async def generate_embeddings(texts: List[str]) -> List[List[float]]:
    """Non-blocking batch embedding via thread executor."""
    loop = asyncio.get_running_loop()
    vectors = await loop.run_in_executor(None, _embed_texts_sync, texts)
    try:
        from app.services.usage_tracker import log_usage
        est_tokens = max(1, sum(len(t) for t in texts) // 4)
        await log_usage(settings.EMBEDDING_MODEL, "embedding", est_tokens, 0)
    except Exception:
        pass
    return vectors


async def extract_text_from_file(file_bytes: bytes, mime_type: str) -> str:
    """
    Send raw document bytes to Gemini and extract all text.
    Works with application/pdf, image/png, image/jpeg, etc.
    """
    prompt = (
        "You are a legal document OCR and text-extraction system.\n"
        "Extract ALL text from this document exactly as it appears.\n"
        "Preserve the original structure: headings, numbering, sub-clauses, "
        "paragraphs, tables, and lists.\n"
        "For each page, prefix the content with a line: --- Page N ---\n"
        "Return ONLY the extracted text — no commentary, no markdown fences, no labels."
    )
    try:
        text, block_reason = await _call_gemini_rest(
            prompt,
            model_name=settings.GEMINI_MODEL,
            temperature=0.1,
            feature_name="doc_text_extraction",
            timeout=300,
            file_bytes=file_bytes,
            mime_type=mime_type,
        )
        if block_reason is not None:
            return ""
        return text
    except Exception as e:
        logger.error("gemini.extract_text_from_file_failed", error=str(e), mime=mime_type)
        return ""


async def embed_query(text: str) -> List[float]:
    """Non-blocking single query embedding via thread executor."""
    loop = asyncio.get_running_loop()
    vec = await loop.run_in_executor(None, _embed_query_sync, text)
    try:
        from app.services.usage_tracker import log_usage
        await log_usage(settings.EMBEDDING_MODEL, "embedding", max(1, len(text) // 4), 0)
    except Exception:
        pass
    return vec
