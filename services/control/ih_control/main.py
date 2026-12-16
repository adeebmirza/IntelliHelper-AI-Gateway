"""Public control-plane app. `/internal/snapshot` is not registered on this port."""

import hmac
import os
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, Response
from pydantic import BaseModel

from ih_control.api.routes import router
from ih_control.runtime import Runtime
from ih_control.security import SecurityHeaders
from ih_control.snapshot.leader import read_current
from ih_control.tokens import sha256


class Health(BaseModel):
    status: Literal["ok"]


_CONSOLE = "<!doctype html><title>IntelliHelper</title><p>Control plane</p>"


def _console_dist(runtime: Runtime | None) -> Path | None:
    if runtime is not None:
        return runtime.settings.console_dist
    env = os.environ.get("IH_CONSOLE_DIST")
    return Path(env) if env else None


def _index(dist: Path | None) -> HTMLResponse:
    if dist is not None:
        index = dist / "index.html"
        if index.is_file():
            return HTMLResponse(index.read_text(encoding="utf-8"))
    return HTMLResponse(_CONSOLE)


def _asset(dist: Path | None, relative: str) -> Path | None:
    if dist is None or not relative:
        return None
    root = dist.resolve()
    candidate = (root / relative).resolve()
    if root not in candidate.parents or not candidate.is_file():
        return None
    return candidate


def _is_reserved(path: str) -> bool:
    return path == "internal" or path.startswith(("api/", "internal/"))


def create_app(runtime: Runtime | None = None) -> FastAPI:
    app = FastAPI(title="ih-control", version="0.0.0")
    app.state.runtime = runtime
    app.add_middleware(SecurityHeaders)
    dist = _console_dist(runtime)

    @app.get("/", response_class=HTMLResponse)
    def console() -> HTMLResponse:
        return _index(dist)

    @app.get("/healthz")
    @app.get("/api/v1/healthz")
    def health() -> Health:
        return Health(status="ok")

    app.include_router(router)

    @app.api_route(
        "/{full_path:path}",
        methods=["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        include_in_schema=False,
    )
    def console_files(full_path: str, request: Request) -> Response:
        if request.method != "GET" or _is_reserved(full_path):
            raise HTTPException(status_code=404, detail="not_found")
        asset = _asset(dist, full_path)
        if asset is not None:
            return FileResponse(asset)
        return _index(dist)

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
