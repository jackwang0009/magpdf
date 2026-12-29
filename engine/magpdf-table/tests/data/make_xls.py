"""造 magpdf-table 测试用的表格样本（不用 Excel）。

    python -m pip install --target target\\tb-tools xlwt msoffcrypto-tool
    $env:PYTHONPATH = "target\\tb-tools"; python engine\\magpdf-table\\tests\\data\\make_xls.py

写在脚本旁边：basic.xls、date1904.xls、corners.xls、encrypted.xlsx（密码 magpdf）。
加 `--big 路径` 时另外写一份 20000 行 × 20 列的 xls（量耗时用，不提交）。
xlwt 写不出公式的结果（一律是空字串）和字符串结果后面的 STRING 记录，这里改它生成的记录流。
"""

import datetime as dt
import io
import struct
import sys
import zipfile
from pathlib import Path

import xlwt
from xlwt import CompoundDoc

HERE = Path(__file__).resolve().parent

BOF = 0x0809
FORMULA = 0x0006
STRING = 0x0207
BOUNDSHEET = 0x0085
ERRORS = {"#NULL!": 0x00, "#DIV/0!": 0x07, "#VALUE!": 0x0F, "#REF!": 0x17, "#NAME?": 0x1D, "#NUM!": 0x24, "#N/A": 0x2A}


def workbook(date1904=False):
    book = xlwt.Workbook(encoding="utf-8")
    # 不设的话记录里是库的默认值；不能带这台电脑的用户名
    book.owner = "magpdf"
    book.dates_1904 = date1904
    return book


def style(number_format):
    result = xlwt.XFStyle()
    result.num_format_str = number_format
    return result


def records(data):
    at = 0
    while at < len(data):
        kind, size = struct.unpack_from("<HH", data, at)
        yield at, kind, data[at + 4 : at + 4 + size]
        at += 4 + size


def set_formula_results(data, results):
    """results：{(第几个工作表, 行, 列): 数、字符串或 ('#N/A',)}。改完以后把 BoundSheet8 里的偏移重新对上。"""
    out = bytearray()
    sheet = -1
    offsets = {}
    bounds = []
    for at, kind, payload in records(data):
        if kind == BOF and struct.unpack_from("<H", payload, 2)[0] == 0x0010:
            sheet += 1
            offsets[at] = len(out)
        if kind == BOUNDSHEET:
            bounds.append((len(out) + 4, struct.unpack_from("<I", payload)[0]))
        after = b""
        if kind == FORMULA:
            row, col = struct.unpack_from("<HH", payload)
            wanted = results.pop((sheet, row, col), None)
            if wanted is not None:
                if isinstance(wanted, tuple):
                    result = bytes([2, 0, ERRORS[wanted[0]], 0, 0, 0, 0xFF, 0xFF])
                elif isinstance(wanted, str):
                    result = bytes([0, 0, 0, 0, 0, 0, 0xFF, 0xFF])
                    text = struct.pack("<HB", len(wanted), 1) + wanted.encode("utf-16le")
                    after = struct.pack("<HH", STRING, len(text)) + text
                else:
                    result = struct.pack("<d", wanted)
                payload = payload[:6] + result + payload[14:]
        out += struct.pack("<HH", kind, len(payload)) + payload + after
    for at, old in bounds:
        struct.pack_into("<I", out, at, offsets[old])
    assert not results, results
    return bytes(out)


def save(book, name, results=None):
    data = book.get_biff_data()
    if results:
        data = set_formula_results(data, dict(results))
    CompoundDoc.XlsDoc().save(str(HERE / name), data)


def basic():
    book = workbook()
    book.add_sheet("空表")

    sheet = book.add_sheet("清单")
    for col, name in enumerate(["品名", "数量", "单价", "日期", "时间", "备注"]):
        sheet.write(0, col, name)
    sheet.write(1, 0, "甲")
    sheet.write(1, 1, 12)
    sheet.write(1, 2, 0.1 + 0.2)
    sheet.write(1, 3, dt.date(2026, 12, 29), style("yyyy-mm-dd"))
    sheet.write(1, 4, dt.time(14, 30), style("h:mm"))
    sheet.write(1, 5, "含,逗号")

    sheet.write(2, 0, "乙")
    sheet.write(2, 1, -3)
    sheet.write(2, 2, 1234567890123456789.0)
    sheet.write(2, 3, dt.datetime(2026, 12, 29, 14, 30, 5), style("yyyy-mm-dd hh:mm:ss"))
    sheet.write(2, 4, 1.5, style("[h]:mm"))
    sheet.write(2, 5, True)

    sheet.write(3, 0, "丙")
    sheet.row(3).set_cell_error(1, 0x2A)  # #N/A（xlwt 不认这个写法，只认代码）
    sheet.write(3, 2, xlwt.Formula("1/0"))
    sheet.write(3, 3, xlwt.Formula("2+3"))
    sheet.write(3, 4, xlwt.Formula('"公式"&"的字"'))
    sheet.write(3, 5, False)

    # 只有格式、没有内容的一行
    sheet.write(4, 0, None, style("0.00"))

    sheet.write(5, 0, "  丁\u3000\u00a0")
    sheet.write(5, 1, 12.5, style("G/通用格式"))
    sheet.write(5, 2, 3.5, style("0.0kg"))
    sheet.write(5, 3, 0.25, style("0.00%"))
    sheet.write(5, 4, 1234.5, style("#,##0.00"))
    sheet.write(5, 5, 42, style("000000"))

    # 比一条记录还长的共享字符串（跨 CONTINUE）
    sheet.write(6, 0, "长" * 5000)
    sheet.write(6, 5, "尾")

    hidden = book.add_sheet("隐藏")
    hidden.write(0, 0, "机密")
    hidden.write(0, 1, "不列出来")
    hidden.visibility = 1

    merged = book.add_sheet("合并")
    merged.write_merge(0, 0, 0, 3, "出货清单")
    merged.write(1, 0, "品名")
    merged.write_merge(1, 1, 1, 3, "尺寸")
    merged.write_merge(2, 3, 0, 0, "甲")
    for row in (2, 3):
        for col in (1, 2, 3):
            merged.write(row, col, row * 10 + col)
    merged.write_merge(4, 4, 0, 3, "备注：两行")

    very_hidden = book.add_sheet("深藏")
    very_hidden.write(0, 0, "x")
    very_hidden.visibility = 2

    save(book, "basic.xls", {(1, 3, 2): ("#DIV/0!",), (1, 3, 3): 5.0, (1, 3, 4): "公式的字"})


def date1904():
    book = workbook(date1904=True)
    sheet = book.add_sheet("Sheet1")
    sheet.write(0, 0, "日期")
    sheet.write(0, 1, "时刻")
    sheet.write(1, 0, dt.date(2026, 12, 29), style("yyyy-mm-dd"))
    sheet.write(1, 1, dt.datetime(2026, 12, 29, 8, 0), style("yyyy-mm-dd hh:mm"))
    save(book, "date1904.xls")


def corners():
    """只有 A1 和 IV65536 两格。"""
    book = workbook()
    sheet = book.add_sheet("Sheet1")
    sheet.write(0, 0, "名称")
    sheet.write(65535, 255, "远")
    save(book, "corners.xls")


def encrypted():
    from msoffcrypto.format.ooxml import OOXMLFile

    plain = io.BytesIO()
    with zipfile.ZipFile(plain, "w", zipfile.ZIP_DEFLATED) as archive:
        parts = {
            "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
            "_rels/.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
            "</Relationships>",
            "xl/workbook.xml": '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
            '<sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
            "xl/_rels/workbook.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
            "</Relationships>",
            "xl/worksheets/sheet1.xml": '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
            '<row r="1"><c r="A1" t="inlineStr"><is><t>品名</t></is></c></row>'
            '<row r="2"><c r="A2" t="inlineStr"><is><t>甲</t></is></c></row>'
            "</sheetData></worksheet>",
        }
        for name, text in parts.items():
            archive.writestr(name, text.encode("utf-8"))
    plain.seek(0)
    with open(HERE / "encrypted.xlsx", "wb") as out:
        OOXMLFile(plain).encrypt("magpdf", out)


def big(path):
    book = workbook()
    sheet = book.add_sheet("Sheet1")
    for col in range(20):
        sheet.write(0, col, f"列{col + 1}")
    for row in range(1, 20001):
        for col in range(20):
            if col % 2:
                sheet.write(row, col, row * 100 + col + 0.5)
            else:
                sheet.write(row, col, f"货号-{row:05d}-{col}")
        if row % 1000 == 0:
            sheet.flush_row_data()
    book.save(str(path))


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--big":
        big(Path(sys.argv[2]))
    else:
        basic()
        date1904()
        corners()
        encrypted()
