//! Reserved modality routes. Phases 0–12 do not register image, OCR, or video adapters.

pub fn touch() {
    let _ = std::any::type_name::<ih_core::Snapshot>();
}
