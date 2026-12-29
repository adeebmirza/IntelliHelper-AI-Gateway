//! Public search paths. The gateway matches these and serves the request.

pub const SEARCH: &str = "/v1/search";
pub const SEARCH_TOOL: &str = "/v1/search/";

pub fn is_search(method: &str, path: &str) -> bool {
    method == "POST" && (path == SEARCH || path.starts_with(SEARCH_TOOL))
}
