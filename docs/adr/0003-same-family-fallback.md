# ADR 0003: Same-family fallback only

Status: Accepted

Date: 2026-12-16

## Context

A route can name more than one deployment. The tempting failure policy is: on an OpenAI 500, rewrite the body and call Anthropic. That rewrite drops `cache_control`, tool-call details, and any field the translator does not know, and it makes fallback latency include a full rebuild of the JSON.

## Decision

Fallback stays inside one protocol family. An OpenAI-family route forwards OpenAI-shaped bytes to OpenAI-compatible deployments. An Anthropic-family route does the same for Anthropic. Operators who want another model as a backup create a route whose targets are all in that family, or they send Anthropic traffic to `/v1/messages`. There is no `routes[].family` field. The family is the deployment's, and compile fails closed if the targets disagree.

Cross-family translation is a later product behind a separate adapter. It is not the default prepare path, and it is out of scope through Phase 12.

## Consequences

Pass-through keeps provider fields. The forward path stays a scan plus an optional model patch. Compatibility bugs from a translator do not land in v1.
