//! Body redaction for the opt-in object upload.
//!
//! Replaces the presented virtual key, every provider secret in the org's
//! snapshot, and `sk-` runs of at least 20 bytes. It is not a DLP product:
//! a pattern miss is a residual risk, not a bug in this function.

const MARK: &[u8] = b"[redacted]";

pub fn redact(body: &[u8], secrets: &[String]) -> Vec<u8> {
    let mut out = body.to_vec();
    for secret in secrets {
        if secret.is_empty() {
            continue;
        }
        out = replace_all(&out, secret.as_bytes(), MARK);
    }
    redact_key_runs(&out)
}

fn replace_all(input: &[u8], needle: &[u8], replacement: &[u8]) -> Vec<u8> {
    if needle.is_empty() {
        return input.to_vec();
    }
    let mut out = Vec::with_capacity(input.len());
    let mut index = 0;
    while index < input.len() {
        if input[index..].starts_with(needle) {
            out.extend_from_slice(replacement);
            index += needle.len();
            continue;
        }
        out.push(input[index]);
        index += 1;
    }
    out
}

fn redact_key_runs(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    let mut index = 0;
    while index < input.len() {
        if input[index..].starts_with(b"sk-") {
            let mut end = index + 3;
            while end < input.len() && is_token_byte(input[end]) {
                end += 1;
            }
            if end - index >= 20 {
                out.extend_from_slice(MARK);
                index = end;
                continue;
            }
        }
        out.push(input[index]);
        index += 1;
    }
    out
}

fn is_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_'
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_sk_run_and_every_secret_are_replaced() {
        let secret = "sk-provider-secret-value-1234".to_string();
        let body = format!(
            r#"{{"model":"m","messages":[{{"content":"keep me {secret} and sk-abcdefghijklmnopqrstuvwx"}}],"key":"ihk_test_abc"}}"#
        );
        let out = redact(
            body.as_bytes(),
            &["ihk_test_abc".to_string(), secret.clone()],
        );
        let text = String::from_utf8(out).unwrap();
        assert!(!text.contains(&secret));
        assert!(!text.contains("ihk_test_abc"));
        assert!(!text.contains("sk-abcdefghijklmnopqrstuvwx"));
        assert!(text.contains("keep me"));
        assert!(text.contains("[redacted]"));
    }

    #[test]
    fn a_short_sk_run_is_left_alone() {
        let out = redact(b"sk-short-value", &[]);
        assert_eq!(out, b"sk-short-value");
    }

    #[test]
    fn a_run_of_exactly_twenty_bytes_is_redacted() {
        let out = redact(b"sk-abcdefghijklmnopqrs", &[]);
        assert_eq!(out, b"[redacted]");
    }

    #[test]
    fn an_empty_secret_does_not_erase_the_body() {
        let out = redact(b"{\"a\":1}", &[String::new()]);
        assert_eq!(out, b"{\"a\":1}");
    }
}
