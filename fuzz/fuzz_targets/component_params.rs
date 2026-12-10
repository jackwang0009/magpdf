#![no_main]

libfuzzer_sys::fuzz_target!(
    init: magpdf_fuzz_libfuzzer::abort_catchably_on_panic(),
    |data: &[u8]| magpdf_fuzz::targets::component_params(data)
);
