"""Small command-line interface for the standalone engine."""
import argparse
import json
import sys
from pathlib import Path
from .engine import Engine


def main():
    parser = argparse.ArgumentParser(description="Analyze or solve a PiES worksheet without a GUI.")
    parser.add_argument("operation", choices=("analyze", "solve"))
    parser.add_argument("worksheet", help="Worksheet path, or - for standard input")
    parser.add_argument("--syntax", choices=("pies", "python"), default="pies")
    parser.add_argument("--block-solving", action="store_true", help="Solve dependency blocks where structurally applicable")
    parser.add_argument("--method", choices=("least_squares", "newton"), default="least_squares")
    args = parser.parse_args()
    path = Path(args.worksheet).resolve() if args.worksheet != "-" else None
    request = {"text": path.read_text(encoding="utf-8") if path else sys.stdin.read(),
               "uri": path.as_uri() if path else "stdin:pies", "syntax": args.syntax, "version": 0}
    with Engine() as engine:
        result = engine.analyze(request) if args.operation == "analyze" else engine.solve(request, method=args.method, blockSolving=args.block_solving)
        print(json.dumps(result, allow_nan=False))
    return 0 if args.operation == "analyze" or result["success"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
