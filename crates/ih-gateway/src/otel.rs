//! OpenTelemetry export, off unless `IH_OTEL_ENDPOINT` is set.
//!
//! One span per request and one child span per upstream attempt. A span never
//! carries a body, a header, or a secret: only the ids the log line carries.

use crate::http;
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const QUEUE: usize = 2048;
const BATCH: usize = 64;

#[derive(Clone)]
pub struct Span {
    trace_id: [u8; 16],
    span_id: [u8; 8],
    parent: Option<[u8; 8]>,
    name: String,
    start_nanos: u128,
    end_nanos: u128,
    attributes: Vec<(String, String)>,
}

impl Span {
    fn new(name: &str, trace_id: [u8; 16], parent: Option<[u8; 8]>) -> Self {
        Self {
            trace_id,
            span_id: span_id(),
            parent,
            name: name.to_string(),
            start_nanos: now_nanos(),
            end_nanos: 0,
            attributes: Vec::new(),
        }
    }

    pub fn attribute(&mut self, key: &str, value: impl Into<String>) {
        self.attributes.push((key.to_string(), value.into()));
    }

    fn finish(&mut self) {
        self.end_nanos = now_nanos();
    }
}

#[derive(Clone)]
pub struct Tracer {
    tx: Option<SyncSender<Span>>,
}

impl Tracer {
    pub fn disabled() -> Self {
        Self { tx: None }
    }

    pub fn from_env() -> Self {
        let Some(endpoint) = std::env::var("IH_OTEL_ENDPOINT")
            .ok()
            .filter(|value| !value.is_empty())
        else {
            return Self::disabled();
        };
        let (tx, rx) = sync_channel(QUEUE);
        std::thread::Builder::new()
            .name("ih-otel".into())
            .spawn(move || export(rx, endpoint.trim_end_matches('/').to_string()))
            .ok();
        Self { tx: Some(tx) }
    }

    pub fn enabled(&self) -> bool {
        self.tx.is_some()
    }

    /// A root span. `None` when export is off, so the request path does no
    /// work beyond one branch.
    pub fn start(&self, name: &str) -> Option<SpanHandle> {
        let tx = self.tx.as_ref()?;
        let span = Span::new(name, trace_id(), None);
        Some(SpanHandle {
            span: Some(span),
            tx: tx.clone(),
        })
    }
}

pub struct SpanHandle {
    span: Option<Span>,
    tx: SyncSender<Span>,
}

impl SpanHandle {
    pub fn attribute(&mut self, key: &str, value: impl Into<String>) {
        if let Some(span) = self.span.as_mut() {
            span.attribute(key, value);
        }
    }

    pub fn child(&self, name: &str) -> Option<SpanHandle> {
        let span = self.span.as_ref()?;
        Some(SpanHandle {
            span: Some(Span::new(name, span.trace_id, Some(span.span_id))),
            tx: self.tx.clone(),
        })
    }

    /// A span is exported when it is finished or dropped, so every return
    /// path closes it without an explicit call.
    pub fn finish(mut self) {
        self.emit();
    }

    fn emit(&mut self) {
        if let Some(mut span) = self.span.take() {
            span.finish();
            // A full export queue drops the span. It never blocks the request.
            let _ = self.tx.try_send(span);
        }
    }
}

impl Drop for SpanHandle {
    fn drop(&mut self) {
        self.emit();
    }
}

fn export(rx: Receiver<Span>, endpoint: String) {
    let url = format!("{endpoint}/v1/traces");
    let mut batch = Vec::with_capacity(BATCH);
    while let Ok(span) = rx.recv() {
        batch.push(span);
        while batch.len() < BATCH {
            match rx.try_recv() {
                Ok(next) => batch.push(next),
                Err(_) => break,
            }
        }
        let body = otlp_json(&batch);
        batch.clear();
        let headers = vec![("content-type".to_string(), "application/json".to_string())];
        let _ = http::send(&url, "POST", &headers, body.as_bytes());
    }
}

/// OTLP/HTTP JSON. `traceId` and `spanId` are hex strings in this encoding.
fn otlp_json(spans: &[Span]) -> String {
    let mut out = String::from(
        r#"{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"ih-gateway"}}]},"scopeSpans":[{"scope":{"name":"ih-gateway"},"spans":["#,
    );
    for (index, span) in spans.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str(&format!(
            r#"{{"traceId":"{}","spanId":"{}""#,
            hex(&span.trace_id),
            hex(&span.span_id)
        ));
        if let Some(parent) = &span.parent {
            out.push_str(&format!(r#","parentSpanId":"{}""#, hex(parent)));
        }
        out.push_str(&format!(
            r#","name":"{}","kind":2,"startTimeUnixNano":"{}","endTimeUnixNano":"{}","attributes":["#,
            escape(&span.name),
            span.start_nanos,
            if span.end_nanos == 0 {
                span.start_nanos
            } else {
                span.end_nanos
            }
        ));
        for (position, (key, value)) in span.attributes.iter().enumerate() {
            if position > 0 {
                out.push(',');
            }
            out.push_str(&format!(
                r#"{{"key":"{}","value":{{"stringValue":"{}"}}}}"#,
                escape(key),
                escape(value)
            ));
        }
        out.push_str("]}");
    }
    out.push_str("]}]}]}");
    out
}

fn trace_id() -> [u8; 16] {
    *Uuid::now_v7().as_bytes()
}

fn span_id() -> [u8; 8] {
    let bytes = *Uuid::now_v7().as_bytes();
    let mut out = [0u8; 8];
    out.copy_from_slice(&bytes[8..]);
    out
}

fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(std::time::Duration::ZERO)
        .as_nanos()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn escape(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\t', "\\t")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_disabled_tracer_starts_nothing() {
        assert!(Tracer::disabled().start("request").is_none());
        assert!(!Tracer::disabled().enabled());
    }

    #[test]
    fn a_span_and_its_child_carry_the_same_trace_and_no_body() {
        let tracer = Tracer::from_env_or_stub();
        let mut root = tracer.start("POST /v1/chat/completions").unwrap();
        root.attribute("request_id", "req-1");
        root.attribute("org_id", "org-1");
        let mut child = root.child("upstream").unwrap();
        child.attribute("deployment_id", "dep-1");
        let rendered = otlp_json(&[child.span.clone().unwrap()]);
        assert!(rendered.contains(r#""parentSpanId":"#));
        assert!(rendered.contains("deployment_id"));
        assert!(!rendered.contains("authorization"));
        child.finish();
        root.finish();
    }

    #[test]
    fn an_exported_span_is_valid_json_with_hex_ids() {
        let mut span = Span::new("request", [0xab; 16], None);
        span.attribute("status", "200");
        span.finish();
        let body = otlp_json(&[span]);
        assert!(body.contains(r#""traceId":"abababababababababababababababab""#));
        assert!(body.contains(r#""startTimeUnixNano":""#));
        let value: serde_json::Value = serde_json::from_str(&body).unwrap();
        let spans = &value["resourceSpans"][0]["scopeSpans"][0]["spans"];
        assert_eq!(spans.as_array().unwrap().len(), 1);
        assert_eq!(spans[0]["attributes"][0]["key"], "status");
    }

    impl Tracer {
        fn from_env_or_stub() -> Self {
            let (tx, rx) = sync_channel(QUEUE);
            std::thread::spawn(move || while rx.recv().is_ok() {});
            Self { tx: Some(tx) }
        }
    }
}
