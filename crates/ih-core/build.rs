//! Generate `src/snapshot_gen.rs` from `contracts/snapshot.schema.json`.
//!
//! `additionalProperties: false` keeps typify's structs stable. Readers still
//! ignore unknown keys, so a higher schema minor can add fields. The provider
//! `secret` field is wrapped so `Debug` cannot print it.

use std::fs;
use std::path::Path;

fn main() {
    let schema_path = Path::new("../../contracts/snapshot.schema.json");
    println!("cargo:rerun-if-changed={}", schema_path.display());
    // The output is gitignored. A restored build cache must regenerate it.
    println!("cargo:rerun-if-changed=src/snapshot_gen.rs");

    let schema_text = fs::read_to_string(schema_path).expect("read snapshot schema");
    let schema: schemars::schema::RootSchema =
        serde_json::from_str(&schema_text).expect("parse snapshot schema");

    let mut settings = typify::TypeSpaceSettings::default();
    settings.with_struct_builder(false);
    let mut type_space = typify::TypeSpace::new(&settings);
    type_space
        .add_root_schema(schema)
        .expect("add snapshot schema");

    let tokens = type_space.to_stream();
    let file = syn::parse2::<syn::File>(tokens).expect("parse generated snapshot types");
    let pretty = prettyplease::unparse(&file);
    let relaxed = allow_unknown_fields(&pretty);
    let redacted = redact_provider_secret(&relaxed);
    let redacted = default_added_fields(&redacted);
    let output = rustfmt(&format!(
        "// Generated from contracts/snapshot.schema.json. Do not edit.\n\
         // Unknown keys are ignored so a higher schema minor still deserializes.\n\
         #![allow(dead_code)]\n\
         #![allow(clippy::all)]\n\
         \n\
         {redacted}"
    ));

    let dest = Path::new("src/snapshot_gen.rs");
    if fs::read_to_string(dest).ok().as_deref() != Some(output.as_str()) {
        fs::write(dest, output).expect("write snapshot_gen.rs");
    }
}

fn rustfmt(code: &str) -> String {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let mut child = Command::new("rustfmt")
        .args(["--edition", "2021"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("rustfmt is required to generate snapshot types");
    child
        .stdin
        .as_mut()
        .expect("rustfmt stdin")
        .write_all(code.as_bytes())
        .expect("write snapshot source to rustfmt");
    drop(child.stdin.take());
    let output = child.wait_with_output().expect("wait for rustfmt");
    if !output.status.success() {
        panic!(
            "rustfmt failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    String::from_utf8(output.stdout).expect("rustfmt output is utf-8")
}

fn allow_unknown_fields(code: &str) -> String {
    let mut out = String::with_capacity(code.len());
    for line in code.lines() {
        let trimmed = line.trim();
        if trimmed == "#[serde(deny_unknown_fields)]" {
            continue;
        }
        out.push_str(line);
        out.push('\n');
    }
    out
}

fn redact_provider_secret(code: &str) -> String {
    let needles = [
        "pub secret: ::std::string::String,",
        "pub secret: std::string::String,",
        "pub secret: String,",
    ];
    let mut replaced = 0;
    let mut out = code.to_string();
    for needle in needles {
        let hits = out.matches(needle).count();
        if hits > 0 {
            out = out.replace(needle, "pub secret: crate::secret::SecretString,");
            replaced += hits;
        }
    }
    if replaced != 1 {
        panic!("expected exactly one provider secret field, found {replaced}");
    }
    out
}

/// Optional snapshot fields added after the first schema still load when an
/// older document omits them.
fn default_added_fields(code: &str) -> String {
    const FIELDS: &[&str] = &["pub search_engine:", "pub search_options:"];
    let mut out = String::with_capacity(code.len() + 64);
    let mut previous_is_default = false;
    for line in code.lines() {
        let trimmed = line.trim();
        let needs_default = FIELDS.iter().any(|field| trimmed.starts_with(field));
        if needs_default && !previous_is_default {
            let indent = line.len() - line.trim_start().len();
            out.push_str(&" ".repeat(indent));
            out.push_str("#[serde(default)]\n");
        }
        previous_is_default = trimmed.contains("serde(default");
        out.push_str(line);
        out.push('\n');
    }
    out
}
