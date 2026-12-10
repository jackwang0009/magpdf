//! 稳定版工具链上长时间跑模糊测试（没有覆盖率引导；有 nightly 时用 `fuzz/` 的 libFuzzer）：
//!
//! ```text
//! cargo run -p magpdf-fuzz --profile fuzz -- all --seconds 600
//! cargo run -p magpdf-fuzz --profile fuzz -- content_rewrite --seconds 60 --seed 7
//! cargo run -p magpdf-fuzz --profile fuzz -- --write-seeds fuzz/corpus
//! ```
//!
//! `--write-seeds 目录` 只把每个目标的种子（含回归输入）写进 `目录/<目标>/`，给 libFuzzer 当起始语料。
//! `<目标> --replay 文件或目录` 只把给的输入（目录里 `.txt` 以外的文件）在这个目标上跑一遍，报告结果。
//!
//! 找到的输入存进 `tests/out/fuzz/<目标>/`。一个输入跑了超过 `--timeout` 秒（默认 10）也算问题，存成
//! `timeout-*` 之后整个程序退出（卡住的输入没法从里面打断）。有发现时退出码为 1。

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use magpdf_fuzz::mutate::Rng;
use magpdf_fuzz::{Finding, TARGETS, Target, fuzz, save_finding, seeds, target};

struct Options {
    targets: Vec<&'static Target>,
    seconds: u64,
    seed: u64,
    timeout: u64,
    write_seeds: Option<std::path::PathBuf>,
    replay: Option<std::path::PathBuf>,
}

fn parse() -> Result<Options, String> {
    let mut args = std::env::args().skip(1);
    let mut options = Options {
        targets: TARGETS.iter().collect(),
        seconds: 60,
        seed: 1,
        timeout: 10,
        write_seeds: None,
        replay: None,
    };
    let number = |value: Option<String>, name: &str| {
        value
            .and_then(|text| text.parse::<u64>().ok())
            .ok_or_else(|| format!("{name} 后面要跟一个数"))
    };
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--seconds" => options.seconds = number(args.next(), "--seconds")?,
            "--seed" => options.seed = number(args.next(), "--seed")?,
            "--timeout" => options.timeout = number(args.next(), "--timeout")?,
            "--replay" => {
                options.replay = Some(args.next().ok_or("--replay 后面要跟一个文件或目录")?.into());
            }
            "--write-seeds" => {
                options.write_seeds =
                    Some(args.next().ok_or("--write-seeds 后面要跟一个目录")?.into());
            }
            "all" => options.targets = TARGETS.iter().collect(),
            name => {
                let found = target(name).ok_or_else(|| {
                    let names: Vec<_> = TARGETS.iter().map(|t| t.name).collect();
                    format!("没有目标 {name}，有：{}", names.join("、"))
                })?;
                options.targets = vec![found];
            }
        }
    }
    Ok(options)
}

/// 正在跑的输入：开始的时刻、目标、输入。
type Running = Arc<Mutex<Option<(Instant, &'static str, Vec<u8>)>>>;

/// 看门狗：一个输入跑得太久就存下来，退出整个程序。
fn start_watchdog(running: Running, timeout: Duration) {
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_millis(500));
            let stuck = running.lock().ok().and_then(|slot| {
                slot.as_ref()
                    .filter(|(started, _, _)| started.elapsed() > timeout)
                    .map(|(_, name, input)| (*name, input.clone()))
            });
            if let Some((name, input)) = stuck {
                let finding = Finding {
                    target: name,
                    input,
                    message: format!("一个输入跑了超过 {} 秒", timeout.as_secs()),
                };
                match save_finding("timeout", &finding) {
                    Ok(path) => eprintln!("{name}：超时，输入存在 {}", path.display()),
                    Err(error) => eprintln!("{name}：超时，输入没存下来：{error}"),
                }
                std::process::exit(1);
            }
        }
    });
}

/// 把种子写成一个个文件，文件名是内容的指纹。
fn write_seeds(dir: &std::path::Path, targets: &[&'static Target]) -> std::io::Result<()> {
    for target in targets {
        let target_dir = dir.join(target.name);
        std::fs::create_dir_all(&target_dir)?;
        let seeds = seeds::all(target);
        for seed in &seeds {
            std::fs::write(target_dir.join(magpdf_fuzz::fingerprint(seed)), seed)?;
        }
        println!(
            "{:<18} {:>5} 个种子 → {}",
            target.name,
            seeds.len(),
            target_dir.display()
        );
    }
    Ok(())
}

/// 把给的输入在一个目标上跑一遍。返回出问题的个数。
fn replay(target: &Target, path: &std::path::Path) -> std::io::Result<usize> {
    let mut files = if path.is_dir() {
        std::fs::read_dir(path)?
            .flatten()
            .map(|entry| entry.path())
            .filter(|file| file.is_file() && file.extension().is_none_or(|ext| ext != "txt"))
            .collect()
    } else {
        vec![path.to_path_buf()]
    };
    files.sort();
    let mut failed = 0;
    for file in files {
        let input = std::fs::read(&file)?;
        match magpdf_fuzz::run_one(target, &input) {
            Ok(()) => println!("通过  {}", file.display()),
            Err(message) => {
                failed += 1;
                println!(
                    "出错  {}\n      {}",
                    file.display(),
                    message.replace('\n', "\n      ")
                );
            }
        }
    }
    Ok(failed)
}

fn main() {
    let options = match parse() {
        Ok(options) => options,
        Err(message) => {
            eprintln!("{message}");
            std::process::exit(2);
        }
    };
    if let Some(path) = &options.replay {
        let [target] = options.targets[..] else {
            eprintln!("--replay 要指定一个目标");
            std::process::exit(2);
        };
        std::panic::set_hook(Box::new(|_| {}));
        match replay(target, path) {
            Ok(failed) => std::process::exit(i32::from(failed > 0)),
            Err(error) => {
                eprintln!("读不了输入：{error}");
                std::process::exit(2);
            }
        }
    }
    if let Some(dir) = &options.write_seeds {
        if let Err(error) = write_seeds(dir, &options.targets) {
            eprintln!("种子没写完：{error}");
            std::process::exit(1);
        }
        return;
    }
    // panic 的说明由下面自己打印，不要默认的那一大段
    std::panic::set_hook(Box::new(|_| {}));
    let running: Running = Arc::new(Mutex::new(None));
    start_watchdog(Arc::clone(&running), Duration::from_secs(options.timeout));

    let deadline = Instant::now() + Duration::from_secs(options.seconds);
    let mut rng = Rng::new(options.seed);
    let all_seeds: Vec<Vec<Vec<u8>>> = options.targets.iter().map(|t| seeds::all(t)).collect();
    let mut executions = vec![0_u64; options.targets.len()];
    let mut findings = 0_u64;
    let mut first_round = true;
    while first_round || Instant::now() < deadline {
        for (i, target) in options.targets.iter().enumerate() {
            let watch = |input: Option<&[u8]>| {
                if let Ok(mut slot) = running.lock() {
                    *slot = input.map(|bytes| (Instant::now(), target.name, bytes.to_vec()));
                }
            };
            executions[i] += fuzz(
                target,
                &all_seeds[i],
                &mut rng,
                200,
                first_round,
                &watch,
                |finding| {
                    findings += 1;
                    match save_finding("crash", &finding) {
                        Ok(path) => eprintln!(
                            "{}：{}（输入存在 {}）",
                            finding.target,
                            finding.message,
                            path.display()
                        ),
                        Err(error) => eprintln!(
                            "{}：{}（没存下来：{error}）",
                            finding.target, finding.message
                        ),
                    }
                },
            );
        }
        first_round = false;
    }
    for (target, count) in options.targets.iter().zip(&executions) {
        println!("{:<18} {count:>10} 次", target.name);
    }
    println!("发现 {findings} 个问题");
    std::process::exit(i32::from(findings > 0));
}
