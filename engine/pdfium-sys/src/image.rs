//! 将图片写成独立的 PDF 页面对象。

use std::ffi::{c_int, c_ulong, c_void};
use std::ptr;

use crate::{Bitmap, DetachedObject, Error, ObjectKind, Page, PageObject, Result, raw};

impl Page<'_> {
    /// 将 BGRA8 像素复制进 PDF。输入逐行从上往下排列，保留 alpha。
    pub fn image_from_bgra(
        &self,
        width: u32,
        height: u32,
        pixels: &mut [u8],
    ) -> Result<DetachedObject> {
        let object = self.empty_image()?;
        object.as_object().set_image_bgra(width, height, pixels)?;
        Ok(object)
    }

    /// 将 JPEG 码流原样嵌入 PDF，无需保留源文件或输入缓冲区。
    pub fn image_from_jpeg(&self, bytes: &[u8]) -> Result<DetachedObject> {
        let object = self.empty_image()?;
        object.as_object().set_image_jpeg(bytes)?;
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

    /// 换掉图像对象的图像：BGRA8 像素复制进去，逐行从上往下排列，保留 alpha（`FPDFImageObj_SetBitmap`）。
    ///
    /// 同一个图像 XObject 解析出来的几个对象共用一份图像，会一起变：只能用在新建的、或者
    /// [`crate::Document::clone_object`] 复制出来的对象上。
    pub fn set_image_bgra(&self, width: u32, height: u32, pixels: &mut [u8]) -> Result<()> {
        if self.kind() != ObjectKind::Image {
            return Err(Error::PageObject);
        }
        let width = c_int::try_from(width).map_err(|_| Error::PageObject)?;
        let height = c_int::try_from(height).map_err(|_| Error::PageObject)?;
        let stride = width.checked_mul(4).ok_or(Error::PageObject)?;
        if width == 0
            || height == 0
            || (stride as usize).checked_mul(height as usize) != Some(pixels.len())
        {
            return Err(Error::PageObject);
        }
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
        // SAFETY: bitmap 与对象都有效；SetBitmap 复制位图；没有哪一页缓存着这张图，页面参数给空。
        let ok = unsafe {
            let ok = raw::FPDFImageObj_SetBitmap(ptr::null_mut(), 0, self.raw_handle(), bitmap);
            raw::FPDFBitmap_Destroy(bitmap);
            ok
        };
        if ok == 0 {
            return Err(Error::PageObject);
        }
        Ok(())
    }

    /// 换掉图像对象的图像：JPEG 码流原样嵌入（`FPDFImageObj_LoadJpegFileInline`）。共用同 [`Self::set_image_bgra`]。
    pub fn set_image_jpeg(&self, bytes: &[u8]) -> Result<()> {
        if self.kind() != ObjectKind::Image {
            return Err(Error::PageObject);
        }
        let mut access = raw::FPDF_FILEACCESS {
            m_FileLen: c_ulong::try_from(bytes.len()).map_err(|_| Error::PageObject)?,
            m_GetBlock: Some(read_block),
            m_Param: ptr::from_ref(&bytes).cast_mut().cast(),
        };
        // SAFETY: access 与其借用的字节在调用期间有效。Inline 版本复制 JPEG 数据，不保留回调。
        let ok = unsafe {
            raw::FPDFImageObj_LoadJpegFileInline(ptr::null_mut(), 0, self.raw_handle(), &mut access)
        };
        if ok == 0 || self.image_pixel_size().is_none() {
            return Err(Error::PageObject);
        }
        Ok(())
    }

    /// 图像数据解得开（`FPDFImageObj_GetBitmap` 给得出位图）：解不开的图画出来是空的，要和本来就全透明的分开。
    /// 这个接口不带页面资源，颜色空间写成页面资源里的名字的图也会算作解不开。
    pub fn image_decodes(&self) -> bool {
        if self.kind() != ObjectKind::Image {
            return false;
        }
        // SAFETY: self 是有效的图像句柄；返回的位图归调用方，这里只看有没有，马上销毁。
        unsafe {
            let bitmap = raw::FPDFImageObj_GetBitmap(self.raw_handle());
            if bitmap.is_null() {
                return false;
            }
            raw::FPDFBitmap_Destroy(bitmap);
        }
        true
    }

    /// 图像对象按现在的矩阵画出来的样子（`FPDFImageObj_GetRenderedBitmap`）：图像、软蒙版、颜色键、单色蒙版都算上，
    /// 透明处透明。`page` 是对象所在的页（找资源用），不改任何东西。
    ///
    /// 位图宽 `ceil(hypot(a, c))`、高 `ceil(hypot(b, d))`，图像按矩阵里 y 向上画进去；对象的剪切按解析时的矩阵对到
    /// 位图上，不想让它起作用就先把剪切放大到包住整张图。
    pub fn rendered_image(&self, page: &Page<'_>) -> Result<Bitmap> {
        if self.kind() != ObjectKind::Image {
            return Err(Error::PageObject);
        }
        // SAFETY: 文档、页面、对象的句柄都有效；返回的位图归调用方，下面销毁。
        let bitmap = unsafe {
            raw::FPDFImageObj_GetRenderedBitmap(
                page.document().raw_handle(),
                page.raw_page_handle(),
                self.raw_handle(),
            )
        };
        if bitmap.is_null() {
            return Err(Error::PageObject);
        }
        // SAFETY: bitmap 非空且有效，缓冲区是 stride*height 字节，Destroy 之前一直有效，这里整块复制。
        let converted = unsafe {
            let width = raw::FPDFBitmap_GetWidth(bitmap);
            let height = raw::FPDFBitmap_GetHeight(bitmap);
            let stride = raw::FPDFBitmap_GetStride(bitmap);
            let format = raw::FPDFBitmap_GetFormat(bitmap);
            let buffer = raw::FPDFBitmap_GetBuffer(bitmap).cast::<u8>();
            let converted = match (
                u32::try_from(width),
                u32::try_from(height),
                usize::try_from(stride),
                u32::try_from(format),
            ) {
                (Ok(width), Ok(height), Ok(stride), Ok(format)) if !buffer.is_null() => {
                    let data = std::slice::from_raw_parts(buffer, stride * height as usize);
                    to_bgra(width, height, stride, format, data)
                }
                _ => None,
            };
            raw::FPDFBitmap_Destroy(bitmap);
            converted
        };
        converted.ok_or(Error::PageObject)
    }
}

/// 别的像素格式换成 BGRA。
fn to_bgra(width: u32, height: u32, stride: usize, format: u32, data: &[u8]) -> Option<Bitmap> {
    let size = match format {
        raw::FPDFBitmap_Gray => 1,
        raw::FPDFBitmap_BGR => 3,
        raw::FPDFBitmap_BGRx | raw::FPDFBitmap_BGRA => 4,
        _ => return None,
    };
    let row = width as usize * size;
    if stride < row {
        return None;
    }
    let mut bgra = Vec::with_capacity(width as usize * height as usize * 4);
    for y in 0..height as usize {
        for pixel in data.get(y * stride..y * stride + row)?.chunks_exact(size) {
            let (b, g, r, a) = match format {
                raw::FPDFBitmap_Gray => (pixel[0], pixel[0], pixel[0], 255),
                raw::FPDFBitmap_BGRA => (pixel[0], pixel[1], pixel[2], pixel[3]),
                _ => (pixel[0], pixel[1], pixel[2], 255),
            };
            bgra.extend_from_slice(&[b, g, r, a]);
        }
    }
    Bitmap::from_bgra(width, height, width as usize * 4, bgra)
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
