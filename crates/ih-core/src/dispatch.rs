//! What a route crate may answer for one request. The path tables live in the
//! route crates; this file owns the shape of the answer and the model-id parse.

use crate::provider::ProtocolFamily;
use crate::Capability;

/// `route` is the label the metric and the access log carry for the path the
/// crate registered. It is not a path this crate serves.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Dispatch {
    Forward {
        family: ProtocolFamily,
        capability: Capability,
        route: &'static str,
    },
    NotFound {
        family: ProtocolFamily,
    },
    /// Catalog list or one model. The shape follows the family that answered.
    Models {
        anthropic_shape: bool,
        route: &'static str,
        target: ModelTarget,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ModelTarget {
    List,
    One(String),
    Bad,
}

/// The percent-decoded `{id}` of a `/collection/{id}` path. `None` when the
/// segment is empty, holds another slash, or does not decode.
pub fn single_segment(rest: &str) -> Option<String> {
    if rest.is_empty() || rest.contains('/') {
        return None;
    }
    percent_decode(rest).filter(|id| !id.is_empty())
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return None;
            }
            let high = from_hex(bytes[index + 1])?;
            let low = from_hex(bytes[index + 2])?;
            out.push((high << 4) | low);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn from_hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_model_id_is_one_decoded_segment() {
        assert_eq!(
            single_segment("fixture-model"),
            Some("fixture-model".into())
        );
        assert_eq!(single_segment("a%2Fb"), Some("a/b".into()));
        assert_eq!(single_segment(""), None);
        assert_eq!(single_segment("a/b"), None);
        assert_eq!(single_segment("a%2"), None);
        assert_eq!(single_segment("a%zz"), None);
    }
}
