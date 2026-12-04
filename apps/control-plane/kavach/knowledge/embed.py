"""Embedding generation and vector similarity for the knowledge base.

Uses Ollama's `/api/embeddings` endpoint when available and falls back to a
deterministic 768-dimensional local hash embedding when offline or in tests,
so RAG storage and ranking never fail closed on an unreachable embedding model
and unit tests require zero network calls.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import urllib.error
import urllib.request

EMBED_DIM = 768
_TOKEN_RE = re.compile(r"[a-z0-9_.-]+")


def deterministic_embed(text: str, dim: int = EMBED_DIM) -> list[float]:
    """Produce a normalized deterministic feature-hashing vector for `text`."""
    vec = [0.0] * dim
    tokens = _TOKEN_RE.findall(text.lower())
    if not tokens:
        return vec

    # Include unigrams and adjacent bigrams for phrase sensitivity.
    features = list(tokens)
    features.extend(f"{tokens[i]}:{tokens[i + 1]}" for i in range(len(tokens) - 1))

    for feat in features:
        digest = hashlib.sha256(feat.encode("utf-8")).digest()
        idx = int.from_bytes(digest[:4], "big") % dim
        sign = 1.0 if (digest[4] & 1) == 0 else -1.0
        vec[idx] += sign

    norm = math.sqrt(sum(v * v for v in vec))
    if norm > 0.0:
        vec = [v / norm for v in vec]
    return vec


def embed_text(
    text: str,
    ollama_base_url: str = "",
    model: str = "nomic-embed-text",
    timeout: float = 3.0,
) -> list[float]:
    """Generate an embedding via Ollama if configured, else deterministic fallback."""
    if ollama_base_url:
        url = f"{ollama_base_url.rstrip('/')}/api/embeddings"
        payload = json.dumps({"model": model, "prompt": text}).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.load(resp)
            raw = data.get("embedding")
            if isinstance(raw, list) and len(raw) > 0:
                vec = [float(x) for x in raw]
                if len(vec) == EMBED_DIM:
                    return vec
        except (urllib.error.URLError, TimeoutError, ValueError, TypeError, OSError):
            pass
    return deterministic_embed(text)


def cosine_similarity(a: list[float], b: list[float]) -> float:
    """Cosine similarity in [-1.0, 1.0], returning 0.0 for empty/mismatched vectors."""
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = sum(x * y for x, y in zip(a, b, strict=True))
    norm_a = math.sqrt(sum(x * x for x in a))
    norm_b = math.sqrt(sum(y * y for y in b))
    if norm_a == 0.0 or norm_b == 0.0:
        return 0.0
    return dot / (norm_a * norm_b)
