"""Self-learning knowledge base and adaptive per-app baselines."""

from kavach.knowledge.baselines import AdaptiveBaselineTracker, AnomalyReport, AppBaseline
from kavach.knowledge.embed import EMBED_DIM, cosine_similarity, deterministic_embed, embed_text
from kavach.knowledge.store import KnowledgeBaseStore, Runbook, ScoredRunbook

__all__ = [
    "EMBED_DIM",
    "AdaptiveBaselineTracker",
    "AnomalyReport",
    "AppBaseline",
    "KnowledgeBaseStore",
    "Runbook",
    "ScoredRunbook",
    "cosine_similarity",
    "deterministic_embed",
    "embed_text",
]
