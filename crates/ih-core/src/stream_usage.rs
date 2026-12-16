//! Usage parsed from bytes the client is already receiving.
//!
//! The parser is fed every chunk the pump forwards. It never holds the
//! stream: an SSE `data:` line is read as it arrives, and a body that is not
//! an event stream is accumulated up to a cap. A body past the cap is left
//! unparsed and the caller meters its estimate.

use serde_json::Value;

use crate::{Usage, UsageParser, UsageSource};

/// Longest SSE line kept. A longer unterminated line means this is not an
/// event stream and the bytes move to the body buffer instead.
const LINE_MAX: usize = 64 * 1024;
/// Longest non-SSE body parsed. Past this the caller meters the estimate.
const BODY_MAX: usize = 1024 * 1024;

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Mode {
    #[default]
    Unknown,
    Sse,
    Body,
}

#[derive(Default)]
pub struct StreamUsage {
    pending: Vec<u8>,
    body: Vec<u8>,
    mode: Mode,
    overflow: bool,
    usage: Option<Usage>,
}

impl StreamUsage {
    pub fn new() -> Self {
        Self::default()
    }

    fn push_body(&mut self, bytes: &[u8]) {
        if self.overflow {
            return;
        }
        if self.body.len().saturating_add(bytes.len()) > BODY_MAX {
            self.overflow = true;
            self.body.clear();
            return;
        }
        self.body.extend_from_slice(bytes);
    }

    fn switch_to_body(&mut self) {
        self.mode = Mode::Body;
        let pending = std::mem::take(&mut self.pending);
        self.push_body(&pending);
    }

    fn line(&mut self) {
        let line = std::mem::take(&mut self.pending);
        let trimmed = trim(&line);
        if trimmed.is_empty() {
            return;
        }
        if let Some(payload) = trimmed.strip_prefix(b"data:") {
            self.mode = Mode::Sse;
            if let Ok(value) = serde_json::from_slice::<Value>(trim(payload)) {
                merge(&mut self.usage, &value);
            }
            return;
        }
        if trimmed[0] == b'{' && self.mode == Mode::Unknown {
            self.pending = line;
            self.switch_to_body();
        }
    }
}

impl UsageParser for StreamUsage {
    fn observe(&mut self, chunk: &[u8]) {
        let mut rest = chunk;
        loop {
            if self.mode == Mode::Body {
                self.push_body(rest);
                return;
            }
            let Some(at) = rest.iter().position(|byte| *byte == b'\n') else {
                if self.pending.len().saturating_add(rest.len()) <= LINE_MAX {
                    self.pending.extend_from_slice(rest);
                    return;
                }
                if self.mode == Mode::Unknown {
                    self.switch_to_body();
                    continue;
                }
                self.overflow = true;
                self.pending.clear();
                return;
            };
            if self.pending.len().saturating_add(at) > LINE_MAX {
                if self.mode == Mode::Unknown {
                    self.switch_to_body();
                    continue;
                }
                self.overflow = true;
                self.pending.clear();
            } else {
                self.pending.extend_from_slice(&rest[..at]);
                self.line();
            }
            rest = &rest[at + 1..];
            if rest.is_empty() {
                return;
            }
        }
    }

    fn usage(&self) -> Usage {
        let mut found = self.usage;
        if found.is_none() && !self.overflow && self.mode != Mode::Sse {
            let source = if self.mode == Mode::Body {
                self.body.as_slice()
            } else {
                self.pending.as_slice()
            };
            if let Ok(value) = serde_json::from_slice::<Value>(source) {
                merge(&mut found, &value);
            }
        }
        found.unwrap_or(Usage {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            images: 0,
            pixels: 0,
            seconds: 0,
            pages: 0,
            characters: 0,
            source: UsageSource::Estimated,
        })
    }
}

/// Every usage field a later event carries replaces the earlier value.
/// Anthropic sends input tokens in `message_start` and cumulative output
/// tokens in `message_delta`; OpenAI sends the whole object in a final chunk.
fn merge(into: &mut Option<Usage>, value: &Value) {
    let usage = value
        .get("usage")
        .filter(|item| item.is_object())
        .or_else(|| {
            value
                .get("message")
                .and_then(|message| message.get("usage"))
                .filter(|item| item.is_object())
        });
    let Some(usage) = usage else {
        return;
    };
    let mut current = into.unwrap_or(Usage {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        images: 0,
        pixels: 0,
        seconds: 0,
        pages: 0,
        characters: 0,
        source: UsageSource::Provider,
    });
    if let Some(found) = number(usage, "input_tokens").or_else(|| number(usage, "prompt_tokens")) {
        current.input_tokens = found;
    }
    if let Some(found) =
        number(usage, "output_tokens").or_else(|| number(usage, "completion_tokens"))
    {
        current.output_tokens = found;
    }
    if let Some(found) = number(usage, "cache_read_input_tokens").or_else(|| {
        usage
            .get("prompt_tokens_details")
            .and_then(|details| number(details, "cached_tokens"))
    }) {
        current.cache_read_tokens = found;
    }
    if let Some(found) = number(usage, "cache_creation_input_tokens") {
        current.cache_write_tokens = found;
    }
    current.source = UsageSource::Provider;
    *into = Some(current);
}

fn number(value: &Value, name: &str) -> Option<u64> {
    value.get(name)?.as_u64()
}

fn trim(bytes: &[u8]) -> &[u8] {
    let start = bytes
        .iter()
        .position(|byte| !byte.is_ascii_whitespace())
        .unwrap_or(bytes.len());
    let end = bytes
        .iter()
        .rposition(|byte| !byte.is_ascii_whitespace())
        .map(|index| index + 1)
        .unwrap_or(start);
    &bytes[start..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed(parser: &mut StreamUsage, chunks: &[&[u8]]) -> Usage {
        for chunk in chunks {
            parser.observe(chunk);
        }
        parser.usage()
    }

    #[test]
    fn openai_reports_the_final_usage_chunk() {
        let mut parser = StreamUsage::new();
        let usage = feed(
            &mut parser,
            &[
                b"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}],\"usage\":null}\n\n",
                b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":11,\"completion_tokens\":7,\"prompt_tokens_details\":{\"cached_tokens\":4}}}\n\n",
                b"data: [DONE]\n\n",
            ],
        );
        assert_eq!(usage.source, UsageSource::Provider);
        assert_eq!(usage.input_tokens, 11);
        assert_eq!(usage.output_tokens, 7);
        assert_eq!(usage.cache_read_tokens, 4);
    }

    #[test]
    fn anthropic_reports_input_from_message_start_and_output_from_message_delta() {
        let mut parser = StreamUsage::new();
        let usage = feed(
            &mut parser,
            &[
                b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":3,\"output_tokens\":1}}}\n\n",
                b"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"hi\"}}\n\n",
                b"event: message_delta\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":2}}\n\n",
            ],
        );
        assert_eq!(usage.source, UsageSource::Provider);
        assert_eq!(usage.input_tokens, 3);
        assert_eq!(usage.output_tokens, 2);
    }

    #[test]
    fn a_chunk_boundary_inside_a_data_line_is_not_lost() {
        let mut parser = StreamUsage::new();
        let usage = feed(
            &mut parser,
            &[
                b"data: {\"usage\":{\"prompt_to",
                b"kens\":5,\"completion_tokens\":6}}",
                b"\n",
            ],
        );
        assert_eq!(usage.input_tokens, 5);
        assert_eq!(usage.output_tokens, 6);
    }

    #[test]
    fn a_plain_json_body_is_parsed_when_the_stream_ends() {
        let mut parser = StreamUsage::new();
        let usage = feed(
            &mut parser,
            &[b"{\"id\":\"x\",\"usage\":{\"prompt_tokens\":2,"],
        );
        assert_eq!(usage.source, UsageSource::Estimated);
        let mut parser = StreamUsage::new();
        let usage = feed(
            &mut parser,
            &[b"{\"id\":\"x\",\"usage\":{\"prompt_tokens\":2,\"completion_tokens\":9}}"],
        );
        assert_eq!(usage.source, UsageSource::Provider);
        assert_eq!(usage.input_tokens, 2);
        assert_eq!(usage.output_tokens, 9);
    }

    #[test]
    fn a_pretty_printed_body_switches_to_body_mode() {
        let mut parser = StreamUsage::new();
        let usage = feed(
            &mut parser,
            &[b"{\n  \"usage\": {\n    \"prompt_tokens\": 8\n  }\n}\n"],
        );
        assert_eq!(usage.source, UsageSource::Provider);
        assert_eq!(usage.input_tokens, 8);
    }

    #[test]
    fn a_stream_without_usage_stays_estimated() {
        let mut parser = StreamUsage::new();
        let usage = feed(
            &mut parser,
            &[b"data: {\"choices\":[]}\n\ndata: [DONE]\n\n"],
        );
        assert_eq!(usage.source, UsageSource::Estimated);
        assert_eq!(usage.input_tokens, 0);
        assert_eq!(usage.output_tokens, 0);
    }

    #[test]
    fn a_body_past_the_cap_is_not_parsed() {
        let mut parser = StreamUsage::new();
        let mut chunk = vec![b' '; BODY_MAX + 1];
        chunk.extend_from_slice(b"{\"usage\":{\"prompt_tokens\":1}}");
        parser.observe(&chunk);
        assert_eq!(parser.usage().source, UsageSource::Estimated);
    }

    #[test]
    fn an_unknown_event_does_not_break_the_parser() {
        let mut parser = StreamUsage::new();
        let usage = feed(
            &mut parser,
            &[
                b": keep-alive\n\ndata: {\"type\":\"ping\"}\n\n",
                b"data: {\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1}}\n\n",
            ],
        );
        assert_eq!(usage.input_tokens, 1);
    }
}
