//! Reserved modality paths. A reserved path answers 501 after the kernel has
//! authenticated the key, checked the project allowlist, and taken the rate
//! limit, and before any adapter `prepare`. No adapter is registered here, so
//! no capability in this table is ever forwarded.

use ih_core::{shaped_error, Capability, ErrorBody, ErrorShape, RouteError};

pub const OCR: &str = "/v1/ocr";
pub const BATCHES: &str = "/v1/messages/batches";
pub const VIDEOS: &str = "/v1/videos";
pub const VIDEO_JOB: &str = "/v1/videos/{id}";
pub const IMAGES_GENERATIONS: &str = "/v1/images/generations";
pub const IMAGES_EDITS: &str = "/v1/images/edits";
pub const IMAGES_VARIATIONS: &str = "/v1/images/variations";
pub const AUDIO_TRANSCRIPTIONS: &str = "/v1/audio/transcriptions";
pub const AUDIO_SPEECH: &str = "/v1/audio/speech";

/// Every metric and access-log label this crate can produce.
pub const ROUTES: &[&str] = &[
    OCR,
    BATCHES,
    VIDEOS,
    VIDEO_JOB,
    IMAGES_GENERATIONS,
    IMAGES_EDITS,
    IMAGES_VARIATIONS,
    AUDIO_TRANSCRIPTIONS,
    AUDIO_SPEECH,
];

/// One reserved path. `capability` is the catalog capability a row for this
/// path would carry; `None` for a path with no catalog capability.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Reserved {
    pub capability: Option<Capability>,
    pub shape: ErrorShape,
    /// The metric and access-log label.
    pub route: &'static str,
}

const TABLE: &[(&str, &str, Capability, ErrorShape)] = &[
    ("POST", OCR, Capability::VisionOcr, ErrorShape::Neutral),
    (
        "POST",
        IMAGES_GENERATIONS,
        Capability::ImageGenerate,
        ErrorShape::Openai,
    ),
    (
        "POST",
        IMAGES_EDITS,
        Capability::ImageEdit,
        ErrorShape::Openai,
    ),
    (
        "POST",
        IMAGES_VARIATIONS,
        Capability::ImageGenerate,
        ErrorShape::Openai,
    ),
    (
        "POST",
        AUDIO_TRANSCRIPTIONS,
        Capability::AudioTranscribe,
        ErrorShape::Openai,
    ),
    (
        "POST",
        AUDIO_SPEECH,
        Capability::AudioSpeech,
        ErrorShape::Openai,
    ),
    (
        "POST",
        VIDEOS,
        Capability::VideoGenerate,
        ErrorShape::Openai,
    ),
];

/// Every capability this crate reserves. A capability an adapter implements
/// must not be in this table, or the reserved path would shadow it.
const RESERVED_CAPABILITIES: &[Capability] = &[
    Capability::ImageGenerate,
    Capability::ImageEdit,
    Capability::VideoGenerate,
    Capability::VisionOcr,
    Capability::AudioTranscribe,
    Capability::AudioSpeech,
];

/// The path this crate reserves for this method, if any. The Anthropic batches
/// API is reserved whatever the method, and `GET /v1/videos/{id}` is the job
/// read of the reserved video create.
pub fn route(method: &str, path: &str) -> Option<Reserved> {
    if path == BATCHES || path.starts_with("/v1/messages/batches/") {
        return Some(Reserved {
            capability: None,
            shape: ErrorShape::Anthropic,
            route: BATCHES,
        });
    }
    for (want_method, want_path, capability, shape) in TABLE {
        if *want_method == method && *want_path == path {
            return Some(Reserved {
                capability: Some(*capability),
                shape: *shape,
                route: want_path,
            });
        }
    }
    if method == "GET" {
        if let Some(rest) = path.strip_prefix("/v1/videos/") {
            if !rest.is_empty() && !rest.contains('/') {
                return Some(Reserved {
                    capability: Some(Capability::VideoGenerate),
                    shape: ErrorShape::Openai,
                    route: VIDEO_JOB,
                });
            }
        }
    }
    None
}

/// The kernel's capability gate. A reserved capability has no adapter, so the
/// gate can only refuse a path whose capability this crate does not reserve.
pub fn authorize(reserved: &Reserved) -> Result<(), ErrorBody> {
    match reserved.capability {
        Some(capability) if RESERVED_CAPABILITIES.contains(&capability) => Ok(()),
        Some(_) => Err(shaped_error(reserved.shape, RouteError::NotFound)),
        None => Ok(()),
    }
}

/// The 501 the handler returns. A neutral path names the catalog capability a
/// later adapter and catalog row would take over.
pub fn not_implemented(reserved: &Reserved) -> ErrorBody {
    match (reserved.shape, reserved.capability) {
        (ErrorShape::Neutral, Some(capability)) => ErrorBody {
            status: 501,
            json: format!(
                "{{\"error\":{{\"code\":\"not_implemented\",\"message\":\"{capability} is reserved\",\"capability\":\"{capability}\"}}}}"
            )
            .into_bytes(),
            retry_after: None,
        },
        _ => shaped_error(reserved.shape, RouteError::NotImplemented),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ih_core::{
        EmptyUsage, PreparedCall, ProtocolFamily, ProviderAdapter, ProviderError, ProviderKind,
        UsageParser,
    };

    #[test]
    fn the_table_reserves_every_documented_path() {
        for (method, path) in [
            ("POST", OCR),
            ("POST", IMAGES_GENERATIONS),
            ("POST", IMAGES_EDITS),
            ("POST", IMAGES_VARIATIONS),
            ("POST", AUDIO_TRANSCRIPTIONS),
            ("POST", AUDIO_SPEECH),
            ("POST", VIDEOS),
            ("GET", "/v1/videos/job-1"),
            ("POST", BATCHES),
            ("GET", BATCHES),
            ("POST", "/v1/messages/batches/job-1"),
        ] {
            let reserved = route(method, path).unwrap_or_else(|| panic!("{method} {path}"));
            assert!(authorize(&reserved).is_ok(), "{method} {path}");
            assert!(
                ROUTES.contains(&reserved.route),
                "{method} {path} labels {}",
                reserved.route
            );
        }
        assert_eq!(route("GET", OCR), None);
        assert_eq!(route("POST", "/v1/videos/job-1"), None);
        assert_eq!(route("GET", "/v1/videos/a/b"), None);
        assert_eq!(route("POST", "/v1/chat/completions"), None);
    }

    #[test]
    fn the_neutral_501_names_the_capability_and_matches_the_fixture() {
        let reserved = route("POST", OCR).unwrap();
        assert_eq!(reserved.capability, Some(Capability::VisionOcr));
        let body = not_implemented(&reserved);
        assert_eq!(body.status, 501);
        assert_eq!(body.retry_after, None);
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../contracts/fixtures");
        let fixture =
            std::fs::read_to_string(format!("{root}/neutral/not_implemented.json")).unwrap();
        let expected: serde_json::Value = serde_json::from_str(&fixture).unwrap();
        let actual: serde_json::Value = serde_json::from_slice(&body.json).unwrap();
        assert_eq!(actual, expected);
    }

    #[test]
    fn a_vendor_path_keeps_its_vendor_shape() {
        let openai = not_implemented(&route("POST", "/v1/images/generations").unwrap());
        assert_eq!(openai.status, 501);
        let text = String::from_utf8(openai.json).unwrap();
        assert!(text.contains(r#""code":"not_implemented""#), "{text}");

        let anthropic = not_implemented(&route("POST", BATCHES).unwrap());
        assert_eq!(anthropic.status, 501);
        assert_eq!(
            String::from_utf8(anthropic.json).unwrap(),
            r#"{"type":"error","error":{"type":"not_implemented_error","message":"not implemented"}}"#
        );
    }

    #[test]
    fn a_capability_this_crate_does_not_reserve_is_refused() {
        let reserved = Reserved {
            capability: Some(Capability::TextChat),
            shape: ErrorShape::Neutral,
            route: OCR,
        };
        let denied = authorize(&reserved).unwrap_err();
        assert_eq!(denied.status, 404);
    }

    /// Compiled and selected here, never exported. A later image adapter is a
    /// new crate that implements the same trait and registers its own path.
    struct TestDouble;

    impl ProviderAdapter for TestDouble {
        fn id(&self) -> ProviderKind {
            ProviderKind::Openai
        }

        fn family(&self) -> ProtocolFamily {
            ProtocolFamily::Openai
        }

        fn capabilities(&self) -> &'static [Capability] {
            &[Capability::VisionOcr]
        }

        fn prepare(&self, _call: &mut PreparedCall) -> Result<(), ProviderError> {
            Err(ProviderError::Unsupported)
        }

        fn usage_parser(&self) -> Box<dyn UsageParser> {
            Box::new(EmptyUsage)
        }
    }

    fn select(
        adapters: &[Box<dyn ProviderAdapter>],
        capability: Capability,
    ) -> Option<&dyn ProviderAdapter> {
        adapters
            .iter()
            .map(|adapter| adapter.as_ref())
            .find(|adapter| adapter.capabilities().contains(&capability))
    }

    #[test]
    fn a_test_double_is_selected_by_capability() {
        let adapters: Vec<Box<dyn ProviderAdapter>> = vec![Box::new(TestDouble)];
        let selected = select(&adapters, Capability::VisionOcr).expect("selected");
        assert_eq!(selected.id(), ProviderKind::Openai);
        assert_eq!(selected.family(), ProtocolFamily::Openai);
        assert!(select(&adapters, Capability::TextChat).is_none());
    }
}
