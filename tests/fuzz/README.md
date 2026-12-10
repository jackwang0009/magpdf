# 模糊测试的回归输入

每个目录对应 `engine/magpdf-fuzz` 的一个目标，里面的文件是以前让这个目标出过问题的输入。
`cargo test -p magpdf-fuzz` 每次都先跑它们，再跑种子和变异（见《测试计划》2.1）。

模糊测试找到的输入存在 `tests/out/fuzz/<目标>/`（不进版本库）。修好之后把它复制到这里，
起一个说明问题的名字，并在下面记一笔。

| 目标 | 文件 | 问题 |
| --- | --- | --- |
| filters | `lzw-code-past-next-entry` | LZW 数据里的码比码表的下一项还大时数组越界（panic）。现在报“LZW 数据损坏”。 |
| pdf_object | `real-beyond-int32`、`extgstate-flatness-overflow` | 超出 32 位整数范围的整数值实数写成不带小数点的数，PDFium 读回来变成 0。现在带 `.0`。 |
| content_rewrite | `delete-hides-continued-text`、`move-adds-hidden-text` | 不是缺陷：删掉、移动后面还有文字接着写的显示时，重写会留下一个不可见的显示。检查改成只比看得见的对象。 |
| content_rewrite | `delete-after-path-fast-path`、`delete-after-aborted-inline-image`、`delete-inside-aborted-inline-image-dict` | 对象前面紧挨着一处往后多读又退回来的地方（`m` 之后的快速路径停下、`BI` 的字典读到别的操作符作罢）时，删除把它的字节整段去掉，那次往后读就接着读到后面的内容，多出对象来。现在这种删除拒绝，交给 PDFium 的生成器；字节落在作罢的 `BI` 读过的范围里的对象（`BI` 的字典把 `-1"` 这样的词当成值读过去，主循环却当成操作符，所以这个范围里可能有好几个操作符），移动、改色也拒绝（往前插的数字会让 `BI` 把后面当成图像数据）。 |
| pdf_save | `root-is-xref-stream`、`root-is-object-stream` | `/Root` 指着交叉引用流或对象流的坏文件，完整重写、只留用得到的对象时容器被丢掉，新文件没有根对象，打不开。现在 trailer 直接指着的容器照样写出去。 |
