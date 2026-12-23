//! Tauri 的构建步骤：读 `tauri.conf.json` 和 `capabilities/`，生成权限表和 Windows 资源（图标、清单）。

fn main() {
    // 图标替换后重新生成 Windows 可执行文件的资源。
    println!("cargo:rerun-if-changed=icons/icon.ico");

    // 把应用自己的命令登记进权限表。登记之后，这些命令和插件的命令一样要在 capabilities 里授权才能调用；
    // 不登记的话，任何本地页面都能调。
    let attributes =
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "engine_request",
            "open_document_dialog",
            "choose_save_path",
            "save_to_chosen_path",
            "settings_get",
            "settings_set",
            "insert_pages_dialog",
            "extract_pages_dialog",
            "template_list",
            "store_template",
            "create_document",
            "overlay_pick_base",
            "overlay_base_page",
            "overlay_create",
            "batch_serial",
            "split_grid",
            "printers_list",
            "printer_capabilities",
            "printer_properties",
            "print_preview",
            "print_check",
            "print_start",
            "print_calibrate",
            "printer_remember_offset",
            "export_images",
            "export_reveal",
            "export_original",
            "export_original_reveal",
            "choose_optimize_path",
            "optimize_save",
            "cancel_job",
            "acknowledge_close_request",
            "confirm_exit",
            "open_documents",
            "recoverable_documents",
            "recover_documents",
            "pending_passwords",
            "open_with_password",
            "cancel_password",
            "unlock_document",
            "stamp_library_list",
            "stamp_library_import",
            "stamp_library_read",
            "stamp_library_set_password",
            "stamp_library_remove",
            "tile_transport",
            "attach_tile_buffers",
            "fetch_tile_shared",
            "about_info",
            "third_party_licenses",
            "diagnostics_preview",
            "diagnostics_export",
            "reveal_diagnostics",
            "log_ui_error",
            "open_manual",
        ]));
    if let Err(error) = tauri_build::try_build(attributes) {
        panic!("tauri-build 失败：{error:#}");
    }
}
