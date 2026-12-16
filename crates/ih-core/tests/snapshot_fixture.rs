use std::path::PathBuf;

fn fixture(name: &str) -> String {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("../../contracts/fixtures/snapshot");
    path.push(name);
    std::fs::read_to_string(&path).unwrap_or_else(|err| panic!("read {}: {err}", path.display()))
}

#[test]
fn minimal_fixture_deserializes() {
    let snapshot: ih_core::Snapshot = serde_json::from_str(&fixture("minimal.json")).unwrap();
    let value = serde_json::to_value(&snapshot).unwrap();
    assert_eq!(value["schema_major"], 1);
    assert_eq!(value["schema_minor"], 0);
    assert_eq!(value["revision"], 1);
    assert!(value["organizations"].as_array().unwrap().is_empty());
    assert!(value["credentials"].as_array().unwrap().is_empty());
}

#[test]
fn populated_fixture_deserializes_and_redacts_secret() {
    let raw = fixture("populated.json");
    let snapshot: ih_core::Snapshot = serde_json::from_str(&raw).unwrap();
    let value = serde_json::to_value(&snapshot).unwrap();
    assert_eq!(value["revision"], 2);
    assert_eq!(value["credentials"][0]["secret"], "fixture-provider-secret");
    let rendered = format!("{snapshot:?}");
    assert!(!rendered.contains("fixture-provider-secret"));
    assert!(rendered.contains("[redacted]"));
}

#[test]
fn unknown_keys_are_ignored() {
    let mut value: serde_json::Value = serde_json::from_str(&fixture("minimal.json")).unwrap();
    value["future_minor_field"] = serde_json::json!({"kept": false});
    let snapshot: ih_core::Snapshot = serde_json::from_value(value).unwrap();
    let again = serde_json::to_value(&snapshot).unwrap();
    assert!(again.get("future_minor_field").is_none());
    assert_eq!(again["revision"], 1);
}
