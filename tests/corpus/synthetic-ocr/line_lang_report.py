#!/usr/bin/env python3
"""按行复核语言（`--lang auto`）的评测汇总：挑了多少行、采用了多少行、采用之后对着标注变好还是变坏、
没采用的行里谁对（V09 报告 8.7、9.1 的补记用的就是它）。

输入是 `run_eval.ps1` 的两个输出目录：
  --auto  用 `--lang auto` 跑的（里面每个预测行带 recheck 记录：多语言读出什么、英文读出什么、采用了哪个）
  --zh    同一批图用 `--lang zh` 跑的（只用多语言模型；用来对字符准确率，并核对“没采用的行和 zh 一模一样”）

做什么：
  1. 核对：两次运行里每页每个预测行的框、置信度一样；文字只在被采用的行上不同。
  2. 每个挑去复核的行归三类：两个读法一样（same）、归一之后一样所以采用英文的（adopted）、
     读得不一样所以保留多语言的（disagreed）。
  3. 对着标注逐行判（只看匹配上了标注行的）：
     采用的行：英文的文字比多语言的离标注更近（变好）、更远（变坏）、一样远（没变）；
     不一致的行：多语言的更近、英文的更近、一样远——也就是“谁对”。
  4. 按页面语言、变体、是否被章压住分组；按挑行的下限（多语言结果里 ASCII 字母数字的个数）分档看，
     下限定在几是否合适；变坏的行逐条列出（太多就分类举例）。
  5. 字符准确率 zh → auto 的变化，带 95% 置信区间：按底页重抽样（同一个底页的各个变体共用文字，不能当独立样本）。

用法：
  python line_lang_report.py --auto out/ol-auto --zh out/ol-zh [--meta out/meta.json] [--json 汇总.json]
        [--worse 80] [--variants clean_300 noise_300 noise_200 photo_3mp]
"""
from __future__ import annotations

import argparse
import json
import random
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

from analyze import align, distance

DEFAULT_VARIANTS = ["clean_300", "noise_300", "noise_200", "photo_3mp"]
NUMERIC_LINE = re.compile(r"[\d,.\-:/ ]+")
DEFAULT_SWEEP = ["3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "14", "17", "21", "3:1", "3:2", "3:3", "3:5", "5:3", "7:3"]


def variant_key(info: dict[str, object]) -> str:
    return f"{info['variant']}_{info['res']}"


def alnum_count(text: str) -> int:
    return sum(1 for c in text if c.isascii() and c.isalnum())


def letter_count(text: str) -> int:
    return sum(1 for c in text if c.isascii() and c.isalpha())


def parse_rule(token: str) -> tuple[int, int]:
    """`7` 是 ASCII 字母数字至少 7 个；`3:1` 是至少 3 个字母数字、并且其中至少 1 个是字母。"""
    n, _, l = token.partition(":")
    return int(n), int(l or 0)


def alnum_bucket(n: int) -> str:
    for hi, name in ((3, "3"), (4, "4"), (6, "5-6"), (10, "7-10"), (20, "11-20")):
        if n <= hi:
            return name
    return "21+"


def line_shape(gt: str) -> str:
    """标注行的形状：只有数字和分隔符的（金额、数量之类）还是带字母的。"""
    return "纯数字（金额等）" if NUMERIC_LINE.fullmatch(gt) else "带字母"


def diff_kind(multilingual: str, english: str) -> str:
    """多语言和英文两个读法的差别归类：只差空格、只差全角半角、两样都有。"""
    ops = align(multilingual, english)
    space = any(g == " " or p == " " for g, p in ops)
    width = any(g != " " and p != " " for g, p in ops)
    if space and width:
        return "空格和全角半角都有"
    return "只差空格" if space else "只差全角半角"


def space_direction(multilingual: str, english: str) -> str:
    """英文比多语言多了空格还是少了空格（只看空格个数）。"""
    a, b = multilingual.count(" "), english.count(" ")
    return "英文多了空格" if b > a else ("英文少了空格" if b < a else "空格个数一样")


class Group:
    """一组里累计的量。"""

    def __init__(self) -> None:
        self.lines = 0  # 匹配上标注行、并且有复核记录的行
        self.same = 0
        self.adopted = 0
        self.disagreed = 0
        self.better = 0
        self.worse = 0
        self.unchanged = 0
        self.edits_saved = 0  # 采用的行里：多语言的编辑距离之和 − 英文的编辑距离之和
        self.multi_right = 0  # 不一致的行里：多语言的更近
        self.english_right = 0
        self.tie = 0
        self.disagree_edits_if_english = 0  # 不一致的行若也采英文，编辑距离能省多少（只作参考，设计里不这么做）

    def add(self, verdict: str, d_multi: int, d_en: int) -> None:
        self.lines += 1
        if verdict == "same":
            self.same += 1
        elif verdict == "adopted":
            self.adopted += 1
            self.edits_saved += d_multi - d_en
            if d_en < d_multi:
                self.better += 1
            elif d_en > d_multi:
                self.worse += 1
            else:
                self.unchanged += 1
        else:
            self.disagreed += 1
            self.disagree_edits_if_english += d_multi - d_en
            if d_multi < d_en:
                self.multi_right += 1
            elif d_en < d_multi:
                self.english_right += 1
            else:
                self.tie += 1

    def row(self) -> dict[str, object]:
        return {
            "matched_rechecked_lines": self.lines,
            "same": self.same,
            "adopted": self.adopted,
            "better": self.better,
            "worse": self.worse,
            "unchanged": self.unchanged,
            "edits_saved": self.edits_saved,
            "worse_per_better_pct": round(100 * self.worse / self.better, 2) if self.better else None,
            "disagreed": self.disagreed,
            "multilingual_closer": self.multi_right,
            "english_closer": self.english_right,
            "tie": self.tie,
            "disagree_edits_if_english": self.disagree_edits_if_english,
        }


def load_preds(run: Path) -> dict[str, dict[str, object]]:
    out: dict[str, dict[str, object]] = {}
    for p in sorted((run / "pred").glob("*.json")):
        out[p.stem] = json.loads(p.read_text(encoding="utf-8"))
    return out


def check_same_run(zh_preds: dict[str, dict[str, object]], auto_preds: dict[str, dict[str, object]]) -> dict[str, object]:
    """核对：auto 和 zh 的框、置信度完全一样；文字只在被采用的行上不同。"""
    result = {"images": 0, "lines": 0, "box_or_conf_differs": 0, "text_differs": 0, "text_differs_not_adopted": 0,
              "line_count_differs": 0, "missing": 0}
    for stem, auto in auto_preds.items():
        zh = zh_preds.get(stem)
        if zh is None:
            result["missing"] += 1  # type: ignore[operator]
            continue
        result["images"] += 1  # type: ignore[operator]
        za, aa = zh["lines"], auto["lines"]  # type: ignore[index]
        if len(za) != len(aa):  # type: ignore[arg-type]
            result["line_count_differs"] += 1  # type: ignore[operator]
            continue
        for lz, la in zip(za, aa):  # type: ignore[arg-type]
            result["lines"] += 1  # type: ignore[operator]
            if lz["points"] != la["points"] or lz["confidence"] != la["confidence"]:
                result["box_or_conf_differs"] += 1  # type: ignore[operator]
            if lz["text"] != la["text"]:
                result["text_differs"] += 1  # type: ignore[operator]
                rc = la.get("recheck")
                if not (rc and rc.get("adopted")):
                    result["text_differs_not_adopted"] += 1  # type: ignore[operator]
    return result


def page_sums(details: list[dict[str, object]], meta: dict[str, object], keep: set[str]) -> dict[tuple[str, str], list[int]]:
    """按 (语言, 底页) 累计 [标注字符数, 编辑距离]，用来按底页重抽样。"""
    sums: dict[tuple[str, str], list[int]] = defaultdict(lambda: [0, 0])
    for img in details:
        stem = Path(img["image"]).stem  # type: ignore[arg-type]
        info = meta["images"][stem]  # type: ignore[index]
        if variant_key(info) not in keep:
            continue
        m = img["metrics"]  # type: ignore[index]
        key = (str(img["lang"]), str(info["page"]))
        sums[key][0] += m["gt_chars"]
        sums[key][1] += m["edit_distance"]
    return sums


def bootstrap_delta(
    zh: dict[tuple[str, str], list[int]], auto: dict[tuple[str, str], list[int]], lang: str, rounds: int = 4000, seed: int = 20261216
) -> dict[str, object]:
    """字符准确率 zh → auto 的变化（百分点），按底页重抽样给 95% 区间。"""
    pages = sorted(p for (lg, p) in zh if lg == lang)
    chars = [zh[(lang, p)][0] for p in pages]
    ez = [zh[(lang, p)][1] for p in pages]
    ea = [auto[(lang, p)][1] if (lang, p) in auto else zh[(lang, p)][1] for p in pages]
    total = sum(chars)
    if not total:
        return {"pages": 0}
    point = 100 * (sum(ez) - sum(ea)) / total
    rng = random.Random(seed)
    deltas = []
    n = len(pages)
    for _ in range(rounds):
        idx = [rng.randrange(n) for _ in range(n)]
        c = sum(chars[i] for i in idx)
        deltas.append(100 * (sum(ez[i] for i in idx) - sum(ea[i] for i in idx)) / c)
    deltas.sort()
    return {
        "pages": n,
        "gt_chars": total,
        "zh": round(100 * (1 - sum(ez) / total), 3),
        "auto": round(100 * (1 - sum(ea) / total), 3),
        "delta": round(point, 3),
        "ci95": [round(deltas[int(0.025 * rounds)], 3), round(deltas[int(0.975 * rounds) - 1], 3)],
    }


def sweep_report(
    rows: list[dict[str, object]],
    zs: dict[tuple[str, str], list[int]],
    auto_preds: dict[str, dict[str, object]],
    meta: dict[str, object],
    rules: list[tuple[int, int]],
    keep: set[str],
) -> list[dict[str, object]]:
    """挑行规则（多语言结果里 ASCII 字母数字至少几个，可再要求其中至少几个是字母）扫一遍：每条规则下字符准确率
    zh → auto 的变化、采用后变好和变坏的行数。离线重算是精确的：比 `3` 更严的规则挑出的行是 `3` 挑出的行的子集，
    每个行的两个读法不变，只是少采用几行。"""
    langs = sorted({lg for lg, _ in zs})
    # 每条规则下，被挑中和被采用的预测行数（含没匹配上标注的行）
    pick_counts: dict[tuple[int, int], Counter[str]] = {r: Counter() for r in rules}
    for stem, p in auto_preds.items():
        info = meta["images"].get(stem)  # type: ignore[union-attr]
        if info is None or variant_key(info) not in keep:
            continue
        for line in p["lines"]:  # type: ignore[index]
            rc = line.get("recheck")
            if not rc:
                continue
            n, lt = alnum_count(rc["multilingual"]), letter_count(rc["multilingual"])
            for rule in rules:
                if n >= rule[0] and lt >= rule[1]:
                    pick_counts[rule]["picked"] += 1
                    if rc["adopted"]:
                        pick_counts[rule]["adopted"] += 1
    out: list[dict[str, object]] = []
    print("\n== 挑行规则扫一遍（离线重算；每格：字符准确率 zh → auto 的变化（百分点）[95% 区间]，采用后 变好/变坏）==")
    print("   规则 N 是字母数字至少 N 个；N:L 是再要求其中至少 L 个是字母")
    head = f"{'规则':>5}{'挑':>7}{'采用':>6}{'变好':>6}{'变坏':>5}{'坏/好%':>8}"
    for lg in langs:
        head += f"  {lg + ' Δ点 [区间]':<26}{'好/坏':>8}"
    print(head)
    for rule in rules:
        saved: dict[tuple[str, str], int] = defaultdict(int)
        better: Counter[str] = Counter()
        worse: Counter[str] = Counter()
        for r in rows:
            if r["vkey"] not in keep or not r["adopted"] or r["n"] < rule[0] or r["letters"] < rule[1]:  # type: ignore[operator]
                continue
            d = r["d_multi"] - r["d_en"]  # type: ignore[operator]
            saved[(str(r["lang"]), str(r["page"]))] += d
            if d > 0:
                better[str(r["lang"])] += 1
            elif d < 0:
                worse[str(r["lang"])] += 1
        as_ = {k: [v[0], v[1] - saved.get(k, 0)] for k, v in zs.items()}
        name = f"{rule[0]}:{rule[1]}" if rule[1] else str(rule[0])
        entry: dict[str, object] = {"rule": name, "min_alnum": rule[0], "min_letters": rule[1],
                                    "picked": pick_counts[rule]["picked"], "adopted": pick_counts[rule]["adopted"],
                                    "better": sum(better.values()), "worse": sum(worse.values()), "langs": {}}
        tb, tw = sum(better.values()), sum(worse.values())
        line = f"{name:>5}{pick_counts[rule]['picked']:>7}{pick_counts[rule]['adopted']:>6}{tb:>6}{tw:>5}{(100 * tw / tb if tb else 0):>8.2f}"
        for lg in langs:
            r = bootstrap_delta(zs, as_, lg, rounds=2000)
            entry["langs"][lg] = {**r, "better": better[lg], "worse": worse[lg]}  # type: ignore[index]
            cell = f"{r['delta']:+.3f} [{r['ci95'][0]:+.2f},{r['ci95'][1]:+.2f}]"  # type: ignore[index]
            line += f"  {cell:<26}{better[lg]:>4}/{worse[lg]:<3}"
        print(line)
        out.append(entry)
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description="按行复核语言的评测汇总")
    ap.add_argument("--auto", type=Path, required=True, help="--lang auto 的输出目录")
    ap.add_argument("--zh", type=Path, required=True, help="--lang zh 的输出目录（同一批图）")
    ap.add_argument("--meta", type=Path, default=Path(__file__).parent / "out" / "meta.json")
    ap.add_argument("--json", type=Path, help="把汇总写成 JSON")
    ap.add_argument("--worse", type=int, default=80, help="变坏的行最多逐条列出几条")
    ap.add_argument("--variants", nargs="+", default=DEFAULT_VARIANTS, help="按这几种变体算准确率的置信区间")
    ap.add_argument("--sweep", nargs="+", default=DEFAULT_SWEEP,
                    help="挑行规则扫一遍：`N` 是字母数字至少 N 个，`N:L` 再加至少 L 个字母（离线重算：更严的挑法挑出的行是"
                         "下限 3 时挑出的行的子集，多语言和英文两个读法不变）")
    args = ap.parse_args()
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    meta = json.loads(args.meta.read_text(encoding="utf-8"))
    auto_details = json.loads((args.auto / "details.json").read_text(encoding="utf-8"))
    zh_details = json.loads((args.zh / "details.json").read_text(encoding="utf-8"))
    auto_preds, zh_preds = load_preds(args.auto), load_preds(args.zh)

    print(f"auto：{len(auto_details)} 张图；zh：{len(zh_details)} 张图")
    same_run = check_same_run(zh_preds, auto_preds)
    print("\n== 核对：auto 和 zh 是不是同一批框、同一批置信度，文字只在被采用的行上不同 ==")
    print(json.dumps(same_run, ensure_ascii=False))

    # 逐页汇总（含没匹配上标注的行）
    summary = Counter()
    per_lang_summary: dict[str, Counter[str]] = defaultdict(Counter)
    for stem, p in auto_preds.items():
        rc = p.get("recheck") or {}
        lang = meta["pages"][str(meta["images"][stem]["page"])]["lang"] if stem in meta["images"] else "?"
        for k in ("picked", "read", "same", "adopted", "disagreed"):
            summary[k] += rc.get(k, 0)
            per_lang_summary[lang][k] += rc.get(k, 0)
        summary["pred_lines"] += len(p["lines"])
        summary["pages"] += 1
    print("\n== 挑了多少行（全部预测行，含没匹配上标注的）==")
    print(f"页 {summary['pages']}，预测行 {summary['pred_lines']}，挑 {summary['picked']}，英文读了 {summary['read']}；"
          f"一样 {summary['same']}，采用 {summary['adopted']}，不一致 {summary['disagreed']}")
    for lang, c in sorted(per_lang_summary.items()):
        print(f"  {lang:<6} 挑 {c['picked']}，一样 {c['same']}，采用 {c['adopted']}，不一致 {c['disagreed']}")

    groups: dict[str, dict[str, Group]] = defaultdict(lambda: defaultdict(Group))
    worse_lines: list[dict[str, object]] = []
    english_closer_lines: list[dict[str, object]] = []
    kinds: dict[str, Counter[str]] = defaultdict(Counter)
    zh_by_key: dict[tuple[str, int], dict[str, object]] = {}
    for img in zh_details:
        stem = Path(img["image"]).stem  # type: ignore[arg-type]
        for line, match in zip(img["lines"], img["metrics"]["matches"]):  # type: ignore[index]
            zh_by_key[(stem, match["gt_index"])] = line

    sweep_rows: list[dict[str, object]] = []  # 每个匹配上标注行、有复核记录的行，扫挑行下限时用
    gt_level = Counter()  # 逐条标注行对 zh 和 auto 的编辑距离：变好、变坏、没变
    gt_level_by_lang: dict[str, Counter[str]] = defaultdict(Counter)
    for img in auto_details:
        stem = Path(img["image"]).stem  # type: ignore[arg-type]
        info = meta["images"][stem]
        page = meta["pages"][str(info["page"])]
        lang = str(img["lang"])
        vkey = variant_key(info)
        for line, match in zip(img["lines"], img["metrics"]["matches"]):  # type: ignore[index]
            ann = page["anns"][match["gt_index"]]
            seal = "压章" if ann["under_seal"] else "没压章"
            # 逐条标注行：auto 和 zh 的编辑距离一比
            zl = zh_by_key.get((stem, match["gt_index"]))
            if zl is not None:
                dz, da = zl["edit_distance"], line["edit_distance"]
                verdict_gt = "变好" if da < dz else ("变坏" if da > dz else "没变")
                if zl["pred_text"] != line["pred_text"]:
                    gt_level[verdict_gt] += 1
                    gt_level_by_lang[lang][verdict_gt] += 1
                    gt_level["文字有变化"] += 1
                elif da != dz:
                    gt_level["文字没变但编辑距离变了（不该有）"] += 1
            rc = line.get("recheck")
            if rc is None:
                continue
            gt = line["gt_text"]
            multi, en = rc["multilingual"], rc["english"]
            d_multi, d_en = distance(gt, multi), distance(gt, en)
            if multi == en:
                verdict = "same"
            elif rc["adopted"]:
                verdict = "adopted"
            else:
                verdict = "disagreed"
            n = alnum_count(multi)
            sweep_rows.append({"lang": lang, "page": str(info["page"]), "vkey": vkey, "n": n, "letters": letter_count(multi),
                               "adopted": verdict == "adopted", "d_multi": d_multi, "d_en": d_en})
            for g, key in (
                ("lang", lang),
                ("lang_variant", f"{lang}|{vkey}"),
                ("lang_seal", f"{lang}|{seal}"),
                ("alnum", f"{lang}|{alnum_bucket(n)}"),
                ("alnum_all", alnum_bucket(n)),
                ("all", "全部"),
            ):
                groups[g][key].add(verdict, d_multi, d_en)
            if verdict == "adopted":
                kind = diff_kind(multi, en)
                kinds[lang][f"{kind}|{'好' if d_en < d_multi else ('坏' if d_en > d_multi else '平')}"] += 1
                if d_en > d_multi:
                    worse_lines.append({"image": stem, "lang": lang, "variant": vkey, "seal": seal, "gt": gt,
                                        "multilingual": multi, "english": en, "d_multi": d_multi, "d_en": d_en,
                                        "kind": kind, "space": space_direction(multi, en)})
            elif verdict == "disagreed" and d_en < d_multi:
                english_closer_lines.append({"image": stem, "lang": lang, "gt": gt, "multilingual": multi, "english": en,
                                             "d_multi": d_multi, "d_en": d_en})

    def show(title: str, name: str) -> None:
        print(f"\n== {title} ==")
        print(f"{'组':<28}{'有记录行':>8}{'一样':>7}{'采用':>7}{'变好':>7}{'变坏':>7}{'没变':>7}{'省编辑':>8}{'坏/好%':>8}"
              f"{'不一致':>8}{'多语言近':>8}{'英文近':>8}{'一样近':>8}{'若采英文省':>10}")
        for key, g in sorted(groups[name].items()):
            r = g.row()
            wb = "n/a" if r["worse_per_better_pct"] is None else f"{r['worse_per_better_pct']:.2f}"
            print(f"{key:<30}{r['matched_rechecked_lines']:>8}{r['same']:>7}{r['adopted']:>7}{r['better']:>7}{r['worse']:>7}"
                  f"{r['unchanged']:>7}{r['edits_saved']:>8}{wb:>8}{r['disagreed']:>8}{r['multilingual_closer']:>8}"
                  f"{r['english_closer']:>8}{r['tie']:>8}{r['disagree_edits_if_english']:>10}")

    print("\n（下面各表只数匹配上了标注行的预测行；“省编辑”是采用的行里多语言的编辑距离之和减英文的，正数就是净变好）")
    show("全部", "all")
    show("按页面语言", "lang")
    show("按页面语言和变体", "lang_variant")
    show("按页面语言、行有没有被章压住", "lang_seal")
    show("按多语言结果里 ASCII 字母数字的个数分档（看挑行的下限定在几合适）", "alnum_all")
    show("按页面语言和字母数字个数分档", "alnum")

    print("\n== 逐条标注行：auto 对 zh，文字有变化的行里，编辑距离变好、变坏、没变各多少 ==")
    print(dict(gt_level))
    for lang, c in sorted(gt_level_by_lang.items()):
        print(f"  {lang:<6} {dict(c)}")

    print("\n== 采用的行里，两个读法差在哪（差别类型|对着标注是好、坏、平）==")
    for lang, c in sorted(kinds.items()):
        print(f"  {lang:<6} {dict(sorted(c.items()))}")

    print(f"\n== 采用之后变坏的行：共 {len(worse_lines)} 条 ==")
    by_kind = Counter(f"{w['kind']}|{w['space']}" for w in worse_lines)
    print("按类型：", dict(by_kind))
    by_shape = Counter(f"{w['lang']}|{line_shape(str(w['gt']))}" for w in worse_lines)
    print("按标注行的形状：", dict(sorted(by_shape.items())))
    for w in worse_lines[: args.worse]:
        print(f"  [{w['lang']} {w['variant']} {w['seal']} {w['image']}] 标注 {w['gt']!r}  多语言 {w['multilingual']!r}"
              f"({w['d_multi']})  英文 {w['english']!r}({w['d_en']})")
    if len(worse_lines) > args.worse:
        print(f"  ……还有 {len(worse_lines) - args.worse} 条没列（--worse 可以加大）")

    print(f"\n== 没采用、而英文读得比多语言更接近标注的行（错过的）：共 {len(english_closer_lines)} 条，列前 25 条 ==")
    for w in english_closer_lines[:25]:
        print(f"  [{w['lang']} {w['image']}] 标注 {w['gt']!r}  多语言 {w['multilingual']!r}({w['d_multi']})  "
              f"英文 {w['english']!r}({w['d_en']})")

    # 字符准确率 zh → auto，按底页重抽样的 95% 区间
    keep = set(args.variants)
    zs, as_ = page_sums(zh_details, meta, keep), page_sums(auto_details, meta, keep)
    print(f"\n== 字符准确率 zh → auto（{', '.join(args.variants)} 合计；95% 区间按底页重抽样）==")
    accuracy: dict[str, object] = {}
    for lang in sorted({lg for lg, _ in zs}):
        r = bootstrap_delta(zs, as_, lang)
        accuracy[lang] = r
        print(f"  {lang:<6} 底页 {r.get('pages')}，标注字符 {r.get('gt_chars')}：zh {r.get('zh')} → auto {r.get('auto')}，"
              f"变化 {r.get('delta'):+} 个点（95% 区间 {r.get('ci95')}）")
    per_variant: dict[str, object] = {}
    for vkey in args.variants:
        zv, av = page_sums(zh_details, meta, {vkey}), page_sums(auto_details, meta, {vkey})
        for lang in sorted({lg for lg, _ in zv}):
            r = bootstrap_delta(zv, av, lang)
            per_variant[f"{lang}|{vkey}"] = r
            print(f"  {lang:<6} {vkey:<10} zh {r.get('zh')} → auto {r.get('auto')}，变化 {r.get('delta'):+}（95% 区间 {r.get('ci95')}）")

    sweep_out = sweep_report(sweep_rows, zs, auto_preds, meta, [parse_rule(t) for t in args.sweep], keep)

    if args.json:
        out = {
            "sweep": sweep_out,
            "same_run_check": same_run,
            "picked_summary": dict(summary),
            "groups": {g: {k: v.row() for k, v in sorted(rows.items())} for g, rows in groups.items()},
            "gt_level": dict(gt_level),
            "difference_kinds": {k: dict(v) for k, v in kinds.items()},
            "worse_lines": worse_lines,
            "english_closer_lines": english_closer_lines,
            "accuracy": accuracy,
            "accuracy_per_variant": per_variant,
        }
        args.json.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
