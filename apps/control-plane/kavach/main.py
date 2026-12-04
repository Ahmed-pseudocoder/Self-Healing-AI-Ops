"""App factory and routing.

`/healthz` is intentionally a liveness check and nothing more. The dependency
checking health endpoint that preflight and verification probe 1 need is on the
*target*, not here (PRD.md §5.2 item 2); the console reads a composed view of
every dependency from `GET /v1/system` instead.

P4 mounts the console API (`kavach.api.routes`). It is read-only apart from one
parameterless route that asks the control plane to run the loop it already
runs — see that module for what the browser deliberately cannot say.
"""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import Annotated, Literal

import structlog
from fastapi import Depends, FastAPI, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from kavach import __version__, telemetry
from kavach.api.events import bus
from kavach.api.routes import (
    delete_knowledge_base_entry,
    list_knowledge_base,
    submit_feedback,
)
from kavach.api.routes import router as console_router
from kavach.api.runner import LoopRunner
from kavach.config import Mode, Settings, get_settings

logger = structlog.get_logger(__name__)


class HealthResponse(BaseModel):
    """Phase 0's only response model."""

    status: Literal["ok"]
    version: str
    default_mode: Mode


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    """Connect the incident store once, at startup.

    Connecting belongs here and not in a constructor: a runner built in a test
    must never wait on a database. Unavailable is a state rather than a
    failure, so a store that cannot connect is logged and the loop heals
    without it.
    """
    from kavach.api.routes import get_runner

    runner = get_runner(get_settings())
    runner.init_store()
    # After the store, which it reads and corrects (ADR 0028).
    runner.recover()
    retry = (None if runner.store.available()
             else asyncio.create_task(connect_when_ready(runner)))
    # Every timeline line is also stored, so it survives a restart. A store
    # that is still down drops the line, as it drops every other write.
    bus.sink = runner.store.save_event
    auto = asyncio.create_task(auto_check_forever(runner))
    yield
    auto.cancel()
    bus.sink = None
    if retry is not None:
        retry.cancel()


async def auto_check_forever(runner: LoopRunner, tick_s: float = 5.0) -> None:
    """Tick the automatic checker for the life of the app (ADR 0032).

    Sleeps first, so a check never races startup. A tick that raises is
    logged and the next one still runs: a background loop that died on one
    bad tick would turn automatic checks off with nobody told.
    """
    while True:
        await asyncio.sleep(tick_s)
        try:
            await runner.auto_check_tick(datetime.now(UTC))
        except Exception:
            logger.exception("automatic check tick failed")


async def connect_when_ready(runner: LoopRunner, every_s: float = 5.0) -> None:
    """Keep trying the store until it answers, then settle its rows.

    Measured 2026-11-13: a Docker Desktop restart starts every container at
    once and does not honour `depends_on`, so the API came up while Postgres
    said "the database system is starting up". It tried once, failed, and
    served an empty incident list for the life of the process while every
    incident sat intact in the database.
    """
    while not await asyncio.to_thread(runner.init_store, True):
        await asyncio.sleep(every_s)
    await asyncio.to_thread(runner.settle)


def create_app() -> FastAPI:
    app = FastAPI(
        lifespan=lifespan,
        title="Kavach control plane",
        version=__version__,
        description=(
            "Autonomous self-healing operations platform. The implemented slice "
            "is F06 only: deterministic detection, LLM RCA behind a "
            "deterministic validation gate, one config-rollback repair, and "
            "fast verification. No safety engine, no graph, no persistence yet."
        ),
    )

    settings = get_settings()
    # First, so that anything logged during startup is already JSON at the
    # configured level and already in the buffer /v1/logs serves. Until
    # 2026-10-19 structlog.configure() was never called at all and
    # KAVACH_LOG_LEVEL was read by nothing (ADR 0018).
    telemetry.configure_logging(settings)
    if settings.console_origin:
        # Development only: the console runs on its own port under `next dev`.
        # Served from one origin in production, this middleware does nothing.
        app.add_middleware(
            CORSMiddleware,
            allow_origins=[settings.console_origin],
            allow_credentials=False,
            # PUT ADDED 2026-11-03, because the console's mode switch was
            # broken in the browser and nothing caught it.
            #
            # `ModeSwitch.tsx` calls `api.PUT("/v1/mode")`. The console is a
            # separate origin (3001 vs 8080) and sends `content-type:
            # application/json`, so the browser issues a preflight - and this
            # list did not contain PUT, so the preflight returned 400 and the
            # mode selector failed every time it was clicked. Measured from
            # the console's own origin before the fix:
            #
            #   OPTIONS /v1/mode    Access-Control-Request-Method: PUT   -> 400
            #   OPTIONS /v1/loop/run                             POST   -> 200
            #
            # Nothing exercised it: the vitest suite mocks the API so no
            # preflight happens, and `make scenario` sets the mode from Python
            # where CORS does not apply. The only path that hits it is a human
            # clicking the control during a demo.
            #
            # This is not a widening of the trust boundary. `allow_origins` is
            # still the single console origin and `allow_credentials` is still
            # False, so no other site gains anything; PUT simply lets the one
            # permitted origin use the method its own generated client was
            # built against. `tests/test_cors_methods.py` pins this list
            # against the methods the console actually calls.
            allow_methods=["GET", "POST", "PUT", "DELETE"],
            allow_headers=["content-type"],
        )

    @app.get("/healthz", response_model=HealthResponse)
    async def healthz(
        settings: Annotated[Settings, Depends(get_settings)],
    ) -> HealthResponse:
        return HealthResponse(
            status="ok",
            version=__version__,
            default_mode=settings.default_mode,
        )

    @app.get("/metrics", include_in_schema=False)
    async def metrics() -> Response:
        """Kavach's own series, for the `kavach-api` scrape job.

        Out of the schema because it is not part of the console API and
        its format is Prometheus exposition, not JSON. Unauthenticated
        for the same reason `/healthz` is: it carries counters and
        durations, never a target value, a config key or a token.
        """
        body, content_type = telemetry.exposition()
        return Response(content=body, media_type=content_type)

    app.include_router(console_router)
    # Root-level aliases matching the unprefixed route contract while keeping
    # `/v1/*` as the canonical OpenAPI-documented surface for `make gen-client`.
    app.add_api_route(
        "/incidents/{incident_id}/feedback",
        submit_feedback,
        methods=["POST"],
        status_code=201,
        include_in_schema=False,
    )
    app.add_api_route(
        "/knowledge-base",
        list_knowledge_base,
        methods=["GET"],
        include_in_schema=False,
    )
    app.add_api_route(
        "/knowledge-base/{runbook_id}",
        delete_knowledge_base_entry,
        methods=["DELETE"],
        status_code=204,
        include_in_schema=False,
    )
    # Last, so the instrumentor sees every route. A collector that is
    # down or absent returns False and changes nothing else.
    tracing_on = telemetry.setup_tracing(app, settings)
    # The only log line that is not a failure path. It earns its place
    # twice: an operator reading /v1/logs after a restart sees WHICH build
    # and WHICH mode they are looking at, and its presence is the proof
    # that logging is configured at all - the other four statements fire
    # only when something has already gone wrong, so a silent buffer and a
    # broken buffer looked identical.
    #
    # AFTER setup_tracing, not before. Logged earlier it reported
    # tracing=False unconditionally, because tracing had not been set up
    # yet - a line whose stated fact was always wrong, which is worse than
    # no line at all.
    logger.info(
        "control plane started",
        version=__version__,
        default_mode=settings.default_mode,
        log_level=settings.log_level,
        tracing=tracing_on,
    )
    return app


app = create_app()
