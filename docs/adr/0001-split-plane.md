# ADR 0001: Split the data plane and the control plane

Status: Accepted

Date: 2026-12-16

## Context

Inference is a byte pipeline: hash a key, read an in-memory snapshot, maybe rewrite one JSON field, and write bytes to a pooled connection. Management is the opposite: organizations, teams, projects, RBAC, credentials, and an OpenAPI document. The product stack is Rust for the core, Python FastAPI for the control plane, and React with TypeScript for the console.

## Decision

`ih-gateway` is the only process on the inference path. It is Rust. `ih-control` is FastAPI and is the only process that serves `/api/v1` and, later, the console. The console is Vite, React, and TypeScript, and it talks only to FastAPI. Python and Rust do not call each other on an inference request. There is no gRPC between them.

Postgres is the revision source for policy. Redis stores the latest encrypted snapshot. The data plane serves from memory.

## Rejected

- FastAPI or PyO3 on every inference call.
- FastAPI reverse-proxying every inference request to Rust.
- A Rust control plane.
- A Python data plane.

## Consequences

A request does not wait on FastAPI, Postgres, or Redis. The control plane can be down and the data plane still serves the snapshot it already loaded. CRUD and OpenAPI stay in FastAPI.
