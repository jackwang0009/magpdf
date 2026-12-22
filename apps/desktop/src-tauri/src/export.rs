//! 导出为图片（《接口协议》12.3，方案 9.1）：主进程这边的两个命令。和打印一个做法：问好存到哪里，请引擎用
//! `page.extract` 把要导出的页写成快照（放在打印快照那个临时目录里），起任务进程（[`crate::batch_job`]）一页画一张。
//!
//! - `export_images`：检查参数；一张图弹“另存为”，几张图选文件夹（[`OUTPUT_ENV`] 有值时不弹，测试用）；返回任务
//!   编号、张数和给用户看的名字，进度和结果走 `job.*` 事件。
//! - `export_reveal`：在资源管理器里选中某次导出的第一张图。路径一直在主进程手里，界面只给任务编号。
//!
//! 几张图时文件名是 `文档名-页号.png`（页号按这一批最大的补齐位数），绝不覆盖：有一个重名就整批加 ` (2)`、
//! ` (3)`……单张时“另存为”自己问过要不要覆盖。不能存进模板库和草稿目录。日志里不记路径和文件名。

use std::collections::{BTreeSet, HashSet};
use std::io;
use std::path::{Path, PathBuf};

use magpdf_ipc::messages::{
    DocInfo, ErrorCode, ExportFormat, ExportImagesParams, ExportImagesStarted, JobKind, JobSpec,
    PageExtractParams, PageExtractResult, RENDER_REGION_DPI_MAX, RENDER_REGION_DPI_MIN, RpcError,
    method,
};
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::app::Shell;
use crate::batch_job::{self, JobResult};
use crate::{printing, reveal};

/// 测试用：设了这个环境变量就不弹对话框，一张图直接写到它指的文件，几张图写进它指的文件夹。平时不用设。
pub(crate) const OUTPUT_ENV: &str = "MAGPDF_EXPORT_OUTPUT";

/// 一次最多导出多少页。
const MAX_PAGES: usize = 100_000;

/// 图片名里文档名最多留多长（UTF-16 单位，Windows 的文件名最长 255 个）。
const MAX_STEM_UNITS: usize = 120;

/// 整批重名时最多试到 ` (1000)`。
const MAX_SUFFIX: u32 = 1000;

/// 存到哪里。
#[derive(Debug, PartialEq, Eq)]
enum Target {
    /// 只出一张图：这个文件。
    File(PathBuf),
    /// 出几张图：这个文件夹。
    Folder(PathBuf),
}

/// 参数不对，说明原样给用户看。
fn invalid(message: impl Into<String>) -> RpcError {
    RpcError::new(ErrorCode::InvalidArgument, message)
}

/// 命令 `export_images`：见模块说明。用户取消了选位置返回 `None`。
pub(crate) async fn export_images(
    app: AppHandle,
    window: WebviewWindow,
    engine: PathBuf,
    params: ExportImagesParams,
) -> Result<Option<ExportImagesStarted>, RpcError> {
    check_params(&params)?;
    let only = visible_only(&params)?;
    let shell = app.state::<Shell>();
    let docs = shell.docs();
    let doc = docs
        .iter()
        .find(|doc| doc.doc_id == params.doc_id)
        .ok_or_else(|| invalid("这份文档没有打开"))?;
    let Some(target) = choose_target(&window, &shell, &docs, doc, &params).await? else {
        return Ok(None);
    };

    // 只导出几个对象时，它们在快照里排第几也靠 `page.extract` 的 `hidden` 问
    let ids = only.clone().unwrap_or_else(|| params.hidden.clone());
    let (scratch, value) = printing::snapshot(&shell, |path| {
        let request = PageExtractParams {
            doc_id: params.doc_id,
            page_ids: params.page_ids.clone(),
            path: path.to_owned(),
            hidden: ids,
        };
        let request = serde_json::to_value(request)
            .map_err(|_| ErrorCode::Internal.error_with("导出快照的参数编不出来"))?;
        Ok((method::PAGE_EXTRACT, request))
    })
    .await?;
    let extracted: PageExtractResult = serde_json::from_value(value)
        .map_err(|e| ErrorCode::Internal.error_with(format!("page.extract 的返回值看不懂：{e}")))?;
    let (hidden, only) = match only {
        None => (extracted.hidden, None),
        Some(_) => {
            // 选区是界面记的，可能比文档慢一步：对不上序号的当没有，一个都对不上才报错
            let found = extracted.hidden.into_iter().next().unwrap_or_default();
            if found.is_empty() {
                return Err(invalid("要导出的对象已经不在这一页上了，请重新选择"));
            }
            (Vec::new(), Some(found))
        }
    };

    // 文件名到起任务前才定：离写文件越近，中间冒出同名文件的机会越小
    let (files, name) = output_files(target, doc, &params)?;
    let source = scratch.source();
    let spec = JobSpec::ExportImages {
        source: source.to_string_lossy().into_owned(),
        files: files
            .iter()
            .map(|file| file.to_string_lossy().into_owned())
            .collect(),
        format: params.format,
        dpi: params.dpi,
        quality: params.quality,
        backdrop: params.backdrop,
        hidden,
        only,
    };
    let count = u32::try_from(files.len()).unwrap_or(u32::MAX);
    let result = JobResult::Images {
        scratch: scratch.release(),
        files,
    };
    let job_id = batch_job::launch(
        app.clone(),
        &engine,
        &spec,
        result,
        source,
        JobKind::ExportImages,
    )?;
    Ok(Some(ExportImagesStarted {
        job_id,
        files: count,
        name,
    }))
}

/// 命令 `export_reveal`：在资源管理器里选中这次导出的第一张图。任务还没做完、没做成、没有这个任务时报错。
pub(crate) fn export_reveal(shell: &Shell, job_id: u32) -> Result<(), RpcError> {
    let image = shell
        .jobs
        .exported_image(job_id)
        .ok_or_else(|| invalid("这个导出任务还没做完，或者没有这个任务"))?;
    if !image.is_file() {
        return Err(RpcError::new(
            ErrorCode::FileNotFound,
            "图片已经不在原来的地方了",
        ));
    }
    reveal::in_explorer(&image)
        .map_err(|error| ErrorCode::Internal.error_with(format!("打不开资源管理器：{error}")))
}

fn check_params(params: &ExportImagesParams) -> Result<(), RpcError> {
    let pages = params.page_ids.len();
    if pages == 0 {
        return Err(invalid("没有要导出的页面"));
    }
    if pages > MAX_PAGES {
        return Err(invalid(format!("一次最多导出 {MAX_PAGES} 页")));
    }
    if params.page_numbers.len() != pages || params.page_numbers.contains(&0) {
        return Err(invalid("页号和要导出的页对不上"));
    }
    let distinct = |values: &[u32]| values.iter().collect::<HashSet<_>>().len() == values.len();
    if !distinct(&params.page_ids) || !distinct(&params.page_numbers) {
        return Err(invalid("要导出的页重复了"));
    }
    if !params.only.is_empty() && pages != 1 {
        return Err(invalid("只导出选中的对象时只能有一页"));
    }
    if !(RENDER_REGION_DPI_MIN..=RENDER_REGION_DPI_MAX).contains(&params.dpi) {
        return Err(invalid(format!(
            "分辨率要在 {RENDER_REGION_DPI_MIN}–{RENDER_REGION_DPI_MAX} dpi 之间"
        )));
    }
    if params.format == ExportFormat::Jpeg && !(1..=100).contains(&params.quality) {
        return Err(invalid("JPEG 质量要在 1–100 之间"));
    }
    Ok(())
}

/// 只导出几个对象时实际要导出的那几个：去掉隐藏着的。导出整页返回 `None`。
fn visible_only(params: &ExportImagesParams) -> Result<Option<Vec<u64>>, RpcError> {
    if params.only.is_empty() {
        return Ok(None);
    }
    let hidden: HashSet<u64> = params.hidden.iter().copied().collect();
    let visible: BTreeSet<u64> = params
        .only
        .iter()
        .copied()
        .filter(|id| !hidden.contains(id))
        .collect();
    if visible.is_empty() {
        return Err(invalid("选中的对象都处于隐藏状态，没有可以导出的内容"));
    }
    Ok(Some(visible.into_iter().collect()))
}

/// 问存到哪里：只出一张弹“另存为”（系统对话框自己会问要不要覆盖），几张选文件夹；设了 [`OUTPUT_ENV`] 直接用它
///（测试用）。用户取消返回 `None`。不能存进模板库和草稿目录，单张也不能存到正开着的文档上。
async fn choose_target(
    window: &WebviewWindow,
    shell: &Shell,
    docs: &[DocInfo],
    doc: &DocInfo,
    params: &ExportImagesParams,
) -> Result<Option<Target>, RpcError> {
    let single = params.page_ids.len() == 1;
    let chosen = printing::output_override(std::env::var_os(OUTPUT_ENV));
    let chosen = if let Some(path) = chosen {
        std::path::absolute(&path).map_err(|_| invalid("导出的位置不对"))?
    } else {
        let mut dialog = rfd::AsyncFileDialog::new().set_parent(window);
        // 从文档所在的目录开始（草稿除外）
        if doc.draft != Some(true)
            && let Some(dir) = Path::new(&doc.path).parent()
        {
            dialog = dialog.set_directory(dir);
        }
        let file = if single {
            dialog = dialog
                .set_title("导出为图片")
                .set_file_name(default_name(doc, params));
            dialog = match params.format {
                ExportFormat::Png => dialog.add_filter("PNG 图片", &["png"]),
                ExportFormat::Jpeg => dialog.add_filter("JPEG 图片", &["jpg", "jpeg"]),
            };
            dialog.save_file().await
        } else {
            dialog.set_title("导出到哪个文件夹").pick_folder().await
        };
        let Some(file) = file else {
            return Ok(None);
        };
        file.path().to_path_buf()
    };

    let target = if single {
        let path = with_extension(chosen.clone(), params.format);
        // 补了扩展名才成了已有的文件：“另存为”没有问过能不能覆盖
        if path != chosen && path.exists() {
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            return Err(invalid(format!("已经有 {name} 了，请换一个文件名")));
        }
        Target::File(path)
    } else {
        if !chosen.is_dir() {
            return Err(invalid("要存进去的文件夹不在了"));
        }
        Target::Folder(chosen)
    };
    let path = match &target {
        Target::File(path) | Target::Folder(path) => path,
    };
    if shell.templates.protects(path) {
        return Err(invalid("请在模板库和草稿目录之外保存"));
    }
    if let Target::File(path) = &target {
        let wanted = path.to_string_lossy().to_lowercase();
        if docs.iter().any(|doc| doc.path.to_lowercase() == wanted) {
            return Err(invalid("这份文件正开着，请换一个文件名"));
        }
    }
    // 登记成私密串：以后日志里出现这个路径、文件名都会被换掉（方案 13.4）
    magpdf_diag::scrub::note_private_path(path);
    Ok(Some(target))
}

/// 要写的文件（和 `params.page_ids` 一一对应）和给用户看的名字。
fn output_files(
    target: Target,
    doc: &DocInfo,
    params: &ExportImagesParams,
) -> Result<(Vec<PathBuf>, String), RpcError> {
    let name_of = |path: &Path| {
        path.file_name().map_or_else(
            || path.to_string_lossy().into_owned(),
            |name| name.to_string_lossy().into_owned(),
        )
    };
    match target {
        Target::File(path) => {
            let name = name_of(&path);
            Ok((vec![path], name))
        }
        Target::Folder(folder) => {
            // 查不清有没有这个文件时当作有
            let taken = |path: &Path| !matches!(path.symlink_metadata(), Err(e) if e.kind() == io::ErrorKind::NotFound);
            let files = batch_files(
                &folder,
                &image_stem(&doc.title),
                &params.page_numbers,
                extension(params.format),
                taken,
            )
            .ok_or_else(|| invalid("这个文件夹里重名的图片太多了，请换一个文件夹"))?;
            Ok((files, name_of(&folder)))
        }
    }
}

/// 几张图的文件名 `stem-页号.扩展名`，页号按最大的补齐位数；有一个已经在（`taken`），整批加 ` (2)`、` (3)`……
fn batch_files(
    folder: &Path,
    stem: &str,
    numbers: &[u32],
    extension: &str,
    taken: impl Fn(&Path) -> bool,
) -> Option<Vec<PathBuf>> {
    let width = numbers.iter().max()?.to_string().len();
    (1..=MAX_SUFFIX).find_map(|round| {
        let suffix = if round == 1 {
            String::new()
        } else {
            format!(" ({round})")
        };
        let files: Vec<PathBuf> = numbers
            .iter()
            .map(|number| folder.join(format!("{stem}-{number:0width$}{suffix}.{extension}")))
            .collect();
        (!files.iter().any(|file| taken(file))).then_some(files)
    })
}

/// “另存为”里默认的文件名：多页文档只导出一页时带上页号；只导出选中的对象、单页文档就用文档名。
fn default_name(doc: &DocInfo, params: &ExportImagesParams) -> String {
    let stem = image_stem(&doc.title);
    let extension = extension(params.format);
    match params.page_numbers.first() {
        Some(number) if params.only.is_empty() && doc.page_count > 1 => {
            format!("{stem}-{number}.{extension}")
        }
        _ => format!("{stem}.{extension}"),
    }
}

/// 文档名（去掉扩展名）当图片名的开头：去掉 Windows 文件名里不能用的字符和头尾的空格、结尾的点，太长的截短；什么
/// 都不剩就叫“未命名”。
fn image_stem(title: &str) -> String {
    let stem = match title.rsplit_once('.') {
        Some((stem, extension)) if extension.eq_ignore_ascii_case("pdf") => stem,
        _ => title,
    };
    let mut units = 0;
    let cleaned: String = stem
        .chars()
        .filter(|&c| !c.is_control() && !r#"<>:"/\|?*"#.contains(c))
        .take_while(|c| {
            units += c.len_utf16();
            units <= MAX_STEM_UNITS
        })
        .collect();
    let cleaned = cleaned.trim().trim_end_matches(['.', ' ']);
    if cleaned.is_empty() {
        return "未命名".to_owned();
    }
    // CON、NUL、COM1 这些名字（第一个点之前是它就算，带扩展名也一样）Windows 当设备用，做不了文件名
    let device = cleaned.split('.').next().unwrap_or_default().trim_end();
    let upper = device.to_ascii_uppercase();
    let numbered = |prefix: &str| {
        upper
            .strip_prefix(prefix)
            .is_some_and(|rest| matches!(rest.as_bytes(), [b'1'..=b'9']))
    };
    if ["CON", "PRN", "AUX", "NUL"].contains(&upper.as_str()) || numbered("COM") || numbered("LPT")
    {
        return format!("{device}_{}", &cleaned[device.len()..]);
    }
    cleaned.to_owned()
}

fn extension(format: ExportFormat) -> &'static str {
    match format {
        ExportFormat::Png => "png",
        ExportFormat::Jpeg => "jpg",
    }
}

/// 扩展名和格式对不上（或者没写）时补一个对的。
fn with_extension(path: PathBuf, format: ExportFormat) -> PathBuf {
    let written = path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase);
    let fits = matches!(
        (format, written.as_deref()),
        (ExportFormat::Png, Some("png")) | (ExportFormat::Jpeg, Some("jpg" | "jpeg"))
    );
    if fits {
        return path;
    }
    let mut name = path.into_os_string();
    name.push(".");
    name.push(extension(format));
    PathBuf::from(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(pages: &[u32]) -> ExportImagesParams {
        ExportImagesParams {
            doc_id: 1,
            page_ids: pages.iter().map(|number| number - 1).collect(),
            page_numbers: pages.to_vec(),
            hidden: Vec::new(),
            only: Vec::new(),
            format: ExportFormat::Png,
            dpi: 300,
            quality: 90,
            backdrop: true,
        }
    }

    fn message(result: Result<(), RpcError>) -> String {
        result.unwrap_err().message
    }

    #[test]
    fn parameters_that_make_no_sense_are_rejected() {
        assert!(check_params(&params(&[1, 2])).is_ok());
        let mut bad = params(&[]);
        assert_eq!(message(check_params(&bad)), "没有要导出的页面");
        bad = params(&[1, 2]);
        bad.page_numbers = vec![1];
        assert_eq!(message(check_params(&bad)), "页号和要导出的页对不上");
        bad = params(&[1, 2]);
        bad.page_ids = vec![0, 0];
        assert_eq!(message(check_params(&bad)), "要导出的页重复了");
        bad = params(&[1, 2]);
        bad.only = vec![5];
        assert_eq!(message(check_params(&bad)), "只导出选中的对象时只能有一页");
        for dpi in [35, 1201] {
            bad = params(&[1]);
            bad.dpi = dpi;
            assert!(message(check_params(&bad)).contains("36–1200"), "{dpi}");
        }
        bad = params(&[1]);
        bad.quality = 0;
        // PNG 不管质量
        assert!(check_params(&bad).is_ok());
        bad.format = ExportFormat::Jpeg;
        assert!(message(check_params(&bad)).contains("1–100"));
    }

    #[test]
    fn hidden_objects_are_not_exported_even_when_selected() {
        let mut all = params(&[1]);
        assert_eq!(visible_only(&all).unwrap(), None);
        all.only = vec![7, 3, 7, 9];
        all.hidden = vec![9, 100];
        assert_eq!(visible_only(&all).unwrap(), Some(vec![3, 7]));
        all.hidden = vec![3, 7, 9];
        assert!(visible_only(&all).unwrap_err().message.contains("隐藏"));
    }

    #[test]
    fn page_numbers_are_padded_to_the_largest_and_a_clash_moves_the_whole_batch() {
        let folder = Path::new(r"D:\图");
        let files = |taken: &[&str]| {
            let taken: Vec<PathBuf> = taken.iter().map(|name| folder.join(name)).collect();
            batch_files(folder, "标签", &[3, 12, 110], "png", |file| {
                taken.iter().any(|taken| taken == file)
            })
            .unwrap()
            .into_iter()
            .map(|file| file.file_name().unwrap().to_str().unwrap().to_owned())
            .collect::<Vec<_>>()
        };
        assert_eq!(files(&[]), ["标签-003.png", "标签-012.png", "标签-110.png"]);
        assert_eq!(
            files(&["标签-012.png"]),
            ["标签-003 (2).png", "标签-012 (2).png", "标签-110 (2).png"]
        );
        assert_eq!(
            files(&["标签-012.png", "标签-110 (2).png"]),
            ["标签-003 (3).png", "标签-012 (3).png", "标签-110 (3).png"]
        );
        assert!(batch_files(folder, "a", &[1], "png", |_| true).is_none());
    }

    #[test]
    fn the_document_name_becomes_a_legal_file_name() {
        for (title, stem) in [
            ("标签.pdf", "标签"),
            ("Box.Label.PDF", "Box.Label"),
            ("提单 v1.2", "提单 v1.2"),
            (r#"a<b>c:d"e/f\g|h?i*j.pdf"#, "abcdefghij"),
            (" 结尾有点 . . .pdf", "结尾有点"),
            ("??.pdf", "未命名"),
            ("con.pdf", "con_"),
            ("LPT3.x.pdf", "LPT3_.x"),
            ("COM10.pdf", "COM10"),
        ] {
            assert_eq!(image_stem(title), stem, "{title}");
        }
        let long = "长".repeat(300);
        assert_eq!(image_stem(&long).chars().count(), 120);
        // 按 UTF-16 算，代理对不切开
        let wide = "𠀀".repeat(100);
        assert_eq!(image_stem(&wide).chars().count(), 60);
    }

    #[test]
    fn the_saved_name_gets_the_extension_of_the_format() {
        let fixed = |path: &str, format| with_extension(PathBuf::from(path), format);
        for (path, format, expected) in [
            (r"D:\a.png", ExportFormat::Png, r"D:\a.png"),
            (r"D:\a.PNG", ExportFormat::Png, r"D:\a.PNG"),
            (r"D:\a.jpeg", ExportFormat::Jpeg, r"D:\a.jpeg"),
            (r"D:\a", ExportFormat::Jpeg, r"D:\a.jpg"),
            (r"D:\v1.2", ExportFormat::Png, r"D:\v1.2.png"),
            (r"D:\a.jpg", ExportFormat::Png, r"D:\a.jpg.png"),
        ] {
            assert_eq!(fixed(path, format), PathBuf::from(expected), "{path}");
        }
    }

    #[test]
    fn a_single_image_is_named_after_the_document_and_its_page() {
        let doc = |pages| DocInfo {
            doc_id: 1,
            path: r"D:\标签.pdf".to_owned(),
            title: "标签.pdf".to_owned(),
            version: 0,
            page_count: pages,
            page_width: 100.0,
            page_height: 100.0,
            unsaved: false,
            draft: None,
        };
        assert_eq!(default_name(&doc(1), &params(&[1])), "标签.png");
        assert_eq!(default_name(&doc(5), &params(&[3])), "标签-3.png");
        let mut only = params(&[3]);
        only.only = vec![1];
        only.format = ExportFormat::Jpeg;
        assert_eq!(default_name(&doc(5), &only), "标签.jpg");
    }
}
