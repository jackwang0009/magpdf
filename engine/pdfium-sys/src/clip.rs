//! 借一页临时页改对象：套矩形剪切、放到指定的内容流；借一份草稿文档复制对象。
//!
//! PDFium 的公开接口读得到对象的剪切路径，也能变换它，但不能给对象设一条新的；对象记着自己写在页面 `/Contents`
//! 的第几条流里（摘下再插回别的页也记着），这个序号也改不了。能改这两样的只有重新解析：在文档末尾临时加一页，
//! 对象放上去生成内容流，用 `FPDFPage_TransFormWithClip`（在整页内容流最前面加一条 `q x y w h re W* n`、最后面
//! 加一条 ` Q`，之后解析出来的对象流序号加 1）套剪切、垫流，重新解析出来摘下，最后删掉临时页。
//!
//! 复制对象是另一回事：同一个图像 XObject 解析出来的对象共用一份图像（PDFium 按对象号缓存），换其中一个的像素，
//! 别的跟着变；把带着直接写在页面资源里的图形状态字典的对象放到别的页上生成内容，PDFium 会给那个字典另分对象
//! 号，原页面以后从资源里摘掉又放回它时会崩。所以复制走草稿文档：页面导过去、做成 Form XObject 导回来（资源连同
//! 图像流全是新的一份），再把里面的对象摘出来。

use std::ffi::c_int;
use std::ptr;

use crate::{DetachedObject, Document, Error, Matrix, Page, Rect, Result, raw};

/// 垫流用的大矩形：比任何页面都大，解析时因为包得住对象会被去掉。
const EVERYTHING: Rect = Rect {
    left: -1.0e6,
    bottom: -1.0e6,
    right: 1.0e6,
    top: 1.0e6,
};

/// 复制对象时草稿页至少这么大（PDF 页面的上限）。
const LARGE: f32 = 14_400.0;

impl Document<'_> {
    /// 把 `object` 重新解析一遍，让它写在第 `stream` 条内容流里（从 0 数）；给了 `clip` 时同时套上这个矩形剪切
    /// （坐标和对象一样，和对象原来的剪切一起起作用）。`clip` 包得住整个对象时 PDFium 解析时会把它去掉。
    /// 只能套矩形；要斜的，套好之后对剪切做变换（[`crate::PageObject::transform_clip_path`]）。
    ///
    /// 返回的是重新解析出来的对象，图像流、字体还是文档里原来那一份。按页面资源名字写的标记内容
    /// （`/OC /名字 BDC`）会丢，要从原来的对象接回来（[`crate::PageObject::copy_marks_from`]）。
    pub fn place_in_stream(
        &self,
        mut object: DetachedObject,
        stream: usize,
        clip: Option<Rect>,
    ) -> Result<DetachedObject> {
        let (mut placed, wraps) = self.with_temp_page(100.0, 100.0, |index, page| {
            page.attach(&mut object, 0)?;
            page.generate_content()?;
            let mut wraps = 0;
            if let Some(rect) = clip {
                wrap(page, rect)?;
                wraps = 1;
            }
            while wraps < stream {
                wrap(page, EVERYTHING)?;
                wraps += 1;
            }
            Ok((self.reparse_only(index)?, wraps))
        })?;
        // 只有 `stream` 是 0 又套了剪切时序号多了 1：挪到一张空页上再解析一次，回到第 0 条
        if wraps > stream {
            placed = self.with_temp_page(100.0, 100.0, |index, page| {
                page.attach(&mut placed, 0)?;
                page.generate_content()?;
                self.reparse_only(index)
            })?;
        }
        Ok(placed)
    }

    /// 复制第 `page` 页上第 `index` 个对象（从 0 数）：图像流、图形状态字典全另是一份，原来的页面一点不动。
    /// 剪切和原来一样。复制出来的对象写在第 0 条内容流里（用 [`Document::place_in_stream`] 放回去）；按页面资源
    /// 名字写的标记内容会丢，同上。
    ///
    /// 做成 Form 时页面框变成 `/BBox`、页面矩阵变成 `/Matrix`，都会落到对象上：草稿页放到很大、不旋转，伸到页面
    /// 左下方外面的整页挪进来、摘出来以后挪回去。
    pub fn clone_object(&self, page: usize, index: usize) -> Result<DetachedObject> {
        let (count, extent) = {
            let parsed = self.load_page(page)?;
            let object = parsed.object(index).ok_or(Error::PageObject)?;
            let bounds = object.bounds().ok_or(Error::PageObject)?;
            (
                parsed.object_count(),
                union(bounds, object.clip_path_bounds()),
            )
        };
        let dx = (1.0 - extent.left).max(0.0).ceil();
        let dy = (1.0 - extent.bottom).max(0.0).ceil();
        let scratch = self.create_scratch()?;
        scratch.import_page(self, page)?;
        {
            let copy = scratch.load_page(0)?;
            let width = LARGE.max(extent.right + dx + 1.0);
            let height = LARGE.max(extent.top + dy + 1.0);
            let handle = copy.raw_page_handle();
            // SAFETY: 草稿页句柄有效；改的是草稿页自己的页面字典。
            unsafe {
                raw::FPDFPage_SetRotation(handle, 0);
                raw::FPDFPage_SetMediaBox(handle, 0.0, 0.0, width, height);
                raw::FPDFPage_SetCropBox(handle, 0.0, 0.0, width, height);
            }
            if dx > 0.0 || dy > 0.0 {
                shift_content(&copy, dx, dy)?;
            }
        }
        let xobject = self.xobject_from_page(&scratch, 0)?;
        let form = xobject.new_form()?;
        let form = form.as_object();
        let child = match form.form_object(index) {
            Some(child) if form.form_object_count() == count => child,
            _ => return Err(Error::PageObject),
        };
        let copy = form.form_remove_object(child)?;
        if dx > 0.0 || dy > 0.0 {
            let back = Matrix::translation(-dx, -dy);
            copy.as_object().transform(back)?;
            copy.as_object().transform_clip_path(back);
        }
        Ok(copy)
    }

    /// 把 `source` 第 `index` 页导进来，上面的对象按层级从下到上全摘出来，再删掉导进来的那一页。对象
    /// 用到的资源（字体、颜色空间……）留在本文档里。
    pub fn take_objects(&self, source: &Document<'_>, index: usize) -> Result<Vec<DetachedObject>> {
        let at = self.page_count();
        let last = c_int::try_from(at).map_err(|_| Error::PageObject)?;
        self.import_page(source, index)?;
        let detach = || {
            let page = self.load_page(at)?;
            let mut objects = (0..page.object_count())
                .rev()
                .map(|z| page.detach_at(z))
                .collect::<Result<Vec<_>>>()?;
            objects.reverse();
            Ok(objects)
        };
        let result = detach();
        // SAFETY: 文档有效；删的是刚才导进来、加在最后的那一页，它的句柄已经关了，别的页序号不变。
        unsafe { raw::FPDFPage_Delete(self.raw_handle(), last) };
        result
    }

    /// 在文档末尾临时加一页交给 `f`（页序号、页面），做完删掉。
    pub fn with_temp_page<T>(
        &self,
        width: f32,
        height: f32,
        f: impl FnOnce(usize, &Page<'_>) -> Result<T>,
    ) -> Result<T> {
        let index = self.page_count();
        let last = c_int::try_from(index).map_err(|_| Error::PageObject)?;
        let page = self.add_blank_page(index, width, height)?;
        let result = f(index, &page);
        drop(page);
        // SAFETY: 文档有效；删的是刚才加在最后的临时页，它的句柄都关了，别的页序号不变。
        unsafe { raw::FPDFPage_Delete(self.raw_handle(), last) };
        result
    }

    /// 重新解析第 `index` 页（临时页），上面应该正好一个对象，摘下来。
    fn reparse_only(&self, index: usize) -> Result<DetachedObject> {
        let parsed = self.load_page(index)?;
        if parsed.object_count() != 1 {
            return Err(Error::PageObject);
        }
        parsed.detach_at(0)
    }
}

/// 在页面整个内容流外面套一层 `q rect re W* n … Q`。
fn wrap(page: &Page<'_>, rect: Rect) -> Result<()> {
    let rect = raw::FS_RECTF {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
    };
    // SAFETY: 页面句柄有效；rect 在调用期间有效；矩阵可以是空的，表示不变换。
    let ok = unsafe { raw::FPDFPage_TransFormWithClip(page.raw_page_handle(), ptr::null(), &rect) };
    if ok == 0 {
        return Err(Error::PageObject);
    }
    Ok(())
}

/// 把页面整个内容挪 `(dx, dy)`（外面套一层 `q 1 0 0 1 dx dy cm … Q`）。
fn shift_content(page: &Page<'_>, dx: f32, dy: f32) -> Result<()> {
    let matrix = raw::FS_MATRIX {
        a: 1.0,
        b: 0.0,
        c: 0.0,
        d: 1.0,
        e: dx,
        f: dy,
    };
    // SAFETY: 页面句柄有效；matrix 在调用期间有效；剪切矩形可以是空的，表示不剪。
    let ok =
        unsafe { raw::FPDFPage_TransFormWithClip(page.raw_page_handle(), &matrix, ptr::null()) };
    if ok == 0 {
        return Err(Error::PageObject);
    }
    Ok(())
}

/// 两个矩形都包住的最小矩形。
fn union(a: Rect, b: Option<Rect>) -> Rect {
    b.map_or(a, |b| Rect {
        left: a.left.min(b.left),
        bottom: a.bottom.min(b.bottom),
        right: a.right.max(b.right),
        top: a.top.max(b.top),
    })
}
