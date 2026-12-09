//! 将图片写成独立的 PDF 页面对象。

use std::ffi::{c_int, c_ulong, c_void};
use std::ptr;

use crate::{DetachedObject, Error, ObjectKind, Page, PageObject, Result, raw};

impl Page<'_> {
    /// 将 BGRA8 像素复制进 PDF。输入逐行从上往下排列，保留 alpha。
    pub fn image_from_bgra(
        &self,
        width: u32,
        height: u32,
        pixels: &mut [u8],
    ) -> Result<DetachedObject> {
        let width = c_int::try_from(width).map_err(|_| Error::PageObject)?;
        let height = c_int::try_from(height).map_err(|_| Error::PageObject)?;
        let stride = width.checked_mul(4).ok_or(Error::PageObject)?;
        if width == 0
            || height == 0
            || (stride as usize).checked_mul(height as usize) != Some(pixels.len())
        {
            return Err(Error::PageObject);
        }
        let object = self.empty_image()?;
        // SAFETY: pixels 是可写的紧凑 BGRA 缓冲区，在位图使用期间有效；PDFium 不接管缓冲区。
        let bitmap = unsafe {
            raw::FPDFBitmap_CreateEx(
                width,
                height,
                raw::FPDFBitmap_BGRA as c_int,
                pixels.as_mut_ptr().cast(),
                stride,
            )
        };
        if bitmap.is_null() {
            return Err(Error::PageObject);
        }
        // SAFETY: bitmap 与 object 都有效；SetBitmap 复制位图，尚未插入页面，无需清除页面缓存。
        let ok = unsafe {
            let ok = raw::FPDFImageObj_SetBitmap(
                ptr::null_mut(),
                0,
                object.as_object().raw_handle(),
                bitmap,
            );
            raw::FPDFBitmap_Destroy(bitmap);
            ok
        };
        if ok == 0 {
            return Err(Error::PageObject);
        }
        Ok(object)
    }

    /// 将 JPEG 码流原样嵌入 PDF，无需保留源文件或输入缓冲区。
    pub fn image_from_jpeg(&self, bytes: &[u8]) -> Result<DetachedObject> {
        let object = self.empty_image()?;
        let mut access = raw::FPDF_FILEACCESS {
            m_FileLen: c_ulong::try_from(bytes.len()).map_err(|_| Error::PageObject)?,
            m_GetBlock: Some(read_block),
            m_Param: ptr::from_ref(&bytes).cast_mut().cast(),
        };
        // SAFETY: access 与其借用的字节在调用期间有效。Inline 版本复制 JPEG 数据，不保留回调。
        let ok = unsafe {
            raw::FPDFImageObj_LoadJpegFileInline(
                ptr::null_mut(),
                0,
                object.as_object().raw_handle(),
                &mut access,
            )
        };
        if ok == 0 || object.as_object().image_pixel_size().is_none() {
            return Err(Error::PageObject);
        }
        Ok(object)
    }

    fn empty_image(&self) -> Result<DetachedObject> {
        // SAFETY: 页面借用的文档有效；返回值是尚未插入页面、由调用方持有的对象。
        let handle = unsafe { raw::FPDFPageObj_NewImageObj(self.document().raw_handle()) };
        if handle.is_null() {
            return Err(Error::PageObject);
        }
        // SAFETY: handle 有效，随后由 DetachedObject 独占管理。
        Ok(DetachedObject::adopt(unsafe {
            PageObject::from_raw(handle)
        }))
    }
}

impl PageObject<'_> {
    pub fn image_pixel_size(&self) -> Option<(u32, u32)> {
        if self.kind() != ObjectKind::Image {
            return None;
        }
        let (mut width, mut height) = (0, 0);
        // SAFETY: self 是有效的图像句柄，两个输出指针在调用期间有效。
        let ok = unsafe {
            raw::FPDFImageObj_GetImagePixelSize(self.raw_handle(), &mut width, &mut height)
        };
        (ok != 0 && width != 0 && height != 0).then_some((width, height))
    }
}

unsafe extern "C" fn read_block(
    param: *mut c_void,
    position: c_ulong,
    buffer: *mut u8,
    size: c_ulong,
) -> c_int {
    // SAFETY: param 指向 image_from_jpeg 调用期间有效的字节切片。
    let bytes = unsafe { *param.cast::<&[u8]>() };
    let start = position as usize;
    let Some(block) = bytes
        .get(start..)
        .and_then(|tail| tail.get(..size as usize))
    else {
        return 0;
    };
    if !block.is_empty() {
        // SAFETY: block 已检查边界，PDFium 提供长度至少 size 的输出缓冲区。
        unsafe { ptr::copy_nonoverlapping(block.as_ptr(), buffer, block.len()) };
    }
    1
}
