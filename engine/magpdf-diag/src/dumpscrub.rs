//! 转储写完之后再清一遍（方案 13.4）。
//!
//! 系统的 `MiniDumpFilterMemory` 在实测里没有把崩溃线程的栈清干净：栈上的局部缓冲、文字原样留在转储里
//! （`tests/crash_dump.rs` 崩溃前把一段标记文字放在栈上和堆里，转储里栈上那份找得到）。所以转储写完之后，
//! 由这里照转储文件的结构自己动手：
//! - 每条线程的栈只留指向模块或栈本身的指针（重建调用栈要的返回地址、帧指针），别的 8 字节一律清零；
//! - 内存列表里除了线程栈、模块映像里的片段（代码窗口、模块头）、系统共享数据页以外的内存块，内容清零
//!   （比如线程环境块，里面有系统留的路径缓冲）；
//! - 函数表一段整个去掉：只有运行时生成的代码才用得上，这里没有，实测里它还抄进过用户目录；
//! - 这台电脑的用户名、电脑名，不管出现在哪儿，一律清零（UTF-8、UTF-16 都找，不分大小写）。
//!
//! 结构对不上（不是转储、位置超出文件、带整块内存）就报错，调用的人把这份转储删掉：宁可没有，也不带出去。
//! 这里只处理字节，不碰 Windows 接口，在哪个系统上都能跑单元测试。整个过程不会 panic：取字节都用 `get`，
//! 算位置都用带检查的运算——它跑在刚崩溃的进程里。

/// 转储文件结构不对，没法清理。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    /// 开头不是 `MDMP`，或者目录、流、内存块的位置超出了文件。
    #[error("不是转储文件，或者里面的位置超出了文件")]
    Malformed,
    /// 带整块内存的流（只有完整转储才有），这里不收。
    #[error("转储里带整块内存")]
    FullMemory,
}

/// 清理了什么（测试看的）。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Report {
    /// 栈上留下的指针个数（返回地址、帧指针）。
    pub stack_slots_kept: usize,
    /// 栈上清掉的非零字节数。
    pub stack_bytes_cleared: usize,
    /// 清零的内存块个数（线程栈、模块片段、系统共享数据页以外的）。
    pub memory_ranges_cleared: usize,
    /// 去掉了函数表一段。
    pub function_table_dropped: bool,
    /// 抹掉的名字个数。
    pub names_wiped: usize,
}

const SIGNATURE: &[u8; 4] = b"MDMP";
const HEADER_LEN: usize = 32;
const DIRECTORY_ENTRY_LEN: usize = 12;
const STREAM_THREAD_LIST: u32 = 3;
const STREAM_MODULE_LIST: u32 = 4;
const STREAM_MEMORY_LIST: u32 = 5;
const STREAM_THREAD_EX_LIST: u32 = 8;
const STREAM_MEMORY64_LIST: u32 = 9;
const STREAM_FUNCTION_TABLE: u32 = 13;
/// 一条线程记录 48 字节；带备份存储的（`ThreadExList`）64 字节，前 48 字节一样。
const THREAD_LEN: usize = 48;
const THREAD_EX_LEN: usize = 64;
const MODULE_LEN: usize = 108;
const MEMORY_LEN: usize = 16;
/// 目录、线程、模块、内存块的个数上限：超过的肯定不是正常的转储，不去遍历。
const MAX_ITEMS: u32 = 1 << 16;
/// 系统共享数据页（`KUSER_SHARED_DATA`）固定在这个地址，转储总会带上它；里面没有用户的东西。
const SHARED_USER_DATA: u64 = 0x7ffe_0000;
/// 要抹掉的名字至少要有几个“有分量”的字节：UTF-16 里的 0 不算（ASCII 名字的 UTF-16 一半是 0，二进制里到处都是），
/// 再短的会把正常的字节也抹掉。
const MIN_WIDE_NAME_BYTES: usize = 3;
/// UTF-8 的至少几个字节（比 UTF-16 的严一点：三个 ASCII 字节在代码里碰巧连在一起的机会不小）。
const MIN_UTF8_NAME_BYTES: usize = 4;

/// 把要抹掉的名字变成字节串：每个名字一份 UTF-16LE，一份 UTF-8，太短的那份不要。
pub fn name_patterns<S: AsRef<str>>(names: impl IntoIterator<Item = S>) -> Vec<Vec<u8>> {
    let mut patterns: Vec<Vec<u8>> = Vec::new();
    for name in names {
        let name = name.as_ref().trim();
        let wide: Vec<u8> = name.encode_utf16().flat_map(u16::to_le_bytes).collect();
        if wide.iter().filter(|&&byte| byte != 0).count() >= MIN_WIDE_NAME_BYTES {
            push_unique(&mut patterns, wide);
        }
        if name.len() >= MIN_UTF8_NAME_BYTES {
            push_unique(&mut patterns, name.as_bytes().to_vec());
        }
    }
    patterns
}

fn push_unique(patterns: &mut Vec<Vec<u8>>, pattern: Vec<u8>) {
    if !patterns
        .iter()
        .any(|known| known.eq_ignore_ascii_case(&pattern))
    {
        patterns.push(pattern);
    }
}

/// 清理一份写好的转储（就地改）。`names` 是 [`name_patterns`] 的结果。
pub fn scrub(dump: &mut [u8], names: &[Vec<u8>]) -> Result<Report, Error> {
    let layout = Layout::read(dump)?;
    let mut report = Report::default();
    let keep = RangeSet::new(
        layout
            .modules
            .iter()
            .copied()
            .chain(layout.stacks.iter().map(Block::span))
            .collect(),
    );
    for stack in &layout.stacks {
        clear_stack(dump, stack, &keep, &mut report)?;
    }
    for block in &layout.memory {
        let is_stack = layout
            .stacks
            .iter()
            .any(|stack| stack.rva == block.rva && stack.size == block.size);
        if is_stack || layout.is_harmless(block) {
            continue;
        }
        let end = block.rva.checked_add(block.size).ok_or(Error::Malformed)?;
        dump.get_mut(block.rva..end)
            .ok_or(Error::Malformed)?
            .fill(0);
        report.memory_ranges_cleared += 1;
    }
    if let Some(table) = layout.function_table {
        let end = table.rva.checked_add(table.size).ok_or(Error::Malformed)?;
        dump.get_mut(table.rva..end)
            .ok_or(Error::Malformed)?
            .fill(0);
        // 目录里这一项改成“没用”，看转储的程序会跳过它
        let entry_end = table
            .entry_at
            .checked_add(DIRECTORY_ENTRY_LEN)
            .ok_or(Error::Malformed)?;
        dump.get_mut(table.entry_at..entry_end)
            .ok_or(Error::Malformed)?
            .fill(0);
        report.function_table_dropped = true;
    }
    for name in names {
        report.names_wiped += wipe(dump, name);
    }
    Ok(report)
}

/// 转储里一块有内容的内存：从 `start` 开始 `size` 字节，内容在文件里 `rva` 处。
#[derive(Debug, Clone, Copy)]
struct Block {
    start: u64,
    size: usize,
    rva: usize,
}

impl Block {
    /// 这块内存占的地址范围 `[起点, 终点)`。
    fn span(&self) -> (u64, u64) {
        (self.start, self.start.saturating_add(self.size as u64))
    }
}

/// 目录里的函数表一项。
#[derive(Debug, Clone, Copy)]
struct Table {
    /// 这一项在目录里的位置。
    entry_at: usize,
    rva: usize,
    size: usize,
}

/// 从转储结构里读出来的、清理要用的东西。
struct Layout {
    /// 模块映像占的地址范围 `[起点, 终点)`。
    modules: Vec<(u64, u64)>,
    stacks: Vec<Block>,
    memory: Vec<Block>,
    function_table: Option<Table>,
}

impl Layout {
    fn read(dump: &[u8]) -> Result<Self, Error> {
        if dump.get(..4) != Some(&SIGNATURE[..]) || dump.len() < HEADER_LEN {
            return Err(Error::Malformed);
        }
        let stream_count = read_u32(dump, 8).ok_or(Error::Malformed)?;
        let directory = to_usize(read_u32(dump, 12).ok_or(Error::Malformed)?)?;
        if stream_count > MAX_ITEMS {
            return Err(Error::Malformed);
        }
        let mut layout = Layout {
            modules: Vec::new(),
            stacks: Vec::new(),
            memory: Vec::new(),
            function_table: None,
        };
        for index in 0..to_usize(stream_count)? {
            let entry_at = index
                .checked_mul(DIRECTORY_ENTRY_LEN)
                .and_then(|offset| offset.checked_add(directory))
                .ok_or(Error::Malformed)?;
            let kind = read_u32(dump, entry_at).ok_or(Error::Malformed)?;
            let size = to_usize(read_u32(dump, entry_at + 4).ok_or(Error::Malformed)?)?;
            let rva = to_usize(read_u32(dump, entry_at + 8).ok_or(Error::Malformed)?)?;
            match kind {
                STREAM_THREAD_LIST => layout.read_threads(dump, rva, size, THREAD_LEN)?,
                STREAM_THREAD_EX_LIST => layout.read_threads(dump, rva, size, THREAD_EX_LEN)?,
                STREAM_MODULE_LIST => layout.read_modules(dump, rva, size)?,
                STREAM_MEMORY_LIST => layout.read_memory(dump, rva, size)?,
                STREAM_MEMORY64_LIST => return Err(Error::FullMemory),
                STREAM_FUNCTION_TABLE => {
                    layout.function_table = Some(Table {
                        entry_at,
                        rva,
                        size,
                    });
                }
                _ => {}
            }
        }
        Ok(layout)
    }

    /// 流开头一个 `u32` 个数，后面是 `item_len` 字节一条的记录。返回每条记录的起点。
    fn items(dump: &[u8], rva: usize, size: usize, item_len: usize) -> Result<Vec<usize>, Error> {
        let count = to_usize(read_u32(dump, rva).ok_or(Error::Malformed)?)?;
        if count > to_usize(MAX_ITEMS)? {
            return Err(Error::Malformed);
        }
        let total = count
            .checked_mul(item_len)
            .and_then(|bytes| bytes.checked_add(4))
            .ok_or(Error::Malformed)?;
        let end = rva.checked_add(total).ok_or(Error::Malformed)?;
        if total > size || end > dump.len() {
            return Err(Error::Malformed);
        }
        Ok((0..count).map(|index| rva + 4 + index * item_len).collect())
    }

    fn read_threads(
        &mut self,
        dump: &[u8],
        rva: usize,
        size: usize,
        item_len: usize,
    ) -> Result<(), Error> {
        for at in Self::items(dump, rva, size, item_len)? {
            // 线程记录里栈那一项：起点 u64（偏移 24）、大小 u32（32）、内容在文件里的位置 u32（36）
            let start = read_u64(dump, at + 24).ok_or(Error::Malformed)?;
            let stack_size = to_usize(read_u32(dump, at + 32).ok_or(Error::Malformed)?)?;
            let stack_rva = to_usize(read_u32(dump, at + 36).ok_or(Error::Malformed)?)?;
            if stack_size == 0 {
                continue;
            }
            check_inside(dump, stack_rva, stack_size)?;
            self.stacks.push(Block {
                start,
                size: stack_size,
                rva: stack_rva,
            });
        }
        Ok(())
    }

    fn read_modules(&mut self, dump: &[u8], rva: usize, size: usize) -> Result<(), Error> {
        for at in Self::items(dump, rva, size, MODULE_LEN)? {
            let base = read_u64(dump, at).ok_or(Error::Malformed)?;
            let image_size = read_u32(dump, at + 8).ok_or(Error::Malformed)?;
            self.modules
                .push((base, base.saturating_add(u64::from(image_size))));
        }
        Ok(())
    }

    fn read_memory(&mut self, dump: &[u8], rva: usize, size: usize) -> Result<(), Error> {
        for at in Self::items(dump, rva, size, MEMORY_LEN)? {
            let start = read_u64(dump, at).ok_or(Error::Malformed)?;
            let block_size = to_usize(read_u32(dump, at + 8).ok_or(Error::Malformed)?)?;
            let block_rva = to_usize(read_u32(dump, at + 12).ok_or(Error::Malformed)?)?;
            if block_size == 0 {
                continue;
            }
            check_inside(dump, block_rva, block_size)?;
            self.memory.push(Block {
                start,
                size: block_size,
                rva: block_rva,
            });
        }
        Ok(())
    }

    /// 内存块里没有用户的东西：整块都在某个模块的映像里（代码窗口、模块头），或者是系统共享数据页。
    fn is_harmless(&self, block: &Block) -> bool {
        let (start, end) = block.span();
        start == SHARED_USER_DATA
            || self
                .modules
                .iter()
                .any(|&(module_start, module_end)| module_start <= start && end <= module_end)
    }
}

/// 按起点排好的一组不重叠的地址范围，查一个值落不落在里面。
struct RangeSet(Vec<(u64, u64)>);

impl RangeSet {
    fn new(mut ranges: Vec<(u64, u64)>) -> Self {
        ranges.retain(|&(start, end)| start < end);
        ranges.sort_unstable();
        Self(ranges)
    }

    fn contains(&self, value: u64) -> bool {
        let after = self.0.partition_point(|&(start, _)| start <= value);
        after
            .checked_sub(1)
            .and_then(|index| self.0.get(index))
            .is_some_and(|&(_, end)| value < end)
    }
}

/// 清一条线程的栈：按地址对齐的 8 字节一格，值落在模块或栈里的留下，别的清零。
fn clear_stack(
    dump: &mut [u8],
    stack: &Block,
    keep: &RangeSet,
    report: &mut Report,
) -> Result<(), Error> {
    let end = stack.rva.checked_add(stack.size).ok_or(Error::Malformed)?;
    let region = dump.get_mut(stack.rva..end).ok_or(Error::Malformed)?;
    // 栈的起点在地址上没对齐的话，开头那几个字节不成一格，清掉
    let head = usize::try_from(stack.start.wrapping_neg() % 8)
        .unwrap_or(0)
        .min(region.len());
    report.stack_bytes_cleared += clear(region.get_mut(..head).unwrap_or_default());
    let mut at = head;
    while let Some(next) = at.checked_add(8) {
        let Some(slot) = region.get_mut(at..next) else {
            break;
        };
        let value = <[u8; 8]>::try_from(&*slot)
            .map(u64::from_le_bytes)
            .unwrap_or(0);
        if value != 0 {
            if keep.contains(value) {
                report.stack_slots_kept += 1;
            } else {
                report.stack_bytes_cleared += clear(slot);
            }
        }
        at = next;
    }
    // 不够一格的尾巴
    report.stack_bytes_cleared += clear(region.get_mut(at..).unwrap_or_default());
    Ok(())
}

/// 清零，返回清掉了多少个非零字节。
fn clear(bytes: &mut [u8]) -> usize {
    let dirty = bytes.iter().filter(|&&byte| byte != 0).count();
    bytes.fill(0);
    dirty
}

/// 把 `dump` 里所有的 `pattern`（不分大小写）清零，返回找到几处。
fn wipe(dump: &mut [u8], pattern: &[u8]) -> usize {
    let Some(&first) = pattern.first() else {
        return 0;
    };
    let first = first.to_ascii_lowercase();
    let mut found = 0;
    let mut at = 0usize;
    while let Some(end) = at.checked_add(pattern.len()) {
        let Some(window) = dump.get_mut(at..end) else {
            break;
        };
        if window.first().map(u8::to_ascii_lowercase) == Some(first)
            && window.eq_ignore_ascii_case(pattern)
        {
            window.fill(0);
            found += 1;
            at = end;
        } else {
            at += 1;
        }
    }
    found
}

fn read_u32(data: &[u8], at: usize) -> Option<u32> {
    let bytes = data.get(at..at.checked_add(4)?)?;
    <[u8; 4]>::try_from(bytes).ok().map(u32::from_le_bytes)
}

fn read_u64(data: &[u8], at: usize) -> Option<u64> {
    let bytes = data.get(at..at.checked_add(8)?)?;
    <[u8; 8]>::try_from(bytes).ok().map(u64::from_le_bytes)
}

fn to_usize(value: u32) -> Result<usize, Error> {
    usize::try_from(value).map_err(|_| Error::Malformed)
}

/// `[rva, rva + size)` 在文件里。
fn check_inside(dump: &[u8], rva: usize, size: usize) -> Result<(), Error> {
    let end = rva.checked_add(size).ok_or(Error::Malformed)?;
    if end > dump.len() {
        return Err(Error::Malformed);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 模块映像：0x7ff6_0000_0000 起 0x10000 字节。
    const MODULE_BASE: u64 = 0x7ff6_0000_0000;
    const MODULE_SIZE: u32 = 0x1_0000;
    /// 线程栈：0xf9_2100_0000 起 0x200 字节。
    const STACK_BASE: u64 = 0xf9_2100_0000;
    const STACK_SIZE: usize = 0x200;
    const WINDOW_LEN: usize = 16;
    const TEB_LEN: usize = 64;
    const SHARED_LEN: usize = 32;
    const TABLE_LEN: usize = 96;

    fn put_u32(out: &mut Vec<u8>, value: u32) {
        out.extend_from_slice(&value.to_le_bytes());
    }

    fn put_u64(out: &mut Vec<u8>, value: u64) {
        out.extend_from_slice(&value.to_le_bytes());
    }

    fn size32(size: usize) -> u32 {
        u32::try_from(size).unwrap()
    }

    fn utf16(text: &str) -> Vec<u8> {
        text.encode_utf16().flat_map(u16::to_le_bytes).collect()
    }

    /// 栈的内容：头 3 格是指针（返回地址、帧指针、返回地址），然后是小整数、堆指针、UTF-8 和 UTF-16 的文字。
    fn stack_bytes(secret: &str) -> Vec<u8> {
        let mut stack = Vec::new();
        put_u64(&mut stack, MODULE_BASE + 0x1234);
        put_u64(&mut stack, STACK_BASE + 0x80);
        put_u64(&mut stack, MODULE_BASE + 0x2000);
        put_u64(&mut stack, 42);
        put_u64(&mut stack, 0x1ca0_0001_0000);
        stack.extend_from_slice(secret.as_bytes());
        stack.extend_from_slice(&utf16(secret));
        stack.resize(STACK_SIZE, 0);
        stack
    }

    struct Parts {
        /// 线程栈的内容和它在内存里的起点。
        stack: Vec<u8>,
        stack_start: u64,
        /// 线程环境块之类的内存块：不在模块里，有文字。
        teb_text: String,
        /// 函数表里抄进来的东西；没有就不放这一项。
        function_table_text: Option<String>,
        /// 放一项整块内存的流（试“不收”）。
        with_full_memory: bool,
    }

    fn parts(secret: &str) -> Parts {
        Parts {
            stack: stack_bytes(secret),
            stack_start: STACK_BASE,
            teb_text: r"C:\Users\admin\AppData\Local".to_owned(),
            function_table_text: Some(r"C:\Users\admin\AppData\Local\x".to_owned()),
            with_full_memory: false,
        }
    }

    /// 拼好的转储，和各块在文件里的位置。
    struct Built {
        dump: Vec<u8>,
        stack_rva: usize,
        window_rva: usize,
        teb_rva: usize,
        shared_rva: usize,
        table_rva: usize,
    }

    /// 拼一份最小的转储：头、目录（线程、模块、内存，再按需加函数表、整块内存）、各个流和内存块。
    fn build(parts: &Parts) -> Built {
        let with_table = parts.function_table_text.is_some();
        let streams = 3 + usize::from(with_table) + usize::from(parts.with_full_memory);
        let thread_rva = HEADER_LEN + streams * DIRECTORY_ENTRY_LEN;
        let thread_len = 4 + THREAD_LEN;
        let module_rva = thread_rva + thread_len;
        let module_len = 4 + MODULE_LEN;
        let memory_rva = module_rva + module_len;
        let memory_len = 4 + 4 * MEMORY_LEN;
        let stack_rva = memory_rva + memory_len;
        let window_rva = stack_rva + STACK_SIZE;
        let teb_rva = window_rva + WINDOW_LEN;
        let shared_rva = teb_rva + TEB_LEN;
        let table_rva = shared_rva + SHARED_LEN;
        let table_len = if with_table { TABLE_LEN } else { 0 };
        let full_rva = table_rva + table_len;

        let mut dump = Vec::new();
        // 头
        dump.extend_from_slice(SIGNATURE);
        put_u32(&mut dump, 0xa793);
        put_u32(&mut dump, size32(streams));
        put_u32(&mut dump, size32(HEADER_LEN));
        put_u32(&mut dump, 0);
        put_u32(&mut dump, 0);
        put_u64(&mut dump, 0);
        assert_eq!(dump.len(), HEADER_LEN);
        // 目录
        let mut entry = |kind: u32, size: usize, rva: usize| {
            put_u32(&mut dump, kind);
            put_u32(&mut dump, size32(size));
            put_u32(&mut dump, size32(rva));
        };
        entry(STREAM_THREAD_LIST, thread_len, thread_rva);
        entry(STREAM_MODULE_LIST, module_len, module_rva);
        entry(STREAM_MEMORY_LIST, memory_len, memory_rva);
        if with_table {
            entry(STREAM_FUNCTION_TABLE, table_len, table_rva);
        }
        if parts.with_full_memory {
            entry(STREAM_MEMORY64_LIST, 8, full_rva);
        }
        assert_eq!(dump.len(), thread_rva);
        // 线程列表：一条线程
        put_u32(&mut dump, 1);
        put_u32(&mut dump, 4711); // 线程号
        put_u32(&mut dump, 0);
        put_u32(&mut dump, 0);
        put_u32(&mut dump, 0);
        put_u64(&mut dump, 0xf9_20ed_7000); // 线程环境块的地址
        put_u64(&mut dump, parts.stack_start);
        put_u32(&mut dump, size32(STACK_SIZE));
        put_u32(&mut dump, size32(stack_rva));
        put_u32(&mut dump, 0); // 上下文的大小
        put_u32(&mut dump, 0); // 上下文的位置
        assert_eq!(dump.len(), module_rva);
        // 模块列表：一个模块，名字不放进来
        put_u32(&mut dump, 1);
        put_u64(&mut dump, MODULE_BASE);
        put_u32(&mut dump, MODULE_SIZE);
        dump.resize(memory_rva, 0);
        // 内存列表：栈、模块里的代码窗口、线程环境块、系统共享数据页
        put_u32(&mut dump, 4);
        for (start, size, rva) in [
            (parts.stack_start, STACK_SIZE, stack_rva),
            (MODULE_BASE + 0x40, WINDOW_LEN, window_rva),
            (0xf9_20ed_7000, TEB_LEN, teb_rva),
            (SHARED_USER_DATA, SHARED_LEN, shared_rva),
        ] {
            put_u64(&mut dump, start);
            put_u32(&mut dump, size32(size));
            put_u32(&mut dump, size32(rva));
        }
        assert_eq!(dump.len(), stack_rva);
        // 内存块的内容
        dump.extend_from_slice(&parts.stack);
        dump.extend_from_slice(&[0x90; WINDOW_LEN]);
        let mut teb = utf16(&parts.teb_text);
        teb.resize(TEB_LEN, 0);
        dump.extend_from_slice(&teb);
        let mut shared = b"C:\\WINDOWS".to_vec();
        shared.resize(SHARED_LEN, 0);
        dump.extend_from_slice(&shared);
        assert_eq!(dump.len(), table_rva);
        // 函数表
        if let Some(text) = &parts.function_table_text {
            let mut table = utf16(text);
            table.resize(TABLE_LEN, 0);
            dump.extend_from_slice(&table);
        }
        // 整块内存（只用来试“不收”）
        if parts.with_full_memory {
            put_u64(&mut dump, 0);
        }
        Built {
            dump,
            stack_rva,
            window_rva,
            teb_rva,
            shared_rva,
            table_rva,
        }
    }

    fn contains(haystack: &[u8], needle: &[u8]) -> bool {
        haystack
            .windows(needle.len())
            .any(|window| window == needle)
    }

    fn slot(stack: &[u8], index: usize) -> u64 {
        u64::from_le_bytes(stack[index * 8..index * 8 + 8].try_into().unwrap())
    }

    #[test]
    fn the_stack_keeps_only_pointers_to_modules_and_the_stack() {
        let secret = "机密货主张三-SECRET998877";
        let mut built = build(&parts(secret));
        let report = scrub(&mut built.dump, &[]).unwrap();
        let stack = &built.dump[built.stack_rva..built.stack_rva + STACK_SIZE];
        // 两个返回地址和一个帧指针留下
        assert_eq!(slot(stack, 0), MODULE_BASE + 0x1234);
        assert_eq!(slot(stack, 1), STACK_BASE + 0x80);
        assert_eq!(slot(stack, 2), MODULE_BASE + 0x2000);
        // 小整数、堆指针清零
        assert_eq!(slot(stack, 3), 0);
        assert_eq!(slot(stack, 4), 0);
        assert_eq!(report.stack_slots_kept, 3);
        assert!(report.stack_bytes_cleared > 0);
        // 文字一个字节也不剩（UTF-8、UTF-16 都查）
        assert!(!contains(&built.dump, secret.as_bytes()));
        assert!(!contains(&built.dump, &utf16(secret)));
        assert!(!contains(&built.dump, b"SECRET"));
    }

    #[test]
    fn memory_blocks_outside_modules_are_cleared_and_harmless_ones_are_kept() {
        let mut built = build(&parts("x"));
        let window_before = built.dump[built.window_rva..built.window_rva + WINDOW_LEN].to_vec();
        let shared_before = built.dump[built.shared_rva..built.shared_rva + SHARED_LEN].to_vec();
        let report = scrub(&mut built.dump, &[]).unwrap();
        // 线程环境块里的路径清零；代码窗口、系统共享数据页原样
        assert!(
            built.dump[built.teb_rva..built.teb_rva + TEB_LEN]
                .iter()
                .all(|&byte| byte == 0)
        );
        assert_eq!(
            built.dump[built.window_rva..][..WINDOW_LEN],
            window_before[..]
        );
        assert_eq!(
            built.dump[built.shared_rva..][..SHARED_LEN],
            shared_before[..]
        );
        assert_eq!(report.memory_ranges_cleared, 1);
    }

    #[test]
    fn the_function_table_is_dropped_from_the_directory() {
        let mut built = build(&parts("x"));
        let report = scrub(&mut built.dump, &[]).unwrap();
        assert!(report.function_table_dropped);
        assert!(
            built.dump[built.table_rva..built.table_rva + TABLE_LEN]
                .iter()
                .all(|&byte| byte == 0)
        );
        // 目录里最后一项（函数表）整个清零，别的项还在
        let entry = |index: usize| -> [u32; 3] {
            let at = HEADER_LEN + index * DIRECTORY_ENTRY_LEN;
            [0, 4, 8].map(|delta| read_u32(&built.dump, at + delta).unwrap())
        };
        assert_eq!(entry(0)[0], STREAM_THREAD_LIST);
        assert_eq!(entry(1)[0], STREAM_MODULE_LIST);
        assert_eq!(entry(2)[0], STREAM_MEMORY_LIST);
        assert_eq!(entry(3), [0, 0, 0]);
        // 清理过的转储再清一遍，什么也不会再变
        let once = built.dump.clone();
        scrub(&mut built.dump, &[]).unwrap();
        assert_eq!(built.dump, once);
    }

    #[test]
    fn a_dump_without_a_function_table_is_fine() {
        let mut built = build(&Parts {
            function_table_text: None,
            ..parts("x")
        });
        let report = scrub(&mut built.dump, &[]).unwrap();
        assert!(!report.function_table_dropped);
    }

    #[test]
    fn names_are_wiped_wherever_they_are_in_both_encodings_ignoring_case() {
        let mut built = build(&parts("x"));
        // 放在被保留的地方（模块里的代码窗口）和文件末尾
        built.dump[built.window_rva..built.window_rva + 5].copy_from_slice(b"AdMiN");
        built.dump.extend_from_slice(&utf16("jack-PC"));
        built.dump.extend_from_slice(b"..ADMIN..");
        let names = name_patterns(["admin", "JACK-pc"]);
        let report = scrub(&mut built.dump, &names).unwrap();
        let lower = built.dump.to_ascii_lowercase();
        assert!(!contains(&lower, b"admin"));
        assert!(!contains(&lower, &utf16("admin")));
        assert!(!contains(&lower, &utf16("jack-pc")));
        assert!(!contains(&lower, b"jack-pc"));
        assert!(report.names_wiped >= 3, "{report:?}");
    }

    #[test]
    fn short_names_are_not_wiped_because_they_would_damage_ordinary_bytes() {
        assert!(name_patterns(["ab"]).is_empty());
        // 三个字符：只抹 UTF-16 的；四个字符起 UTF-8 的也抹
        assert_eq!(name_patterns(["abc"]), vec![utf16("abc")]);
        assert_eq!(
            name_patterns(["abcd"]),
            vec![utf16("abcd"), b"abcd".to_vec()]
        );
        // 中文名两个字就够特别了：UTF-16 有 4 个非零字节，UTF-8 有 6 个字节
        assert_eq!(name_patterns(["张三"]).len(), 2);
        // 同一个名字（大小写不同）只登记一次
        assert_eq!(name_patterns(["Admin", "ADMIN"]).len(), 2);
        assert!(name_patterns(["  ", ""]).is_empty());
    }

    #[test]
    fn a_stack_that_starts_off_the_8_byte_grid_is_cleared_up_to_the_grid() {
        // 栈的起点在 +3：头 5 个字节不成一格，清掉；之后每格按地址对齐，+5 处放一个返回地址，它要留下
        let mut stack = vec![0xAB; 5];
        stack.extend_from_slice(&(MODULE_BASE + 0x777).to_le_bytes());
        stack.extend_from_slice(b"tail-text-"); // 比一格多，尾巴也要清
        stack.resize(STACK_SIZE - 6, 0x41);
        stack.resize(STACK_SIZE, 0x41);
        let mut built = build(&Parts {
            stack,
            stack_start: STACK_BASE + 3,
            ..parts("x")
        });
        let report = scrub(&mut built.dump, &[]).unwrap();
        let region = &built.dump[built.stack_rva..built.stack_rva + STACK_SIZE];
        assert!(region[..5].iter().all(|&byte| byte == 0), "头 5 个字节");
        assert_eq!(slot(&region[5..], 0), MODULE_BASE + 0x777);
        assert!(
            region[13..].iter().all(|&byte| byte == 0),
            "后面都是文字，没有指针"
        );
        assert_eq!(report.stack_slots_kept, 1);
    }

    #[test]
    fn a_file_that_is_not_a_dump_is_refused() {
        assert_eq!(scrub(&mut [], &[]), Err(Error::Malformed));
        assert_eq!(scrub(&mut [0u8; 100], &[]), Err(Error::Malformed));
        // 截断：栈的内容超出了文件
        let mut built = build(&parts("x"));
        built.dump.truncate(built.stack_rva + 10);
        assert_eq!(scrub(&mut built.dump, &[]), Err(Error::Malformed));
        // 目录里的个数大得离谱
        let mut built = build(&parts("x"));
        built.dump[8..12].copy_from_slice(&u32::MAX.to_le_bytes());
        assert_eq!(scrub(&mut built.dump, &[]), Err(Error::Malformed));
        // 线程个数对不上流的大小
        let mut built = build(&parts("x"));
        let thread_rva = HEADER_LEN + 4 * DIRECTORY_ENTRY_LEN;
        built.dump[thread_rva..thread_rva + 4].copy_from_slice(&1000u32.to_le_bytes());
        assert_eq!(scrub(&mut built.dump, &[]), Err(Error::Malformed));
    }

    #[test]
    fn a_dump_with_full_memory_is_refused() {
        let mut built = build(&Parts {
            with_full_memory: true,
            ..parts("x")
        });
        assert_eq!(scrub(&mut built.dump, &[]), Err(Error::FullMemory));
    }

    #[test]
    fn range_sets_find_values_inside_ranges_only() {
        let set = RangeSet::new(vec![(100, 200), (300, 400), (50, 50)]);
        assert!(set.contains(100));
        assert!(set.contains(199));
        assert!(!set.contains(200));
        assert!(!set.contains(250));
        assert!(set.contains(300));
        assert!(!set.contains(49));
        assert!(!set.contains(50));
        assert!(!RangeSet::new(Vec::new()).contains(1));
    }
}
