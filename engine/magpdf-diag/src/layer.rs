//! `tracing` 的两层：
//!
//! - [`FileLayer`]：主进程把自己的日志事件写进日志文件（[`crate::logfile`]）。控制台上的输出是另一层
//!   （`fmt`，`MAGPDF_LOG` 管它），两层各管各的过滤，互不影响；
//! - [`ChildFileOnlyLayer`]：引擎、任务进程里的一层。它们的日志写在标准错误上，由主进程收进日志文件；
//!   控制台那一路受 `MAGPDF_LOG` 过滤，可日志文件里固定要有 info 以上，所以控制台不要的 info 以上事件也从
//!   标准错误送出去，行首加标记，主进程认出标记只写文件、不回显到控制台。

use std::fmt::{self, Write as _};
use std::io::Write as _;

use tracing::field::{Field, Visit};
use tracing::{Event, Level, Metadata, Subscriber};
use tracing_subscriber::layer::Context;
use tracing_subscriber::{EnvFilter, Layer};

use crate::logfile::{self, Source};

/// 子进程“只进日志”那一路写在标准错误上的行，行首的标记（ASCII 的记录分隔符）。控制台那一路（`fmt`）的行以
/// 时间或颜色码开头，不会以它开头。
pub const FILE_ONLY_MARK: char = '\u{1e}';

/// 把事件格式化成一行文字写进日志文件的一层。要和 `LevelFilter::INFO` 一起用（文件里固定记 info 以上）；
/// 写文件的那一边自己也只收 info 以上，这里不依赖调用方记得加。
#[derive(Debug, Clone, Copy)]
pub struct FileLayer {
    source: Source,
}

impl FileLayer {
    /// 这一层写出来的行标哪个来源。
    pub fn new(source: Source) -> Self {
        Self { source }
    }
}

impl<S: Subscriber> Layer<S> for FileLayer {
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let metadata = event.metadata();
        if is_noise(metadata) {
            return;
        }
        let mut fields = Fields::default();
        event.record(&mut fields);
        let target = fields
            .log_target
            .take()
            .unwrap_or_else(|| metadata.target().to_owned());
        logfile::record(*metadata.level(), self.source, &fields.into_text(&target));
    }
}

/// 子进程里的一层：info 以上、而控制台那一路（`MAGPDF_LOG` 管的 `fmt` 层）不输出的事件，也写到标准错误上，
/// 行首是 [`FILE_ONLY_MARK`]，样子是 `<标记><级别> <正文>`（正文多行就一行一个标记）。控制台那一路输出的事件不再
/// 重复送：主进程把它那一行收进日志文件。主进程收子进程标准错误的线程（[`crate::relay`]）认出标记：只写日志文件，
/// 不回显到控制台——控制台上看到的和以前一模一样，日志文件里却固定有 info 以上，不看 `MAGPDF_LOG`。
///
/// 要和 `LevelFilter::INFO` 一起用，免得为 debug、trace 事件白白走一遍这里。只在主进程收着标准错误的时候装
/// （主进程启动子进程时设了 [`crate::LOG_DIR_ENV`]）：从命令行直接运行引擎时没人读这些行，不装。
pub struct ChildFileOnlyLayer {
    /// 控制台那一路的过滤器（按同样的环境变量另建的一份），它会输出的事件这里不重复。
    console: EnvFilter,
    /// 写一批行的地方：平时是标准错误，测试里换成收集的。
    sink: Box<dyn Fn(&str) + Send + Sync>,
}

impl ChildFileOnlyLayer {
    /// `console` 是控制台那一路用的过滤器。行写到标准错误上。
    pub fn new(console: EnvFilter) -> Self {
        Self::with_sink(console, |text| {
            // 一次写完：别的线程的日志行不会插在中间；写不出去（主进程没了）不管
            let _ = std::io::stderr().lock().write_all(text.as_bytes());
        })
    }

    fn with_sink(console: EnvFilter, sink: impl Fn(&str) + Send + Sync + 'static) -> Self {
        Self {
            console,
            sink: Box::new(sink),
        }
    }
}

impl fmt::Debug for ChildFileOnlyLayer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ChildFileOnlyLayer").finish_non_exhaustive()
    }
}

impl<S: Subscriber> Layer<S> for ChildFileOnlyLayer {
    fn on_event(&self, event: &Event<'_>, ctx: Context<'_, S>) {
        let metadata = event.metadata();
        if *metadata.level() > Level::INFO
            || is_noise(metadata)
            || self.console.enabled(metadata, ctx)
        {
            return;
        }
        let mut fields = Fields::default();
        event.record(&mut fields);
        let target = fields
            .log_target
            .take()
            .unwrap_or_else(|| metadata.target().to_owned());
        (self.sink)(&file_only_lines(
            *metadata.level(),
            &fields.into_text(&target),
        ));
    }
}

/// 第三方库里太啰嗦、对查问题没用的 info 事件：ONNX Runtime 自己的日志（`ort::logging`，内存池怎么分配之类，
/// 一次识别就是几百行）不进日志文件，warn 以上照常记。日志文件只有 5 MB，不能让它们把有用的行挤掉。
fn is_noise(metadata: &Metadata<'_>) -> bool {
    let target = metadata.target();
    *metadata.level() > Level::WARN && (target == "ort" || target.starts_with("ort::"))
}

/// “只进日志”的行：`<标记><级别> <一行正文>\n`，正文有几行就几行。
pub fn file_only_lines(level: Level, text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 16);
    for line in text.lines() {
        out.push(FILE_ONLY_MARK);
        out.push_str(level.as_str());
        out.push(' ');
        out.push_str(line);
        out.push('\n');
    }
    out
}

/// 把 [`file_only_lines`] 的一行（不含换行符）读回来：行首标记去掉之后的 `级别 正文`。不是这个样子返回 `None`。
pub fn parse_file_only_line(line: &str) -> Option<(Level, &str)> {
    let rest = line.strip_prefix(FILE_ONLY_MARK)?;
    let (name, message) = rest.split_once(' ').unwrap_or((rest, ""));
    let level = match name {
        "ERROR" => Level::ERROR,
        "WARN" => Level::WARN,
        "INFO" => Level::INFO,
        _ => return None,
    };
    Some((level, message))
}

/// 事件里的字段：`message` 是正文，别的字段拼成 `名字=值`，`log` 库转进来的事件带着它原来的 target。
#[derive(Debug, Default)]
struct Fields {
    message: String,
    rest: String,
    log_target: Option<String>,
}

impl Fields {
    fn put(&mut self, field: &Field, text: String) {
        match field.name() {
            "message" => self.message = text,
            "log.target" => self.log_target = Some(text),
            // `log` 库转进来的事件还带着模块、文件、行号，用不着
            name if name.starts_with("log.") => {}
            name => {
                if !self.rest.is_empty() {
                    self.rest.push(' ');
                }
                let _ = write!(self.rest, "{name}={text}");
            }
        }
    }

    /// 拼成一行：第三方库（不是 `magpdf` 开头的 target）的事件前面带上 `[库名]`，看得出是谁说的。
    fn into_text(self, target: &str) -> String {
        let mut text = String::new();
        if !target.starts_with("magpdf") {
            let _ = write!(text, "[{target}] ");
        }
        text.push_str(&self.message);
        if !self.rest.is_empty() {
            if !self.message.is_empty() {
                text.push(' ');
            }
            text.push_str(&self.rest);
        }
        text
    }
}

impl Visit for Fields {
    fn record_str(&mut self, field: &Field, value: &str) {
        self.put(field, value.to_owned());
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        self.put(field, format!("{value:?}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracing_subscriber::filter::LevelFilter;
    use tracing_subscriber::layer::SubscriberExt;

    use crate::logfile::{LogFile, MAX_LOG_BYTES};
    use crate::scrub::Scrubber;

    /// 事件格式化出来的文字（不经过日志文件）。
    fn rendered(emit: impl FnOnce()) -> Vec<String> {
        use std::sync::{Arc, Mutex};

        #[derive(Clone, Default)]
        struct Collect(Arc<Mutex<Vec<String>>>);

        impl<S: Subscriber> Layer<S> for Collect {
            fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
                let mut fields = Fields::default();
                event.record(&mut fields);
                let target = fields
                    .log_target
                    .take()
                    .unwrap_or_else(|| event.metadata().target().to_owned());
                if let Ok(mut lines) = self.0.lock() {
                    lines.push(fields.into_text(&target));
                }
            }
        }

        let collect = Collect::default();
        let subscriber = tracing_subscriber::registry().with(collect.clone());
        tracing::subscriber::with_default(subscriber, emit);
        collect
            .0
            .lock()
            .map(|lines| lines.clone())
            .unwrap_or_default()
    }

    #[test]
    fn the_message_comes_first_then_the_other_fields() {
        let lines = rendered(|| {
            tracing::info!(pid = 12, restored = 0, "引擎启动");
        });
        assert_eq!(lines.len(), 1);
        assert!(
            lines[0].ends_with("引擎启动 pid=12 restored=0"),
            "{}",
            lines[0]
        );
    }

    #[test]
    fn display_wrapped_values_have_no_quotes() {
        let lines = rendered(|| {
            let error = std::io::Error::other("坏了");
            tracing::warn!(%error, "写失败");
        });
        assert!(lines[0].ends_with("写失败 error=坏了"), "{}", lines[0]);
    }

    #[test]
    fn events_end_up_in_the_log_file_at_info_and_above() {
        let dir = std::env::temp_dir().join(format!(
            "magpdf-diag-layer-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::SystemTime::UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos())
        ));
        let scrubber: &'static Scrubber = Box::leak(Box::new(Scrubber::new()));
        let file = LogFile::create_in(&dir, MAX_LOG_BYTES, scrubber).unwrap();
        // 全局的日志文件只能建一次，这里直接用 `LogFile::write` 走一遍和层一样的格式化
        let lines = rendered(|| {
            tracing::debug!("不记");
            tracing::error!(path = "D:\\a.pdf", "出错了");
        });
        assert_eq!(lines.len(), 2);
        file.write(Level::ERROR, Source::Main, &lines[1]);
        let text = std::fs::read_to_string(file.path()).unwrap();
        assert!(text.contains("出错了 path=<路径>.pdf"), "{text}");
        let _ = std::fs::remove_dir_all(&dir);
        // 过滤器的类型能和层一起用
        let _ = tracing_subscriber::registry()
            .with(FileLayer::new(Source::Main).with_filter(LevelFilter::INFO));
    }

    #[test]
    fn file_only_lines_carry_the_mark_and_the_level() {
        let text = file_only_lines(Level::INFO, "引擎已启动 pid=7");
        assert_eq!(text, "\u{1e}INFO 引擎已启动 pid=7\n");
        let line = text.trim_end_matches('\n');
        assert_eq!(
            parse_file_only_line(line),
            Some((Level::INFO, "引擎已启动 pid=7"))
        );
    }

    #[test]
    fn a_multi_line_text_gets_a_mark_on_every_line() {
        let text = file_only_lines(Level::WARN, "第一行\n第二行");
        assert_eq!(text, "\u{1e}WARN 第一行\n\u{1e}WARN 第二行\n");
        // 每一行都能单独读回来，没有哪一行会被当成普通的控制台行
        for line in text.lines() {
            assert!(parse_file_only_line(line).is_some(), "{line:?}");
        }
    }

    #[test]
    fn ordinary_console_lines_are_not_file_only_lines() {
        assert_eq!(
            parse_file_only_line("2026-12-17T10:00:00Z  INFO 引擎启动"),
            None
        );
        assert_eq!(parse_file_only_line("\u{1e}DEBUG 不会有这一级"), None);
        assert_eq!(parse_file_only_line(""), None);
    }

    /// 跑一遍四个事件，返回走了“只进日志”那一路的行。
    fn file_only_output(console: &str) -> Vec<String> {
        use std::sync::{Arc, Mutex};
        let sent: Arc<Mutex<Vec<String>>> = Arc::default();
        let sink = {
            let sent = Arc::clone(&sent);
            move |text: &str| sent.lock().unwrap().push(text.to_owned())
        };
        let layer = ChildFileOnlyLayer::with_sink(EnvFilter::new(console), sink);
        let subscriber = tracing_subscriber::registry().with(layer.with_filter(LevelFilter::INFO));
        tracing::subscriber::with_default(subscriber, || {
            tracing::info!(pid = 7, "info 事件");
            tracing::warn!("warn 事件");
            tracing::error!("error 事件");
            tracing::debug!("debug 事件");
        });
        sent.lock().unwrap().clone()
    }

    #[test]
    fn onnx_runtime_chatter_stays_out_of_the_file_but_its_warnings_do_not() {
        use std::sync::{Arc, Mutex};
        let sent: Arc<Mutex<Vec<String>>> = Arc::default();
        let sink = {
            let sent = Arc::clone(&sent);
            move |text: &str| sent.lock().unwrap().push(text.to_owned())
        };
        let layer = ChildFileOnlyLayer::with_sink(EnvFilter::new("off"), sink);
        let subscriber = tracing_subscriber::registry().with(layer.with_filter(LevelFilter::INFO));
        tracing::subscriber::with_default(subscriber, || {
            tracing::info!(target: "ort::logging", "Reserving memory in BFCArena");
            tracing::warn!(target: "ort::logging", "有警告");
            tracing::info!(target: "ortho::x", "名字像但不是 ort");
        });
        assert_eq!(
            *sent.lock().unwrap(),
            [
                "\u{1e}WARN [ort::logging] 有警告\n",
                "\u{1e}INFO [ortho::x] 名字像但不是 ort\n"
            ]
        );
    }

    #[test]
    fn only_what_the_console_filter_drops_goes_through_the_file_only_layer() {
        // 控制台只要 warn 以上：info 事件控制台不输出，走“只进日志”；warn、error 控制台已经有了，不重复；debug 不到 info
        assert_eq!(file_only_output("warn"), ["\u{1e}INFO info 事件 pid=7\n"]);
        // 控制台全要：一个都不用走
        assert!(file_only_output("info").is_empty());
        assert!(file_only_output("debug").is_empty());
        // 控制台什么都不要（`MAGPDF_LOG=off`）：info 以上都走，debug 照样不走
        assert_eq!(
            file_only_output("off"),
            [
                "\u{1e}INFO info 事件 pid=7\n",
                "\u{1e}WARN warn 事件\n",
                "\u{1e}ERROR error 事件\n"
            ]
        );
    }
}
