//! The route-crate allowlist. A crate registers routes when its production
//! source names a `/v1/` path; only the two provider crates and the reserved
//! modality crate may do that. The gateway itself registers health and admin
//! paths only, and its dependency tree carries no vendor SDK and no HTTP
//! client.

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../..");

/// The crates allowed to name a public path.
const ROUTE_CRATES: [&str; 4] = [
    "ih-providers-openai",
    "ih-providers-anthropic",
    "ih-providers-search",
    "ih-modalities-reserved",
];

/// A crate that names none of these in its production source registers no
/// public path.
const PATH_PREFIX: &str = "\"/v1/";

fn sources(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            sources(&path, out);
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            out.push(path);
        }
    }
}

/// The lines of a file before its first `#[cfg(test)]` module. Test code may
/// call any path, so it is not evidence of a registration.
fn production_lines(source: &str) -> Vec<&str> {
    let mut out = Vec::new();
    for line in source.lines() {
        if line.trim_start().starts_with("#[cfg(test)]") {
            break;
        }
        out.push(line);
    }
    out
}

#[test]
fn only_the_route_crates_name_a_public_path() {
    let crates = Path::new(ROOT).join("crates");
    let mut named: BTreeSet<String> = BTreeSet::new();
    let mut scanned = 0usize;
    for entry in std::fs::read_dir(&crates).unwrap() {
        let dir = entry.unwrap().path();
        if !dir.is_dir() {
            continue;
        }
        let name = dir.file_name().unwrap().to_string_lossy().into_owned();
        let mut files = Vec::new();
        sources(&dir.join("src"), &mut files);
        for file in files {
            let source = std::fs::read_to_string(&file).unwrap();
            scanned += 1;
            for line in production_lines(&source) {
                if line.contains(PATH_PREFIX) {
                    named.insert(name.clone());
                }
            }
        }
    }
    assert!(scanned > 20, "the scan read {scanned} files");
    for name in &named {
        assert!(
            ROUTE_CRATES.contains(&name.as_str()),
            "{name} names a public path and is not a route crate"
        );
    }
    for name in ["ih-gateway", "ih-core"] {
        assert!(
            !named.contains(name),
            "{name} must not register a public path"
        );
    }
    assert_eq!(
        named.len(),
        ROUTE_CRATES.len(),
        "every route crate registers a path: {named:?}"
    );
    for name in ROUTE_CRATES {
        assert!(named.contains(name), "{name} registers no path");
    }
}

fn lock_packages() -> HashMap<String, Vec<String>> {
    let lock = std::fs::read_to_string(Path::new(ROOT).join("Cargo.lock")).unwrap();
    let mut packages: HashMap<String, Vec<String>> = HashMap::new();
    for block in lock.split("[[package]]").skip(1) {
        let mut name = String::new();
        let mut deps = Vec::new();
        let mut in_deps = false;
        for line in block.lines() {
            let line = line.trim();
            if let Some(value) = line.strip_prefix("name = ") {
                name = value.trim_matches('"').to_string();
            } else if line.starts_with("dependencies = [") {
                in_deps = true;
            } else if in_deps {
                if line == "]" {
                    in_deps = false;
                } else if let Some(value) = line.strip_prefix('"') {
                    let entry = value.trim_end_matches("\",").trim_end_matches('"');
                    deps.push(entry.split_whitespace().next().unwrap_or(entry).to_string());
                }
            }
        }
        if !name.is_empty() {
            packages.entry(name).or_default().extend(deps);
        }
    }
    packages
}

fn tree(root: &str) -> BTreeSet<String> {
    let packages = lock_packages();
    let mut seen = BTreeSet::new();
    let mut queue = vec![root.to_string()];
    while let Some(name) = queue.pop() {
        if !seen.insert(name.clone()) {
            continue;
        }
        if let Some(deps) = packages.get(&name) {
            queue.extend(deps.iter().cloned());
        }
    }
    seen
}

#[test]
fn the_gateway_tree_carries_no_vendor_sdk_and_no_http_client() {
    let tree = tree("ih-gateway");
    assert!(tree.contains("ih-core"), "the lockfile was parsed");
    for banned in ["async-openai", "anthropic-sdk", "reqwest"] {
        assert!(!tree.contains(banned), "ih-gateway depends on {banned}");
    }
}

#[test]
fn the_core_crate_does_not_depend_on_the_server() {
    let tree = tree("ih-core");
    assert!(!tree.contains("hyper"), "ih-core depends on hyper");
    assert!(!tree.contains("tokio"), "ih-core depends on tokio");
}

#[test]
fn the_core_crate_names_the_reserved_capabilities() {
    assert_eq!(ih_core::Capability::VisionOcr.to_string(), "vision.ocr");
    assert_eq!(
        ih_core::Capability::ImageGenerate.to_string(),
        "image.generate"
    );
    assert_eq!(ih_core::COUNT_TOKENS.to_string(), "text.count_tokens");
}
