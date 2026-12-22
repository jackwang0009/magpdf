//! `clipboard.copy`、`edit.paste`、`edit.duplicate` 在 PDFium 线程这一层：整个进程一个剪贴板、记号、跨文档和
//! 原文档关掉以后、撤销记录。对象本身的比对在 `magpdf-engine` 的测试里。
//!
//! 和 `region_tests` 共用一条 PDFium 线程。

use super::region_tests::{TestFile, TestPage, engine, open_file};
use super::*;

const GONE: &str = "剪贴板里的内容已经没有了，请重新复制";

async fn paste(doc_id: u32, token: &str) -> std::result::Result<Vec<ObjectId>, String> {
    let op = EditOp::Paste {
        page_id: 0,
        token: token.to_owned(),
        at: None,
    };
    match engine().edit(doc_id, None, op).await {
        Ok(edited) => Ok(edited.pasted.expect("粘贴要带回新对象的编号")),
        Err(error) => Err(error.to_string()),
    }
}

async fn ids(doc_id: u32) -> Vec<ObjectId> {
    let objects = engine().objects(doc_id, 0).await.expect("列对象");
    objects.iter().map(|object| object.id).collect()
}

// 一个进程里只有这一个测试用剪贴板：拆成几个并行跑会互相换掉剪贴板
#[tokio::test]
async fn one_clipboard_for_the_whole_process_outlives_its_source_document() {
    let box_200 = [0.0, 0.0, 200.0, 200.0];
    let source = TestFile::write(
        "clipboard-source",
        &[TestPage::new(
            box_200,
            "1 0 0 rg 10 10 50 50 re f".to_owned(),
        )],
    );
    let target = TestFile::write("clipboard-target", &[TestPage::new(box_200, String::new())]);
    let source = open_file(&source.path()).await;
    let target_path = target.path();
    let target = open_file(&target_path).await;
    let original = ids(source).await;

    assert_eq!(
        paste(target, "0000000000000000-1").await,
        Err(GONE.to_owned())
    );
    let first = engine().copy(source, original.clone()).await.expect("复制");
    assert_eq!(first.count, 1);
    let bounds = first.bounds;
    assert_eq!(
        [bounds.left, bounds.bottom, bounds.right, bounds.top].map(f32::round),
        [10.0, 10.0, 60.0, 60.0]
    );
    // 复制失败时原来的剪贴板不动
    assert!(engine().copy(source, Vec::new()).await.is_err());
    let pasted = paste(target, &first.token).await.expect("粘贴");
    assert_eq!(pasted.len(), 1);
    assert!(engine().close_doc(source).await);
    paste(target, &first.token).await.expect("原文档关了还能粘");

    // 新复制的换掉旧的
    let second = engine().copy(target, pasted.clone()).await.expect("再复制");
    assert_ne!(second.token, first.token);
    assert_eq!(paste(target, &first.token).await, Err(GONE.to_owned()));
    // 复制对象不动剪贴板
    let op = EditOp::Duplicate {
        ids: pasted,
        offset: (5.0, 5.0),
    };
    let edited = engine().edit(target, None, op).await.expect("复制对象");
    assert_eq!(edited.pasted.map(|ids| ids.len()), Some(1));
    paste(target, &second.token).await.expect("记号还认");

    let history = engine().history(target).await.expect("撤销记录");
    let labels: Vec<&str> = history
        .entries
        .iter()
        .map(|entry| entry.label.as_str())
        .collect();
    assert_eq!(
        labels,
        [
            "粘贴 1 个对象",
            "粘贴 1 个对象",
            "复制 1 个对象",
            "粘贴 1 个对象"
        ]
    );
    let objects = engine().objects(target, 0).await.expect("列对象");
    assert_eq!(objects.len(), 4);
    assert!(objects.iter().all(|object| object.added));
    // 版本号对不上、页面没有
    let stale = EditOp::Paste {
        page_id: 0,
        token: second.token.clone(),
        at: None,
    };
    assert!(matches!(
        engine().edit(target, Some(0), stale).await,
        Err(EngineError::VersionConflict { .. })
    ));
    let missing = EditOp::Paste {
        page_id: 7,
        token: second.token,
        at: Some((10.0, 10.0)),
    };
    assert!(matches!(
        engine().edit(target, None, missing).await,
        Err(EngineError::NoPage { .. })
    ));
    assert!(engine().close_doc(target).await);
}
