//! 每个引擎方法要作者许可什么（方案 9.4，《接口协议》12.1）。只写在这一张表里，派发请求时在入口查一次
//!（[`crate::server`]），主进程那边查的是它自己记的 `DocInfo`。
//!
//! 加新方法要在这里写一行，什么都不要的也要写；漏了的话下面的测试失败。

use magpdf_ipc::messages::{ExtractPurpose, PermissionNeed, method};

/// `method_name` 要哪些权限：请求里 `docId` 指的那份文档每一样都要许可；空的是不用查。不认识的方法是 `None`。
/// `purpose` 只有 `page.extract` 看。
///
/// 别的文件的权限（`page.insert` 插进来的、`doc.createOverlay` 当底图的）在读那个文件的时候查。
pub(crate) fn needs(
    method_name: &str,
    purpose: ExtractPurpose,
) -> Option<&'static [PermissionNeed]> {
    use PermissionNeed::{Assemble, Copy, Modify, Print};

    let list: &[PermissionNeed] = match method_name {
        // 和哪份打开着的文档都没关系的
        method::SESSION_HELLO
        | method::SESSION_PING
        | method::SESSION_SHUTDOWN
        | method::SESSION_CONFIGURE
        | method::DOC_OPEN
        | method::DOC_CREATE_BLANK
        | method::DOC_CREATE_BUILTIN
        | method::DOC_CREATE_OVERLAY
        | method::TEMPLATE_BUILTINS
        | method::TEMPLATE_INSPECT
        | method::OVERLAY_BASE_PAGE
        | method::PRINT_CALIBRATION
        | method::FONT_SYSTEM
        | method::COMP_PREVIEW
        | method::OCR_CLEAR_CACHE
        | method::RENDER_CANCEL
        | method::TILE_FETCH
        | method::BENCH_ECHO
        | method::BENCH_ROUNDTRIP
        | method::BENCH_ENGINE
        | method::BENCH_STALL => &[],
        // 看、查、选、量、取色、识别、检查：结果不写进文件
        method::DOC_SNAPSHOT
        | method::OBJ_LIST
        | method::OBJ_HIT_TEST
        | method::OBJ_GET
        | method::OBJ_IMAGE_CROP
        | method::TEXT_LINE
        | method::TEXT_CHECK_TEXT
        | method::TEXT_CHECK_NUMBERS
        | method::TEXT_NAMES
        | method::TEXT_PAGE
        | method::TEXT_RECTS
        | method::ANNOT_LIST
        | method::BARCODE_READ
        | method::FONT_DOCUMENT
        | method::COLOR_DOCUMENT
        | method::COLOR_OBJECTS
        | method::COLOR_PICK
        | method::COLOR_SHOW
        | method::HISTORY_LIST
        | method::FIDELITY_CHECK
        | method::BATCH_CHECK
        | method::SPLIT_DETECT
        | method::PRINT_PREVIEW
        | method::PRINT_CHECK
        | method::OCR_PAGE
        | method::OCR_PAGE_KINDS
        | method::RENDER_TILES
        | method::RENDER_THUMBNAIL => &[],
        // 关、解锁；存盘照原样加密，权限和两个密码都不变；撤销、重做：没有权限就没有可撤销的
        method::DOC_CLOSE
        | method::DOC_UNLOCK
        | method::DOC_SAVE
        | method::DOC_WRITE_COPY
        | method::DOC_EXPORT_TEMPLATE
        | method::HISTORY_UNDO
        | method::HISTORY_REDO
        | method::HISTORY_JUMP => &[],
        // 抄出内容：复制、导出原图、提取印章（`render.region` 只给它用）
        method::CLIPBOARD_COPY
        | method::OBJ_IMAGE_SOURCE
        | method::OBJ_EXPORT_IMAGE
        | method::RENDER_REGION => &[Copy],
        // 写出几页：提取、拆分、导出图片要复制，打印要打印
        method::PAGE_EXTRACT => match purpose {
            ExtractPurpose::Copy => &[Copy],
            ExtractPurpose::Print => &[Print],
        },
        // 改内容
        method::EDIT_TRANSFORM
        | method::EDIT_TRANSFORM_EACH
        | method::EDIT_SET_TEXT
        | method::EDIT_SET_TEXT_FONT
        | method::EDIT_SET_STYLE
        | method::EDIT_Z_ORDER
        | method::EDIT_DELETE
        | method::EDIT_PASTE
        | method::EDIT_DUPLICATE
        | method::EDIT_GROUP
        | method::EDIT_UNGROUP
        | method::EDIT_REGROUP
        | method::EDIT_SET_META
        | method::EDIT_EXPLODE_FORM
        | method::EDIT_CROP_IMAGE
        | method::EDIT_SET_CLIP
        | method::EDIT_REPLACE_IMAGE
        | method::EDIT_INSERT_SHAPE
        | method::COMP_PLACE
        | method::COMP_PLACE_IMAGE
        | method::COMP_PLACE_SEAM_SEAL
        | method::COMP_UPDATE
        | method::COMP_SET_FIELD
        | method::COMP_SET_TAB_ORDER
        | method::COMP_DISSOLVE
        | method::PAGE_DESKEW
        | method::OCR_APPLY_LAYER
        | method::OCR_APPLY_LAYERS
        | method::ANNOT_MOVE
        | method::ANNOT_DELETE => &[Modify],
        // 动页面
        method::PAGE_ROTATE
        | method::PAGE_SET_CROP_BOX
        | method::PAGE_DELETE
        | method::PAGE_INSERT
        | method::PAGE_MOVE => &[Assemble],
        // 批量生成（按序号、按表格）：改模板里的内容，再抄出好多份；按表格检查时预览要读出模板里组件的内容
        method::BATCH_PREPARE | method::BATCH_PREPARE_TABLE | method::BATCH_CHECK_TABLE => {
            &[Modify, Copy]
        }
        _ => return None,
    };
    Some(list)
}

#[cfg(test)]
mod tests {
    use magpdf_ipc::messages::{DocPermissions, PrintPermission};

    use super::*;

    /// 现在的权限下拦下来的方法（`page.extract` 按 `purpose`），按协议里的先后。
    fn blocked(permissions: DocPermissions, purpose: ExtractPurpose) -> Vec<&'static str> {
        method::ALL
            .iter()
            .filter(|(_, name)| {
                permissions
                    .require(needs(name, purpose).unwrap_or_default())
                    .is_err()
            })
            .map(|&(_, name)| name)
            .collect()
    }

    fn without(change: impl FnOnce(&mut DocPermissions)) -> DocPermissions {
        let mut permissions = DocPermissions::ALL;
        change(&mut permissions);
        permissions
    }

    #[test]
    fn every_method_in_the_protocol_is_listed() {
        for (constant, name) in method::ALL {
            assert!(
                needs(name, ExtractPurpose::Copy).is_some(),
                "method::{constant}（{name}）没写要什么权限：不用查的也要写"
            );
        }
        assert_eq!(needs("edit.somethingNew", ExtractPurpose::Copy), None);
    }

    #[test]
    fn a_fully_permitted_document_is_never_refused() {
        for purpose in [ExtractPurpose::Copy, ExtractPurpose::Print] {
            assert_eq!(blocked(DocPermissions::ALL, purpose), Vec::<&str>::new());
        }
    }

    #[test]
    fn each_missing_permission_blocks_exactly_these_methods() {
        let modify = [
            "edit.transform",
            "edit.transformEach",
            "edit.setText",
            "edit.setTextFont",
            "edit.setStyle",
            "edit.zOrder",
            "edit.delete",
            "edit.paste",
            "edit.duplicate",
            "edit.group",
            "edit.ungroup",
            "edit.regroup",
            "edit.setMeta",
            "edit.explodeForm",
            "edit.cropImage",
            "edit.setClip",
            "edit.replaceImage",
            "edit.insertShape",
            "comp.place",
            "comp.placeImage",
            "comp.placeSeamSeal",
            "comp.update",
            "comp.setField",
            "comp.setTabOrder",
            "comp.dissolve",
            "page.deskew",
            "batch.prepare",
            "batch.prepareTable",
            "batch.checkTable",
            "ocr.applyLayer",
            "ocr.applyLayers",
            "annot.move",
            "annot.delete",
        ];
        let assemble = [
            "page.rotate",
            "page.setCropBox",
            "page.delete",
            "page.insert",
            "page.move",
        ];
        let copy = [
            "obj.imageSource",
            "obj.exportImage",
            "clipboard.copy",
            "page.extract",
            "batch.prepare",
            "batch.prepareTable",
            "batch.checkTable",
            "render.region",
        ];
        let sorted = |mut names: Vec<&'static str>| {
            names.sort_unstable();
            names
        };
        for (permissions, expected) in [
            (without(|p| p.modify = false), modify.to_vec()),
            (without(|p| p.assemble = false), assemble.to_vec()),
            (without(|p| p.copy = false), copy.to_vec()),
            (without(|p| p.print = PrintPermission::None), Vec::new()),
            (without(|p| p.print = PrintPermission::Low), Vec::new()),
        ] {
            assert_eq!(
                sorted(blocked(permissions, ExtractPurpose::Copy)),
                sorted(expected),
                "{permissions:?}"
            );
        }
        // 打印的快照只看打印权限；只许低质量也算能打
        let no_print = without(|p| p.print = PrintPermission::None);
        assert_eq!(blocked(no_print, ExtractPurpose::Print), ["page.extract"]);
        let low = without(|p| p.print = PrintPermission::Low);
        assert_eq!(blocked(low, ExtractPurpose::Print), Vec::<&str>::new());
        let no_copy = without(|p| p.copy = false);
        assert!(!blocked(no_copy, ExtractPurpose::Print).contains(&"page.extract"));
    }
}
