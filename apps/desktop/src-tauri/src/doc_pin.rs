//! 认住一份开着的文档。引擎重启以后文档编号从 1 重新分配（《接口协议》5.1），同一个号可能成了另一份文档。拿到 `docId`
//! 之后先要等别的事（用户在对话框里选、问打印机、分两步的命令中间界面还要写文字层）才请引擎动手的命令，开头用
//! [`crate::app::Shell::pin`] 认住，动手前用 [`crate::app::Shell::still`] 核对；记着用户选好的地方的表
//! （[`ChosenPaths`]）连认住的文档一起记。只发一条引擎请求、发之前不等别的事的命令不用认：引擎中途没了，请求自己就报
//! `E_ENGINE_RESTARTED`。
//!
//! 认的是“哪个引擎进程的第几号文档”。引擎换没换看两样：进程号（新引擎一起来就看得出来，但系统会把旧的号再给别的
//! 进程）和主进程数着的重启（[`Generation`]）。不另外比路径：开着的文档清单只在处理 `engine.restored` 时整份换掉，那
//! 一定在数过这次重启之后；而另存为本来就会改路径。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use magpdf_ipc::messages::{DocInfo, ErrorCode, RpcError};

use crate::save_location::{invalid, open_document};

/// 认住的一份文档。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DocPin {
    doc_id: u32,
    /// 认的时候的引擎进程号。
    engine: u32,
    /// 认的时候 [`Generation`] 里的数。
    generation: u64,
}

/// 引擎换过几回、是不是正在换，合在一个数里：最低位是“正在重启”（清单里记的还是旧引擎给的编号），其余是回数。
#[derive(Debug, Default)]
pub(crate) struct Generation(AtomicU64);

impl Generation {
    /// 监督者说引擎没了（`engine.restarting`）。新引擎还没好又没了的话会再来一次。
    pub(crate) fn restarting(&self) {
        // 先记“正在重启”再加回数：两步之间读到的也是“正在重启”（加偶数不动最低位）
        self.0.fetch_or(1, Ordering::SeqCst);
        self.0.fetch_add(2, Ordering::SeqCst);
    }

    /// 新引擎重新打开的文档已经记进清单（`engine.restored`）。
    pub(crate) fn restored(&self) {
        self.0.fetch_and(!1, Ordering::SeqCst);
    }

    /// 认住 `docs` 里的这份文档，`engine` 是现在的引擎进程号（没有引擎时是 `None`）。返回认住的东西和这份文档现在的
    /// 样子。引擎正在重启报 1002，没开着报 3005。
    pub(crate) fn pin<'a>(
        &self,
        doc_id: u32,
        engine: Option<u32>,
        docs: &'a [DocInfo],
    ) -> Result<(DocPin, &'a DocInfo), RpcError> {
        let generation = self.0.load(Ordering::SeqCst);
        let Some(engine) = engine.filter(|_| generation & 1 == 0) else {
            return Err(ErrorCode::EngineRestarted.error());
        };
        let doc = open_document(docs, doc_id)?;
        let pin = DocPin {
            doc_id,
            engine,
            generation,
        };
        Ok((pin, doc))
    }

    /// 认住的还是那份文档时返回它现在的样子（另存为过的话路径是新的）。引擎换过报 1002，文档关掉了报 3005。
    pub(crate) fn still<'a>(
        &self,
        pin: &DocPin,
        engine: Option<u32>,
        docs: &'a [DocInfo],
    ) -> Result<&'a DocInfo, RpcError> {
        if engine != Some(pin.engine) || self.0.load(Ordering::SeqCst) != pin.generation {
            return Err(ErrorCode::EngineRestarted.error());
        }
        open_document(docs, pin.doc_id)
    }
}

/// 用户选好了还没用的地方（docId → 选的时候认住的文档和路径）。同一个号再选一次换掉上一次的；用的时候取走。
/// 另存为、优化保存各有一张。
#[derive(Debug, Default)]
pub(crate) struct ChosenPaths(Mutex<HashMap<u32, (DocPin, PathBuf)>>);

impl ChosenPaths {
    pub(crate) fn choose(&self, pin: DocPin, path: PathBuf) -> Result<(), RpcError> {
        self.0
            .lock()
            .map_err(|_| ErrorCode::Internal.error())?
            .insert(pin.doc_id, (pin, path));
        Ok(())
    }

    /// 取走给 `doc_id` 选好的地方，用 `still`（[`crate::app::Shell::still`]）核对选的时候认住的文档，返回路径和
    /// `still` 给的东西。核对不过时这一条也忘掉；没有选过报 `missing`。
    pub(crate) fn take<T>(
        &self,
        doc_id: u32,
        missing: &str,
        still: impl FnOnce(&DocPin) -> Result<T, RpcError>,
    ) -> Result<(PathBuf, T), RpcError> {
        let (pin, path) = self
            .0
            .lock()
            .map_err(|_| ErrorCode::Internal.error())?
            .remove(&doc_id)
            .ok_or_else(|| invalid(missing))?;
        let found = still(&pin)?;
        Ok((path, found))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 现在的引擎进程号。
    const ENGINE: Option<u32> = Some(4100);

    fn doc(doc_id: u32, path: &str) -> DocInfo {
        DocInfo {
            doc_id,
            path: path.to_owned(),
            title: path.to_owned(),
            version: 0,
            page_count: 1,
            page_width: 100.0,
            page_height: 100.0,
            unsaved: false,
            draft: None,
            signed: None,
            encrypted: None,
            permissions: None,
            template: None,
            tagged: None,
            form_fields: None,
            pdfa: None,
        }
    }

    fn reports_restart<T: std::fmt::Debug>(result: Result<T, RpcError>) {
        let error = result.unwrap_err();
        assert_eq!(error.code, ErrorCode::EngineRestarted.code(), "{error}");
    }

    fn refused<T: std::fmt::Debug>(result: Result<T, RpcError>) -> String {
        let error = result.unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidArgument.code(), "{error}");
        error.message
    }

    #[test]
    fn a_pinned_document_is_recognised_even_after_it_was_saved_elsewhere() {
        let generation = Generation::default();
        let docs = [doc(1, "a.pdf"), doc(2, "b.pdf")];
        let pin = generation.pin(2, ENGINE, &docs).unwrap().0;
        assert_eq!(generation.still(&pin, ENGINE, &docs).unwrap().path, "b.pdf");
        // 另存为以后路径变了，还是这一份
        let saved = [doc(1, "a.pdf"), doc(2, "c.pdf")];
        assert_eq!(
            generation.still(&pin, ENGINE, &saved).unwrap().path,
            "c.pdf"
        );
    }

    #[test]
    fn documents_that_are_not_open_are_refused() {
        let generation = Generation::default();
        let docs = [doc(1, "a.pdf")];
        assert_eq!(
            refused(generation.pin(2, ENGINE, &docs)),
            "这份文档没有打开"
        );
        let pin = generation.pin(1, ENGINE, &docs).unwrap().0;
        assert_eq!(
            refused(generation.still(&pin, ENGINE, &[])),
            "这份文档没有打开"
        );
    }

    #[test]
    fn a_pin_does_not_survive_an_engine_restart() {
        let generation = Generation::default();
        let docs = [doc(1, "a.pdf"), doc(2, "b.pdf")];
        let pin = generation.pin(2, ENGINE, &docs).unwrap().0;
        // 进程号换了，或者现在没有引擎
        reports_restart(generation.still(&pin, Some(4200), &docs));
        reports_restart(generation.still(&pin, None, &docs));
        // 系统把旧的进程号又给了新引擎：靠数着的重启认出来，重启中和重启完都算
        generation.restarting();
        reports_restart(generation.still(&pin, ENGINE, &docs));
        generation.restored();
        reports_restart(generation.still(&pin, ENGINE, &docs));
        // 重启后这个号不在了，说的仍然是引擎重启，不是文档关了
        reports_restart(generation.still(&pin, Some(4200), &[doc(1, "b.pdf")]));
        // 重启完了重新认，又认得住
        let pin = generation.pin(2, ENGINE, &docs).unwrap().0;
        assert!(generation.still(&pin, ENGINE, &docs).is_ok());
    }

    #[test]
    fn nothing_is_pinned_while_the_engine_is_restarting() {
        let generation = Generation::default();
        let docs = [doc(1, "a.pdf")];
        reports_restart(generation.pin(1, None, &docs));
        // 新引擎已经有进程号了，清单还没换
        generation.restarting();
        reports_restart(generation.pin(1, ENGINE, &docs));
        // 恢复到一半引擎又没了
        generation.restarting();
        reports_restart(generation.pin(1, ENGINE, &docs));
        generation.restored();
        let pin = generation.pin(1, ENGINE, &docs).unwrap().0;
        // 再重启一回还是认得出来
        generation.restarting();
        generation.restored();
        reports_restart(generation.still(&pin, ENGINE, &docs));
    }

    /// 另存为、优化保存记着的地方：取的时候核对，不对的连那一条一起忘掉。
    #[test]
    fn a_chosen_place_is_only_used_for_the_document_it_was_chosen_for() {
        const MISSING: &str = "还没有选好";
        let generation = Generation::default();
        let chosen = ChosenPaths::default();
        let docs = [doc(1, "a.pdf"), doc(2, "b.pdf")];
        let take = |doc_id: u32, engine: Option<u32>, docs: &[DocInfo]| {
            chosen.take(doc_id, MISSING, |pin| {
                generation.still(pin, engine, docs).cloned()
            })
        };
        let choose = |doc_id: u32, file: &str| {
            let pin = generation.pin(doc_id, ENGINE, &docs).unwrap().0;
            chosen.choose(pin, PathBuf::from(file)).unwrap();
        };

        // 没选过
        assert_eq!(refused(take(1, ENGINE, &docs)), MISSING);
        // 再选一次换掉上一次的；取走就没了
        choose(1, "x.pdf");
        choose(2, "y.pdf");
        choose(1, "z.pdf");
        let (path, found) = take(1, ENGINE, &docs).unwrap();
        assert_eq!(path, PathBuf::from("z.pdf"));
        assert_eq!(found.path, "a.pdf");
        assert_eq!(refused(take(1, ENGINE, &docs)), MISSING);
        // 别的文档选的不受影响
        assert_eq!(take(2, ENGINE, &docs).unwrap().0, PathBuf::from("y.pdf"));

        // 引擎重启过：A 选的地方不能拿去存现在的 1 号文档
        choose(1, "x.pdf");
        choose(2, "y.pdf");
        generation.restarting();
        generation.restored();
        let renumbered = [doc(1, "b.pdf")];
        reports_restart(take(1, ENGINE, &renumbered));
        assert_eq!(refused(take(1, ENGINE, &renumbered)), MISSING);
        // 重启前给 2 号选的也一样
        reports_restart(take(2, ENGINE, &docs));
        assert_eq!(refused(take(2, ENGINE, &docs)), MISSING);

        // 换了进程号（还没数到重启）
        choose(2, "y.pdf");
        reports_restart(take(2, Some(4200), &docs));
        assert_eq!(refused(take(2, ENGINE, &docs)), MISSING);

        // 文档关掉了
        choose(2, "y.pdf");
        assert_eq!(refused(take(2, ENGINE, &docs[..1])), "这份文档没有打开");
        assert_eq!(refused(take(2, ENGINE, &docs)), MISSING);
    }

    #[test]
    fn saving_and_then_saving_again_still_works_after_the_path_changes() {
        let generation = Generation::default();
        let chosen = ChosenPaths::default();
        let before = [doc(1, "a.pdf")];
        let after = [doc(1, "b.pdf")];
        // 选的时候清单里是 `then`，取的时候是 `now`
        let save = |then: &[DocInfo], file: &str, now: &[DocInfo]| {
            let pin = generation.pin(1, ENGINE, then).unwrap().0;
            chosen.choose(pin, PathBuf::from(file)).unwrap();
            chosen
                .take(1, "没选", |pin| {
                    generation.still(pin, ENGINE, now).cloned()
                })
                .unwrap()
        };
        // 第一次另存为，存完路径成了 b.pdf，再另存一次
        save(&before, "b.pdf", &before);
        let (path, found) = save(&after, "c.pdf", &after);
        assert_eq!(
            (path, found.path.as_str()),
            (PathBuf::from("c.pdf"), "b.pdf")
        );
        // 选好地方以后路径才变（比如上一次保存的消息晚到）也不挡
        let (_, found) = save(&before, "d.pdf", &after);
        assert_eq!(found.path, "b.pdf");
    }
}
