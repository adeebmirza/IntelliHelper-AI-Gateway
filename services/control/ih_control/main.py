"""Public control-plane app. `/internal/snapshot` is not registered on this port."""

from typing import Literal

from fastapi import FastAPI
from pydantic import BaseModel


class Health(BaseModel):
    status: Literal["ok"]


def create_app() -> FastAPI:
    app = FastAPI(title="ih-control", version="0.0.0")

    @app.get("/healthz")
    @app.get("/api/v1/healthz")
    def health() -> Health:
        return Health(status="ok")

    return app


app = create_app()
