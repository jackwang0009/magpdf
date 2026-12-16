#!/usr/bin/env python3
"""汇总 `measure_line_lang.ps1` 量到的速度和内存：zh 和 auto 每页识别耗时的中位数、P95，同一种配置两遍之间的
差（噪声），英文模型的加载耗时，峰值内存（V09 报告 8.7、9.1 的补记）。

“每页识别耗时”是结果 JSON 里的 `timings.total`：从位图转换到出结果，含检测、方向、识别、按行复核，
不含读文件解码（解码另列）。每个进程的第一页单独列：它含会话刚建好的预热，auto 里还含加载英文模型的时间。

用法：python line_lang_timing.py out/ol-timing/timing.json [--json 汇总.json]
"""
from __future__ import annotations

import argparse
import json
import statistics
import sys
from pathlib import Path


def pct(values: list[float], q: float) -> float:
    """线性插值的分位数（q 在 0–100）。"""
    s = sorted(values)
    if not s:
        return float("nan")
    k = (len(s) - 1) * q / 100
    lo, hi = int(k), min(int(k) + 1, len(s) - 1)
    return s[lo] + (s[hi] - s[lo]) * (k - lo)


def stats(values: list[float]) -> dict[str, float]:
    return {
        "n": len(values),
        "median": round(statistics.median(values), 1) if values else float("nan"),
        "mean": round(statistics.fmean(values), 1) if values else float("nan"),
        "p95": round(pct(values, 95), 1),
        "max": round(max(values), 1) if values else float("nan"),
    }


def lang_of(stem: str) -> str:
    return stem.split("_")[0]


def fmt(s: dict[str, float]) -> str:
    return f"中位 {s['median']:7.1f}  平均 {s['mean']:7.1f}  P95 {s['p95']:7.1f}  最大 {s['max']:7.1f}  (n={s['n']})"


def main() -> None:
    ap = argparse.ArgumentParser(description="汇总按行复核语言的速度和内存")
    ap.add_argument("timing", type=Path)
    ap.add_argument("--json", type=Path)
    args = ap.parse_args()
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    data = json.loads(args.timing.read_text(encoding="utf-8-sig"))
    meta, runs = data["meta"], data["runs"]
    print(f"{meta['name']}：线程 {meta['threads']}，{meta['passes']} 遍，跑完 {meta['runs_completed']} 个进程；过滤 {meta['filter']}")

    out: dict[str, object] = {"sets": [], "speed": []}
    sets = [r for r in runs if r["kind"] == "set"]
    modes = [m for m in dict.fromkeys(r["mode"] for r in runs)]  # 出现的先后顺序：zh、auto、（auto-nums）
    print("\n== 每一遍（每个进程把整批图跑完）==")
    print(f"{'遍':<10}{'启动前系统CPU%':>14}{'墙上s':>8}{'CPU s':>8}{'峰值MB':>8}   每页识别耗时 ms（不含每个进程的第一页）")
    steady: dict[tuple[str, int], list[dict[str, object]]] = {}
    for r in sets:
        pages = r["pages"]
        first, rest = pages[0], pages[1:]
        totals = [p["total_ms"] for p in rest]
        with_decode = [p["total_ms"] + p["acquire_ms"] for p in rest]
        st = stats(totals)
        print(f"p{r['pass']}-{r['mode']:<7}{r['system_cpu_before_pct']:>14}{r['wall_s']:>8}{r['cpu_s']:>8}{r['peak_mb']:>8}   {fmt(st)}"
              f"   | 含解码 中位 {stats(with_decode)['median']} P95 {stats(with_decode)['p95']}")
        steady[(r["mode"], r["pass"])] = rest
        out["sets"].append({  # type: ignore[union-attr]
            "mode": r["mode"], "pass": r["pass"], "system_cpu_before_pct": r["system_cpu_before_pct"],
            "wall_s": r["wall_s"], "cpu_s": r["cpu_s"], "peak_mb": r["peak_mb"], "first_page_ms": first["total_ms"],
            "first_page_rec_en_load_ms": first["rec_en_load_ms"], "total": st, "total_with_decode": stats(with_decode),
            "rec_en_ms_total": round(sum(p["rec_en_ms"] for p in pages), 1),
            "picked": sum(p["picked"] for p in pages), "adopted": sum(p["adopted"] for p in pages),
            "disagreed": sum(p["disagreed"] for p in pages),
            "engine_load_ms": first["load_total_ms"],
            "rec_en_load_ms": round(sum(p["rec_en_load_ms"] for p in pages), 1),
        })

    print("\n== 第一页（会话刚建好；auto 里还含加载英文模型）==")
    for r in sets:
        p = r["pages"][0]
        print(f"p{r['pass']}-{r['mode']:<7}{p['stem']:<24}总 {p['total_ms']:8.1f} ms（含加载英文模型 {p['rec_en_load_ms']:6.1f}），引擎加载 {p['load_total_ms']:.1f} ms")

    print("\n== 英文模型加载耗时（auto 里每个进程一个数）==")
    loads = [sum(p["rec_en_load_ms"] for p in r["pages"]) for r in sets if r["mode"] == "auto"]
    print("  ", [round(x, 1) for x in loads], "ms")
    print("\n== 峰值工作集 MB ==")
    for mode in modes:
        peaks = [r["peak_mb"] for r in sets if r["mode"] == mode]
        print(f"  {mode:<10}{peaks}")
    zh_peak = statistics.fmean([r["peak_mb"] for r in sets if r["mode"] == "zh"]) if any(r["mode"] == "zh" for r in sets) else float("nan")
    for mode in modes:
        if mode != "zh":
            peak = statistics.fmean([r["peak_mb"] for r in sets if r["mode"] == mode])
            print(f"  {mode} 比 zh 多 {peak - zh_peak:.0f} MB（平均）")

    print("\n== 两遍合起来（每种配置 pass 数 × 每遍的页）==")
    pooled: dict[str, list[dict[str, object]]] = {m: [] for m in modes}
    for (mode, _), rest in steady.items():
        pooled[mode].extend(rest)
    summary: dict[str, object] = {}
    for mode in modes:
        if not pooled[mode]:
            continue
        st = stats([p["total_ms"] for p in pooled[mode]])  # type: ignore[misc]
        print(f"  {mode:<10}{fmt(st)}")
        by_lang = {}
        for lang in ("en", "mixed", "zh"):
            vals = [p["total_ms"] for p in pooled[mode] if lang_of(str(p["stem"])) == lang]
            if vals:
                by_lang[lang] = stats(vals)  # type: ignore[arg-type]
                print(f"     {lang:<8}{fmt(by_lang[lang])}")  # type: ignore[arg-type]
        summary[mode] = {"all": st, "by_lang": by_lang}
    out["pooled"] = summary

    # 同一页 auto 比 zh 多花多少（同一遍里按页配对）
    print("\n== 同一页比 zh 多花的时间（按页配对，ms）和倍数 ==")
    paired: dict[str, object] = {}
    for mode in modes:
        if mode == "zh":
            continue
        for pass_no in sorted({r["pass"] for r in sets}):
            z, a = steady.get(("zh", pass_no)), steady.get((mode, pass_no))
            if not z or not a or len(z) != len(a):
                continue
            diffs = [pa["total_ms"] - pz["total_ms"] for pz, pa in zip(z, a)]  # type: ignore[operator]
            ratios = [pa["total_ms"] / pz["total_ms"] for pz, pa in zip(z, a) if pz["total_ms"] > 0]  # type: ignore[operator]
            by_lang = {}
            for lang in ("en", "mixed", "zh"):
                d = [pa["total_ms"] - pz["total_ms"] for pz, pa in zip(z, a) if lang_of(str(pz["stem"])) == lang]  # type: ignore[operator]
                by_lang[lang] = {"median_extra_ms": round(statistics.median(d), 1), "mean_extra_ms": round(statistics.fmean(d), 1)} if d else None
            paired[f"{mode}-p{pass_no}"] = {"median_extra_ms": round(statistics.median(diffs), 1), "mean_extra_ms": round(statistics.fmean(diffs), 1),
                                            "median_ratio": round(statistics.median(ratios), 3), "by_lang": by_lang}
            print(f"  {mode} 第 {pass_no} 遍：多花 中位 {statistics.median(diffs):.1f} 平均 {statistics.fmean(diffs):.1f}；倍数 中位 {statistics.median(ratios):.3f}；按语言 {by_lang}")
    out["paired"] = paired

    print("\n== 噪声：同一种配置两遍之间 ==")
    noise: dict[str, object] = {}
    for mode in modes:
        sts = [(p, stats([x["total_ms"] for x in steady[(mode, p)]])) for p in sorted({r["pass"] for r in sets if r["mode"] == mode})]  # type: ignore[misc]
        if len(sts) >= 2:
            meds = [s["median"] for _, s in sts]
            p95s = [s["p95"] for _, s in sts]
            noise[mode] = {"median": meds, "p95": p95s,
                           "median_spread_pct": round(100 * (max(meds) - min(meds)) / min(meds), 1),
                           "p95_spread_pct": round(100 * (max(p95s) - min(p95s)) / min(p95s), 1)}
            print(f"  {mode:<10}中位 {meds}（差 {noise[mode]['median_spread_pct']}%）  P95 {p95s}（差 {noise[mode]['p95_spread_pct']}%）")  # type: ignore[index]
    out["noise"] = noise

    speed = [r for r in runs if r["kind"] == "speed"]
    if speed:
        print("\n== V09 速度页（300 dpi 噪声，每页连着识别几次，去掉每个进程第一页的第一次）==")
        names = {"speed_zh_contract_noise_300": "中文合同", "speed_en_bl_noise_300": "英文提单", "speed_en_packing_dense_noise_300": "英文装箱单（密）"}
        agg: dict[tuple[str, str], list[float]] = {}
        lines: dict[str, int] = {}
        for r in speed:
            for i, p in enumerate(r["pages"]):
                runs_ms = p["runs_total_ms"]
                vals = runs_ms if i > 0 else runs_ms[1:]
                agg.setdefault((r["mode"], p["stem"]), []).extend(vals)
                lines[p["stem"]] = p["lines"]
        for stem in names:
            row = []
            for mode in modes:
                vals = agg.get((mode, stem), [])
                if vals:
                    row.append(f"{mode} 中位 {statistics.median(vals):7.1f}（{min(vals):.0f}–{max(vals):.0f}，n={len(vals)}）")
            print(f"  {names[stem]}（{lines.get(stem)} 行）：" + "；".join(row))
            out["speed"].append({"page": names[stem], "lines": lines.get(stem), **{  # type: ignore[union-attr]
                mode: stats(agg.get((mode, stem), [])) for mode in modes}})
    if args.json:
        args.json.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
