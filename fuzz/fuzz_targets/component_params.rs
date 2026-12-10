#![no_main]

libfuzzer_sys::fuzz_target!(|data: &[u8]| magpdf_fuzz::targets::component_params(data));
