"""用 ZXing 识别引擎画出来的 Zint 条码（GS1-128、Code 39、EAN-13、UPC-A、ITF-14、Data Matrix、PDF417），
和应有的内容逐个对比。

先让引擎把样本画出来（PPM 和 samples.jsonl，一行一个样本）：

    $env:MAGPDF_COMPONENT_DUMP = "<目录>"
    cargo test -p magpdf-engine -- --ignored dump_zint

再识别：

    python tests/prototypes/components/check_barcodes.py <目录>

全部识别对了退出码 0，否则 1。要装 zxing-cpp 和 Pillow。GS1 的内容按 ZXing 给的可读形式比，应用标识符写在括号里。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import zxingcpp
from PIL import Image


def main(directory: Path) -> int:
    lines = (directory / "samples.jsonl").read_text(encoding="utf-8").splitlines()
    samples = [json.loads(line) for line in lines if line]
    failures = 0
    for sample in samples:
        image = Image.open(directory / sample["file"])
        barcode_format = getattr(zxingcpp.BarcodeFormat, sample["format"])
        results = zxingcpp.read_barcodes(image, formats=barcode_format)
        decoded = [result.text for result in results]
        ok = decoded == [sample["text"]]
        failures += not ok
        print(f"{'ok ' if ok else 'BAD'} {sample['file']} {sample['text']!r} -> {decoded!r}")
    print(f"{len(samples) - failures}/{len(samples)} 个识别正确")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main(Path(sys.argv[1])))
