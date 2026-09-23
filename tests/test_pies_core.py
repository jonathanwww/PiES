"""Behavioral regression tests for the Qt-free service; run with unittest."""

import json
import math
import random
import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path

from pies_core.analysis import Analyzer, maximum_matching
from pies_core.language import parse_statement
from pies_core.runtime import Runtime


ROOT = Path(__file__).resolve().parents[1]
FIXTURES = Path(__file__).resolve().parent / "fixtures"


class AnalysisTests(unittest.TestCase):
    def setUp(self):
        self.analyzer = Analyzer()

    def analyze(self, text, **kw):
        return self.analyzer.analyze({"uri": "file:///test.pies", "version": 7, "text": text, **kw})

    def test_canonical_language_and_unknowns(self):
        result = self.analyze("a := 2\nx + y = a\nx - y = 1")
        self.assertFalse(result["diagnostics"])
        self.assertEqual([v["name"] for v in result["variables"]], ["x", "y"])
        self.assertEqual(result["structural"]["matched"], 2)
        self.assertEqual(result["version"], 7)

    def test_legacy_dialect_is_explicit(self):
        result = self.analyze("a=2\nx==a", syntax="python")
        self.assertEqual([p["name"] for p in result["parameters"]], ["a"])
        self.assertEqual([v["name"] for v in result["variables"]], ["x"])
        result = self.analyze("a=2\nx==a")
        self.assertEqual(result["parameters"], [])
        self.assertEqual(len(result["equations"]), 2)

    def test_blanks_comments_unary_and_snapshots(self):
        result = self.analyze("# comment\n\n-x = 1\n")
        self.assertFalse(result["diagnostics"])
        self.assertEqual(result["equations"][0]["text"], "-x = 1")
        result = self.analyze("# comment\n")
        self.assertEqual(result["equations"], [])
        self.assertEqual(result["variables"], [])

    def test_multiline_and_source_ranges(self):
        text = "# 😀\nα = (\n  1 + # comment\n  2\n)\nβ = α + 1 # 😀"
        result = self.analyze(text)
        self.assertFalse(result["diagnostics"])
        self.assertEqual(result["equations"][0]["range"], {"start": {"line": 1, "character": 0}, "end": {"line": 4, "character": 1}})
        last_line = text.splitlines()[-1]
        self.assertEqual(result["equations"][1]["range"]["end"]["character"], len(last_line.encode("utf-16-le")) // 2)

    def test_transient_syntax_recovers(self):
        result = self.analyze("x = (\ny = 2\nz =\nt = 3")
        self.assertEqual(len([d for d in result["diagnostics"] if d["code"] == "syntax"]), 2)
        self.assertEqual([e["text"] for e in result["equations"]], ["y = 2", "t = 3"])

    def test_duplicate_parameter_and_equation(self):
        result = self.analyze("a := 1\na := 2\nx = a\nx=a")
        codes = {d["code"] for d in result["diagnostics"]}
        self.assertIn("duplicate-parameter", codes)
        self.assertIn("duplicate-equation", codes)
        result = self.analyze("a := 2\nx=a")
        self.assertEqual(result["parameters"][0]["expression"], "2")
        self.assertFalse(result["diagnostics"])

    def test_analysis_never_executes_calls(self):
        self.analyzer.configure_namespace([{"name": "explode", "kind": "function"}])
        result = self.analyze("a := explode()\nx = a")
        self.assertFalse(result["diagnostics"])

    def test_dependency_cycles_unknown_functions_and_constraints(self):
        result = self.analyze("a := b+1\nb := a+1\nmissing(x) = a\nx < 3")
        codes = [d["code"] for d in result["diagnostics"]]
        self.assertEqual(codes.count("parameter-cycle"), 2)
        self.assertIn("unknown-function", codes)
        self.assertIn("syntax", codes)
        self.assertEqual([v["name"] for v in result["variables"]], ["x"])

    def test_undefined_parameter_dependency_is_not_a_solver_unknown(self):
        result = self.analyze("a := undefined_name + 1\nx = a")
        self.assertEqual([v["name"] for v in result["variables"]], ["x"])
        self.assertIn("parameter-unknown", {d["code"] for d in result["diagnostics"]})

    def test_lists_and_comprehensions_have_lexical_scope(self):
        result = self.analyze("a := [i*2 for i in range(3)]\nx = a")
        self.assertFalse(result["diagnostics"])
        self.assertEqual([v["name"] for v in result["variables"]], ["x"])

    def test_structural_matching_reports_pattern_only(self):
        result = self.analyze("x+y=2\n2*x+2*y=4")
        self.assertEqual(result["structural"]["status"], "structurally_square")
        result = self.analyze("x=1\nx=2\ny+z=4")
        self.assertEqual(result["structural"]["status"], "structurally_singular")

    def test_unit_mismatch(self):
        result = self.analyze("x=y", variables={"x": {"unit": "meter"}, "y": {"unit": "second"}})
        self.assertIn("unit-mismatch", {d["code"] for d in result["diagnostics"]})

    def test_5000_equations_incremental_cache(self):
        parse_statement.cache_clear()
        lines = ["x0 = 1"] + [f"x{i} = x{i-1} + 1" for i in range(1, 5000)]
        result = self.analyze("\n".join(lines))
        self.assertEqual(result["structural"]["matched"], 5000)
        self.assertEqual(result["timing"]["cachedStatements"], 0)
        lines[2500] = "x2500 = x2499 + 2"
        changed = self.analyze("\n".join(lines))
        self.assertEqual(changed["timing"]["cachedStatements"], 4999)
        self.assertEqual(changed["structural"]["unknowns"], 5000)
        self.assertLess(changed["timing"]["totalMs"], 5000, "A single edit should remain interactive, without dense matrix construction")

    def test_matching_against_exhaustive_small_graphs(self):
        rng = random.Random(42)

        def brute(adjacency, u=0, used=frozenset()):
            if u == len(adjacency):
                return 0
            best = brute(adjacency, u+1, used)
            for v in adjacency[u]:
                if v not in used:
                    best = max(best, 1 + brute(adjacency, u+1, used | {v}))
            return best

        for _ in range(60):
            graph = [[v for v in range(5) if rng.random() < 0.35] for _ in range(5)]
            matched, pairs = maximum_matching(graph, 5)
            self.assertEqual(matched, brute(graph))
            self.assertEqual(len({v for v in pairs if v >= 0}), matched)


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        self.runtime = Runtime()

    def solve(self, text, **kw):
        return self.runtime.solve({"uri": "file:///test.pies", "version": 3, "text": text, **kw})

    def test_linear_and_nonlinear_samples(self):
        # Keep known numerical cases stable while users edit the example worksheets.
        for filename, expected, syntax in [("welcome.pies", {"x": 6, "y": 4}, "pies"),
                                            ("nonlinear.pies", {"x": 3, "y": 4}, "pies"),
                                            ("legacy.pies-python", {"x": 6, "y": 4}, "python")]:
            result = self.solve((FIXTURES / filename).read_text(encoding="utf-8"), syntax=syntax)
            self.assertTrue(result["success"], result["message"])
            for name, value in expected.items():
                self.assertAlmostEqual(result["rows"][0][name], value, places=6)

    def test_cartesian_grids_and_dependent_parameters(self):
        result = self.solve("a := [1,2]\nb := [3,4]\nc := 2*a\nx = c+b")
        self.assertTrue(result["success"], result["message"])
        self.assertEqual(len(result["rows"]), 4)
        self.assertEqual(sorted(round(row["x"]) for row in result["rows"]), [5, 6, 7, 8])

    def test_namespace_execution_and_script_results(self):
        execution = self.runtime.update_namespace({"code": "print('namespace ready')\ndef f(x):\n    return x*2"})
        self.assertNotIn("error", execution)
        self.assertEqual(execution["output"], "namespace ready\n")
        result = self.solve("f(x) = 8")
        self.assertTrue(result["success"])
        execution = self.runtime.run_script({"code": "print(Results.rows[0]['x'])\nEqSys.variables['x']['initial'] = 7"})
        self.assertIn("4.0", execution["output"])
        self.assertEqual(execution["variables"]["x"]["initial"], 7)
        self.assertEqual(self.runtime.analyze({"uri": "file:///test.pies", "text": "f(x)=8"})["variables"][0]["initial"], 7)

    def test_variable_metadata_is_isolated_by_document_uri(self):
        first = {"uri": "file:///a.pies", "text": "x=1", "variables": {"x": {"initial": 0.5, "lower": 0, "upper": 2, "unit": "meter"}}}
        second = {"uri": "file:///b.pies", "text": "x=10"}
        self.runtime.analyze(first)
        result = self.runtime.analyze(second)
        self.assertEqual(result["variables"], [{"name": "x", "initial": 1.0, "lower": None, "upper": None, "unit": ""}])
        result = self.runtime.solve(second)
        self.assertTrue(result["success"], result["message"])
        self.assertAlmostEqual(result["rows"][0]["x"], 10)
        restored = self.runtime.analyze({"uri": first["uri"], "text": first["text"]})["variables"][0]
        self.assertEqual(restored["initial"], 0.5)
        self.assertEqual(restored["upper"], 2)
        self.assertEqual(restored["unit"], "meter")

    def test_script_uses_current_unsolved_document_and_retains_its_edits(self):
        first = {"uri": "file:///a.pies", "version": 1, "text": "a := 2\nx=a"}
        script = self.runtime.run_script({"document": first, "code": "print(EqSys.parameters['a'])\nEqSys.variables['x']['initial'] = 3"})
        self.assertNotIn("error", script)
        self.assertEqual(script["output"], "2\n")
        self.assertEqual(script["variables"]["x"]["initial"], 3)
        second = {"uri": "file:///b.pies", "version": 1, "text": "b := 5\nx=b\ny=x+1"}
        script = self.runtime.run_script({"document": second, "code": "print(sorted(EqSys.parameters))\nprint(EqSys.variables['x']['initial'])\nEqSys.variables['x']['initial']=4"})
        self.assertEqual(script["output"], "['b']\n1.0\n")
        self.assertNotIn("a", self.runtime.eqsys.parameters)
        script = self.runtime.run_script({"document": first, "code": "print(EqSys.variables['x']['initial'])"})
        self.assertEqual(float(script["output"].strip()), 3)
        self.assertNotIn("y", script["variables"])
        self.assertNotIn("b", self.runtime.eqsys.parameters)

    def test_script_refreshes_edited_equations_and_parameters_before_execution(self):
        first = {"uri": "file:///a.pies", "version": 1, "text": "a := 2\nx=a"}
        self.runtime.solve(first)
        edited = {"uri": first["uri"], "version": 2, "text": "a := 9\ny=a"}
        result = self.runtime.run_script({"document": edited, "code": "print(EqSys.parameters['a'])\nprint(sorted(EqSys.variables))\nprint(EqSys.version)"})
        self.assertEqual(result["output"], "9\n['y']\n2\n")
        self.assertEqual(len(self.runtime.eqsys.equations), 1)
        self.assertEqual(next(iter(self.runtime.eqsys.equations.values()))["text"], "y=a")
        result = self.runtime.solve(edited)
        self.assertTrue(result["success"], result["message"])
        self.assertAlmostEqual(result["rows"][0]["y"], 9)

    def test_failed_namespace_update_preserves_previous(self):
        self.runtime.update_namespace({"code": "a=3"})
        result = self.runtime.update_namespace({"code": "a=4\nraise ValueError('oops')"})
        self.assertIn("error", result)
        self.assertEqual(self.runtime.namespace["a"], 3)

    def test_analysis_does_not_execute_namespace_function(self):
        self.runtime.update_namespace({"code": "calls=0\ndef f():\n    global calls\n    calls+=1\n    return 2"})
        self.runtime.analyze({"text": "a := f()\nx=a"})
        self.assertEqual(self.runtime.namespace["calls"], 0)
        result = self.solve("a := f()\nx=a")
        self.assertTrue(result["success"])
        self.assertEqual(self.runtime.namespace["calls"], 1)

    def test_inconsistent_system_cannot_report_success(self):
        result = self.solve("x=1\nx=2")
        self.assertFalse(result["success"])
        self.assertGreater(result["residualNorm"], 0.1)

    def test_redundant_system_does_not_claim_uniqueness(self):
        result = self.solve("x+y=2\n2*x+2*y=4")
        self.assertTrue(result["success"], result["message"])
        self.assertIn("uniqueness is not guaranteed", result["message"])

    def test_inequality_constraints_check_actual_violation(self):
        result = self.solve("x>=2\nx<=3")
        self.assertTrue(result["success"], result["message"])
        self.assertGreaterEqual(result["rows"][0]["x"], 2-1e-8)
        result = self.solve("x>=3\nx<=2")
        self.assertFalse(result["success"])

    def test_bounds_and_newton(self):
        result = self.solve("x**2=4", variables={"x": {"initial": 1, "lower": 0, "upper": 3}})
        self.assertTrue(result["success"], result["message"])
        self.assertAlmostEqual(result["rows"][0]["x"], 2, places=6)
        result = self.solve("x+y=3\nx-y=1", method="newton")
        self.assertTrue(result["success"], result["message"])

    def test_cooperative_cancellation_retains_namespace(self):
        self.runtime.update_namespace({"code": "import time\nflag=42\ndef slow(x):\n    time.sleep(0.03)\n    return x*x"})
        result = {}
        self.runtime.begin_solve()
        worker = threading.Thread(target=lambda: result.update(self.runtime.solve({"text": "slow(x)=1000"}, reserved=True)))
        worker.start()
        time.sleep(0.04)
        self.runtime.cancel()
        worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertFalse(result["success"])
        self.assertIn("cancelled", result["message"])
        self.assertEqual(self.runtime.namespace["flag"], 42)

    def test_unknown_functions_and_partial_input_block_solve(self):
        result = self.solve("x =")
        self.assertFalse(result["success"])
        self.assertIn("Fix document errors", result["message"])

    def test_server_protocol_captures_user_stdout(self):
        requests = [
            {"id": 1, "method": "health", "params": {}},
            {"id": 2, "method": "updateNamespace", "params": {"code": "print('hello')\nk=2"}},
            {"id": 3, "method": "analyze", "params": {"uri": "file:///worker.pies", "version": 1, "text": "x=k"}},
            {"id": 4, "method": "solve", "params": {"uri": "file:///worker.pies", "version": 1, "text": "x=k"}},
        ]
        proc = subprocess.run([sys.executable, "-m", "pies_core.server"], input="\n".join(json.dumps(r) for r in requests)+"\n", text=True, capture_output=True, cwd=ROOT, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        responses = {r["id"]: r for r in map(json.loads, proc.stdout.splitlines()) if "id" in r}
        self.assertEqual(len(responses), 4)
        self.assertEqual(responses[2]["result"]["output"], "hello\n")
        self.assertTrue(responses[4]["result"]["success"])


if __name__ == "__main__":
    unittest.main()
