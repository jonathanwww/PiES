#!/usr/bin/env python3
"""Reproducible >=5,000-equation analysis benchmark; emits JSON for reports."""

import argparse
import json
import platform
import statistics
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from pies_core.analysis import Analyzer
from pies_core.language import parse_statement


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--equations", type=int, default=5000)
    parser.add_argument("--edits", type=int, default=15)
    args = parser.parse_args()
    if args.equations < 5000:
        parser.error("This acceptance benchmark requires at least 5000 equations.")
    analyzer = Analyzer()
    lines = ["x0 = 1"] + [f"x{i} = x{i-1} + 1" for i in range(1, args.equations)]
    parse_statement.cache_clear()
    request = {"uri": "benchmark.pies", "version": 1, "text": "\n".join(lines)}
    start = time.perf_counter()
    cold = analyzer.analyze(request)
    cold_wall = (time.perf_counter() - start) * 1000
    edits = []
    for edit in range(args.edits):
        index = args.equations // 2
        lines[index] = f"x{index} = x{index-1} + {edit+2}"
        request.update(version=edit+2, text="\n".join(lines))
        start = time.perf_counter()
        result = analyzer.analyze(request)
        edits.append({"wallMs": (time.perf_counter() - start) * 1000, **result["timing"]})
        assert result["structural"]["matched"] == args.equations
        assert result["timing"]["cachedStatements"] == args.equations - 1
    values = sorted(item["wallMs"] for item in edits)
    report = {
        "python": sys.version.split()[0], "platform": platform.platform(),
        "equations": args.equations, "unknowns": args.equations, "sparseEdges": args.equations * 2 - 1,
        "cold": {"wallMs": cold_wall, **cold["timing"]},
        "singleExpressionEdits": {"count": len(edits), "medianWallMs": statistics.median(values),
                                  "p95WallMs": values[min(len(values)-1, int(len(values)*0.95))],
                                  "maxWallMs": max(values), "cachedStatementsPerEdit": args.equations-1},
        "limitations": "Measures local Python analysis only; excludes startup, editor debounce, transport, rendering, and numerical solving. Full document scans and structural matching remain linear/sparse per snapshot; only statement parsing is cached.",
    }
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
