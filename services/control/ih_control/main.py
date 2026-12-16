"""Public control-plane app. `/internal/snapshot` is not registered on this port."""

import hmac
from typing import Literal

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, Response
from pydantic import BaseModel

from ih_control.api.routes import router
from ih_control.runtime import Runtime
from ih_control.security import SecurityHeaders
from ih_control.snapshot.leader import read_current
from ih_control.tokens import sha256


class Health(BaseModel):
    status: Literal["ok"]


_CONSOLE = "<!doctype html><title>IntelliHelper</title><p>Control plane</p>"


def create_app(runtime: Runtime | None = None) -> FastAPI:
    app = FastAPI(title="ih-control", version="0.0.0")
    app.state.runtime = runtime
    app.add_middleware(SecurityHeaders)

    @app.get("/", response_class=HTMLResponse)
    def console() -> HTMLResponse:
        return HTMLResponse(_CONSOLE)

    @app.get("/healthz")
    @app.get("/api/v1/healthz")
    def health() -> Health:
        return Health(status="ok")

    app.include_router(router)
    return app


def _token_matches(presented: str, expected: str) -> bool:
    if not expected:
        return False
    return hmac.compare_digest(sha256(presented.encode("utf-8")), sha256(expected.encode("utf-8")))


def create_private_app(runtime: Runtime) -> FastAPI:
    app = FastAPI(title="ih-control-private", version="0.0.0", docs_url=None, redoc_url=None)
    app.state.runtime = runtime

    @app.get("/internal/snapshot")
    def snapshot(request: Request) -> Response:
        header = request.headers.get("authorization") or ""
        token = header[7:].strip() if header.lower().startswith("bearer ") else ""
        expected = runtime.settings.internal_token or ""
        if not _token_matches(token, expected):
            raise HTTPException(status_code=401, detail="unauthorized")
        if runtime.compiler is not None:
            runtime.compiler.run_once()
        if runtime.redis is None:
            raise HTTPException(status_code=503, detail="redis")
        blob = read_current(runtime.redis)
        if blob is None:
            raise HTTPException(status_code=404, detail="snapshot")
        return Response(content=blob, media_type="application/octet-stream")

    return app


app = create_app()
