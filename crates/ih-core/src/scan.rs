//! Slice scanner for the chat body.
//!
//! Borrows point into the request buffer. Nested values such as `messages`
//! are skipped, not allocated. The original bytes are what the gateway forwards.

use std::ops::Range;

const MAX_DEPTH: u32 = 256;

#[derive(Debug, PartialEq, Eq)]
pub struct Scan<'a> {
    pub model: Option<&'a str>,
    pub stream: Option<bool>,
    pub max_tokens: Option<u64>,
    pub max_completion_tokens: Option<u64>,
    /// Byte range of the JSON value token for `model`, including quotes.
    pub model_span: Option<Range<usize>>,
    /// Byte range of the JSON value token for `stream_options`, when present.
    pub stream_options_span: Option<Range<usize>>,
    /// `include_usage` when that key is present inside `stream_options`.
    pub include_usage: Option<bool>,
    pub include_usage_span: Option<Range<usize>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ScanError {
    Invalid,
    WrongType(&'static str),
}

pub fn scan(input: &[u8]) -> Result<Scan<'_>, ScanError> {
    let mut i = 0;
    skip_ws(input, &mut i);
    if peek(input, i) != Some(b'{') {
        return Err(ScanError::Invalid);
    }
    let mut out = Scan {
        model: None,
        stream: None,
        max_tokens: None,
        max_completion_tokens: None,
        model_span: None,
        stream_options_span: None,
        include_usage: None,
        include_usage_span: None,
    };
    walk_object(input, &mut i, 1, |key, input, i| {
        match key {
            b"model" => read_string_field(input, i, "model", |text, span| {
                out.model = Some(text);
                out.model_span = Some(span);
            })?,
            b"stream" => out.stream = read_bool_field(input, i, "stream")?,
            b"max_tokens" => out.max_tokens = read_u64_field(input, i, "max_tokens")?,
            b"max_completion_tokens" => {
                out.max_completion_tokens = read_u64_field(input, i, "max_completion_tokens")?
            }
            b"stream_options" => read_stream_options(input, i, &mut out)?,
            _ => skip_value(input, i, 1)?,
        }
        Ok(())
    })?;
    skip_ws(input, &mut i);
    if i != input.len() {
        return Err(ScanError::Invalid);
    }
    Ok(out)
}

/// The edit that makes a streaming request report usage. `None` when the
/// request is not a stream or already asks for usage.
///
/// The span is in `input` coordinates. An insertion is an empty range.
pub fn include_usage_edit(input: &[u8], scan: &Scan<'_>) -> Option<(Range<usize>, &'static [u8])> {
    if scan.stream != Some(true) || scan.include_usage == Some(true) {
        return None;
    }
    if let Some(span) = scan.include_usage_span.clone() {
        return Some((span, b"true"));
    }
    if let Some(span) = scan.stream_options_span.clone() {
        let token = &input[span.clone()];
        if token.first() != Some(&b'{') || is_empty_object(token) {
            return Some((span, b"{\"include_usage\":true}"));
        }
        let at = span.end - 1;
        return Some((at..at, b",\"include_usage\":true"));
    }
    let end = input.iter().rposition(|byte| !byte.is_ascii_whitespace())?;
    if is_empty_object(input) {
        return Some((end..end, b"\"stream_options\":{\"include_usage\":true}"));
    }
    Some((end..end, b",\"stream_options\":{\"include_usage\":true}"))
}

fn is_empty_object(token: &[u8]) -> bool {
    let mut i = 0;
    while matches!(peek(token, i), Some(b' ' | b'\t' | b'\n' | b'\r')) {
        i += 1;
    }
    if peek(token, i) != Some(b'{') {
        return false;
    }
    i += 1;
    while matches!(peek(token, i), Some(b' ' | b'\t' | b'\n' | b'\r')) {
        i += 1;
    }
    peek(token, i) == Some(b'}')
}

/// Apply every edit to a copy of `input`. Spans are in `input` coordinates
/// and must not overlap; the last edit is applied first so the earlier spans
/// stay valid.
pub fn splice_edits<S: AsRef<[u8]>>(input: &[u8], edits: &[(Range<usize>, S)]) -> Vec<u8> {
    let mut ordered: Vec<&(Range<usize>, S)> = edits.iter().collect();
    ordered.sort_by_key(|(span, _)| std::cmp::Reverse(span.start));
    let mut out = input.to_vec();
    for (span, text) in ordered {
        out.splice(span.clone(), text.as_ref().iter().copied());
    }
    out
}

fn read_stream_options(input: &[u8], i: &mut usize, out: &mut Scan<'_>) -> Result<(), ScanError> {
    // A later duplicate of `stream_options` replaces the earlier one whole.
    out.include_usage = None;
    out.include_usage_span = None;
    skip_ws(input, i);
    let token_at = *i;
    if peek(input, *i) == Some(b'n') {
        skip_literal(input, i, b"null")?;
        out.stream_options_span = Some(token_at..*i);
        return Ok(());
    }
    if peek(input, *i) != Some(b'{') {
        return Err(ScanError::WrongType("stream_options"));
    }
    walk_object(input, i, 2, |key, input, i| {
        if key == b"include_usage" {
            skip_ws(input, i);
            let token_at = *i;
            match peek(input, *i) {
                Some(b'n') => {
                    skip_literal(input, i, b"null")?;
                    out.include_usage = None;
                    out.include_usage_span = Some(token_at..*i);
                }
                Some(b't') | Some(b'f') => {
                    let value = read_bool_token(input, i, "include_usage")?;
                    out.include_usage = Some(value);
                    out.include_usage_span = Some(token_at..*i);
                }
                _ => return Err(ScanError::WrongType("include_usage")),
            }
        } else {
            skip_value(input, i, 2)?;
        }
        Ok(())
    })?;
    out.stream_options_span = Some(token_at..*i);
    Ok(())
}

fn read_string_field<'a>(
    input: &'a [u8],
    i: &mut usize,
    field: &'static str,
    mut store: impl FnMut(&'a str, Range<usize>),
) -> Result<(), ScanError> {
    skip_ws(input, i);
    match peek(input, *i) {
        Some(b'n') => {
            skip_literal(input, i, b"null")?;
            Ok(())
        }
        Some(b'"') => {
            let token_start = *i;
            let (text, _) = parse_string(input, i)?;
            store(text, token_start..*i);
            Ok(())
        }
        _ => Err(ScanError::WrongType(field)),
    }
}

fn read_bool_field(
    input: &[u8],
    i: &mut usize,
    field: &'static str,
) -> Result<Option<bool>, ScanError> {
    skip_ws(input, i);
    match peek(input, *i) {
        Some(b'n') => {
            skip_literal(input, i, b"null")?;
            Ok(None)
        }
        Some(b't') | Some(b'f') => Ok(Some(read_bool_token(input, i, field)?)),
        _ => Err(ScanError::WrongType(field)),
    }
}

fn read_bool_token(input: &[u8], i: &mut usize, field: &'static str) -> Result<bool, ScanError> {
    match peek(input, *i) {
        Some(b't') => {
            skip_literal(input, i, b"true")?;
            Ok(true)
        }
        Some(b'f') => {
            skip_literal(input, i, b"false")?;
            Ok(false)
        }
        _ => Err(ScanError::WrongType(field)),
    }
}

fn read_u64_field(
    input: &[u8],
    i: &mut usize,
    field: &'static str,
) -> Result<Option<u64>, ScanError> {
    skip_ws(input, i);
    match peek(input, *i) {
        Some(b'n') => {
            skip_literal(input, i, b"null")?;
            Ok(None)
        }
        Some(b'-') | Some(b'0'..=b'9') => {
            let number =
                parse_u64_or_skip_bad(input, i).map_err(|_| ScanError::WrongType(field))?;
            Ok(Some(number))
        }
        _ => Err(ScanError::WrongType(field)),
    }
}

/// A JSON number that is not a base-10 `u64` is a type error for these fields.
fn parse_u64_or_skip_bad(input: &[u8], i: &mut usize) -> Result<u64, ()> {
    let start = *i;
    skip_number(input, i).map_err(|_| ())?;
    let token = &input[start..*i];
    if token.is_empty() || token.iter().any(|b| !b.is_ascii_digit()) {
        return Err(());
    }
    if token.len() > 1 && token[0] == b'0' {
        return Err(());
    }
    std::str::from_utf8(token)
        .ok()
        .and_then(|text| text.parse().ok())
        .ok_or(())
}

fn walk_object<'a>(
    input: &'a [u8],
    i: &mut usize,
    depth: u32,
    mut on_field: impl FnMut(&'a [u8], &'a [u8], &mut usize) -> Result<(), ScanError>,
) -> Result<(), ScanError> {
    if depth > MAX_DEPTH {
        return Err(ScanError::Invalid);
    }
    expect(input, i, b'{')?;
    let mut need_field = false;
    loop {
        skip_ws(input, i);
        if peek(input, *i) == Some(b'}') {
            if need_field {
                return Err(ScanError::Invalid);
            }
            *i += 1;
            return Ok(());
        }
        if peek(input, *i) != Some(b'"') {
            return Err(ScanError::Invalid);
        }
        let (_, key_bytes) = parse_string(input, i)?;
        skip_ws(input, i);
        expect(input, i, b':')?;
        skip_ws(input, i);
        on_field(key_bytes, input, i)?;
        skip_ws(input, i);
        match peek(input, *i) {
            Some(b',') => {
                *i += 1;
                need_field = true;
            }
            Some(b'}') => {
                *i += 1;
                return Ok(());
            }
            _ => return Err(ScanError::Invalid),
        }
    }
}

fn skip_value(input: &[u8], i: &mut usize, depth: u32) -> Result<(), ScanError> {
    if depth > MAX_DEPTH {
        return Err(ScanError::Invalid);
    }
    skip_ws(input, i);
    match peek(input, *i) {
        Some(b'"') => {
            let _ = parse_string(input, i)?;
            Ok(())
        }
        Some(b'{') => skip_object(input, i, depth),
        Some(b'[') => skip_array(input, i, depth),
        Some(b't') => skip_literal(input, i, b"true"),
        Some(b'f') => skip_literal(input, i, b"false"),
        Some(b'n') => skip_literal(input, i, b"null"),
        Some(b'-') | Some(b'0'..=b'9') => skip_number(input, i),
        _ => Err(ScanError::Invalid),
    }
}

fn skip_object(input: &[u8], i: &mut usize, depth: u32) -> Result<(), ScanError> {
    walk_object(input, i, depth + 1, |_key, input, i| {
        skip_value(input, i, depth + 1)
    })
}

fn skip_array(input: &[u8], i: &mut usize, depth: u32) -> Result<(), ScanError> {
    if depth > MAX_DEPTH {
        return Err(ScanError::Invalid);
    }
    expect(input, i, b'[')?;
    let mut need_value = false;
    loop {
        skip_ws(input, i);
        if peek(input, *i) == Some(b']') {
            if need_value {
                return Err(ScanError::Invalid);
            }
            *i += 1;
            return Ok(());
        }
        skip_value(input, i, depth + 1)?;
        skip_ws(input, i);
        match peek(input, *i) {
            Some(b',') => {
                *i += 1;
                need_value = true;
            }
            Some(b']') => {
                *i += 1;
                return Ok(());
            }
            _ => return Err(ScanError::Invalid),
        }
    }
}

fn parse_string<'a>(input: &'a [u8], i: &mut usize) -> Result<(&'a str, &'a [u8]), ScanError> {
    expect(input, i, b'"')?;
    let start = *i;
    while *i < input.len() {
        match input[*i] {
            b'"' => {
                let bytes = &input[start..*i];
                *i += 1;
                let text = std::str::from_utf8(bytes).map_err(|_| ScanError::Invalid)?;
                return Ok((text, bytes));
            }
            b'\\' => {
                *i += 1;
                if *i >= input.len() {
                    return Err(ScanError::Invalid);
                }
                if input[*i] == b'u' {
                    *i += 1;
                    if *i + 4 > input.len() {
                        return Err(ScanError::Invalid);
                    }
                    *i += 4;
                } else {
                    *i += 1;
                }
            }
            byte if byte < 0x20 => return Err(ScanError::Invalid),
            _ => *i += 1,
        }
    }
    Err(ScanError::Invalid)
}

fn skip_literal(input: &[u8], i: &mut usize, literal: &[u8]) -> Result<(), ScanError> {
    if input[*i..].starts_with(literal) {
        *i += literal.len();
        Ok(())
    } else {
        Err(ScanError::Invalid)
    }
}

fn skip_number(input: &[u8], i: &mut usize) -> Result<(), ScanError> {
    let start = *i;
    if peek(input, *i) == Some(b'-') {
        *i += 1;
    }
    match peek(input, *i) {
        Some(b'0') => *i += 1,
        Some(b'1'..=b'9') => {
            *i += 1;
            while matches!(peek(input, *i), Some(b'0'..=b'9')) {
                *i += 1;
            }
        }
        _ => return Err(ScanError::Invalid),
    }
    if peek(input, *i) == Some(b'.') {
        *i += 1;
        let frac = *i;
        while matches!(peek(input, *i), Some(b'0'..=b'9')) {
            *i += 1;
        }
        if *i == frac {
            return Err(ScanError::Invalid);
        }
    }
    if matches!(peek(input, *i), Some(b'e') | Some(b'E')) {
        *i += 1;
        if matches!(peek(input, *i), Some(b'+') | Some(b'-')) {
            *i += 1;
        }
        let exp = *i;
        while matches!(peek(input, *i), Some(b'0'..=b'9')) {
            *i += 1;
        }
        if *i == exp {
            return Err(ScanError::Invalid);
        }
    }
    if *i == start {
        return Err(ScanError::Invalid);
    }
    Ok(())
}

fn expect(input: &[u8], i: &mut usize, byte: u8) -> Result<(), ScanError> {
    if peek(input, *i) == Some(byte) {
        *i += 1;
        Ok(())
    } else {
        Err(ScanError::Invalid)
    }
}

fn skip_ws(input: &[u8], i: &mut usize) {
    while matches!(peek(input, *i), Some(b' ' | b'\t' | b'\n' | b'\r')) {
        *i += 1;
    }
}

fn peek(input: &[u8], i: usize) -> Option<u8> {
    input.get(i).copied()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::routing::model_token;
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::sync::atomic::{AtomicUsize, Ordering};

    static ALLOCATED: AtomicUsize = AtomicUsize::new(0);
    /// Other tests allocate on their own threads. Only the watched thread counts.
    static WATCH: AtomicUsize = AtomicUsize::new(0);

    unsafe extern "C" {
        fn pthread_self() -> usize;
    }

    struct Counting;

    unsafe impl GlobalAlloc for Counting {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            let ptr = System.alloc(layout);
            if !ptr.is_null() {
                let watch = WATCH.load(Ordering::Relaxed);
                if watch != 0 && pthread_self() == watch {
                    ALLOCATED.fetch_add(layout.size(), Ordering::Relaxed);
                }
            }
            ptr
        }

        unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
            System.dealloc(ptr, layout);
        }
    }

    #[global_allocator]
    static GLOBAL: Counting = Counting;

    #[test]
    fn reads_routing_fields_and_last_duplicate_wins() {
        let body = br#"{"model":"first","stream":false,"model":"second","max_tokens":null,"max_completion_tokens":32,"stream_options":{"include_usage":true}}"#;
        let scanned = scan(body).unwrap();
        assert_eq!(scanned.model, Some("second"));
        assert_eq!(scanned.stream, Some(false));
        assert_eq!(scanned.max_tokens, None);
        assert_eq!(scanned.max_completion_tokens, Some(32));
        assert_eq!(scanned.include_usage, Some(true));
        let span = scanned.model_span.unwrap();
        assert_eq!(&body[span], br#""second""#);
        let usage = scanned.include_usage_span.unwrap();
        assert_eq!(&body[usage], b"true");
    }

    #[test]
    fn rejects_non_object_trailing_and_wrong_types() {
        assert_eq!(scan(b"[]"), Err(ScanError::Invalid));
        assert_eq!(scan(b"\"model\""), Err(ScanError::Invalid));
        assert_eq!(scan(br#"{"model":"a"} trailing"#), Err(ScanError::Invalid));
        assert_eq!(
            scan(br#"{"stream":"yes"}"#),
            Err(ScanError::WrongType("stream"))
        );
        assert_eq!(
            scan(br#"{"max_tokens":"12"}"#),
            Err(ScanError::WrongType("max_tokens"))
        );
        assert_eq!(
            scan(br#"{"max_tokens":1.5}"#),
            Err(ScanError::WrongType("max_tokens"))
        );
        assert_eq!(scan(br#"{"model":1}"#), Err(ScanError::WrongType("model")));
        assert_eq!(
            scan(br#"{"stream_options":[]}"#),
            Err(ScanError::WrongType("stream_options"))
        );
    }

    #[test]
    fn skips_a_large_message_string_without_copying_it() {
        let mut body =
            Vec::from(&br#"{"model":"fixture-model","messages":[{"role":"user","content":""#[..]);
        body.extend(std::iter::repeat_n(b'z', 100 * 1024));
        body.extend_from_slice(br#""}],"stream":false}"#);
        let mut best = usize::MAX;
        WATCH.store(unsafe { pthread_self() }, Ordering::Relaxed);
        for _ in 0..8 {
            let before = ALLOCATED.load(Ordering::SeqCst);
            let scanned = scan(&body).unwrap();
            let after = ALLOCATED.load(Ordering::SeqCst);
            let model = scanned.model.unwrap();
            let start = body.as_ptr() as usize;
            let ptr = model.as_ptr() as usize;
            assert!(ptr >= start && ptr + model.len() <= start + body.len());
            assert_eq!(model, "fixture-model");
            best = best.min(after.saturating_sub(before));
        }
        WATCH.store(0, Ordering::Relaxed);
        assert!(
            best < 8 * 1024,
            "scan allocated {best} bytes for a 100KB message"
        );
    }

    #[test]
    fn string_escapes_do_not_end_the_skipped_value() {
        let body = br#"{"model":"m","messages":[{"content":"a\"b\"c"}],"stream":true}"#;
        let scanned = scan(body).unwrap();
        assert_eq!(scanned.model, Some("m"));
        assert_eq!(scanned.stream, Some(true));
    }

    #[test]
    fn a_stream_without_usage_gets_include_usage_spliced_in() {
        let cases: [(&[u8], &[u8]); 6] = [
            (
                br#"{"model":"m","stream":true}"#,
                br#"{"model":"m","stream":true,"stream_options":{"include_usage":true}}"#,
            ),
            (
                br#"{"stream":true,"stream_options":null}"#,
                br#"{"stream":true,"stream_options":{"include_usage":true}}"#,
            ),
            (
                br#"{"stream":true,"stream_options":{"include_usage":false}}"#,
                br#"{"stream":true,"stream_options":{"include_usage":true}}"#,
            ),
            (
                br#"{"stream":true,"stream_options":{"include_usage":null}}"#,
                br#"{"stream":true,"stream_options":{"include_usage":true}}"#,
            ),
            (
                br#"{"stream":true,"stream_options":{"other":1}}"#,
                br#"{"stream":true,"stream_options":{"other":1,"include_usage":true}}"#,
            ),
            (
                br#"{"stream":true,"stream_options":{}}"#,
                br#"{"stream":true,"stream_options":{"include_usage":true}}"#,
            ),
        ];
        for (body, expected) in cases {
            let scanned = scan(body).unwrap();
            let (span, text) = include_usage_edit(body, &scanned).unwrap();
            let out = splice_edits(body, &[(span, text)]);
            assert_eq!(out, expected);
            let rescanned = scan(&out).unwrap();
            assert_eq!(rescanned.include_usage, Some(true));
        }
    }

    #[test]
    fn nothing_is_spliced_when_usage_is_already_requested_or_the_call_is_not_a_stream() {
        let already = br#"{"stream":true,"stream_options":{"include_usage":true}}"#;
        assert!(include_usage_edit(already, &scan(already).unwrap()).is_none());
        let plain = br#"{"stream":false}"#;
        assert!(include_usage_edit(plain, &scan(plain).unwrap()).is_none());
        let absent = br#"{"model":"m"}"#;
        assert!(include_usage_edit(absent, &scan(absent).unwrap()).is_none());
    }

    #[test]
    fn two_edits_apply_in_one_pass() {
        let body = br#"{"model":"public","stream":true}"#;
        let scanned = scan(body).unwrap();
        let (usage_span, usage_text) = include_usage_edit(body, &scanned).unwrap();
        let model = model_span_of(&scanned);
        let out = splice_edits(
            body,
            &[
                (model, model_token("provider-model").into_bytes()),
                (usage_span, usage_text.to_vec()),
            ],
        );
        assert_eq!(
            std::str::from_utf8(&out).unwrap(),
            r#"{"model":"provider-model","stream":true,"stream_options":{"include_usage":true}}"#
        );
    }

    fn model_span_of(scanned: &Scan<'_>) -> Range<usize> {
        scanned.model_span.clone().unwrap()
    }
}
