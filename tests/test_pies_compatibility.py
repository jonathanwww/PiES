"""Legacy script compatibility and source/history round-trip behavior."""

import json
import unittest
from pathlib import Path

from pies_core.runtime import Runtime


ROOT = Path(__file__).resolve().parents[1]


class CompatibilityTests(unittest.TestCase):
    def setUp(self):
        self.runtime = Runtime()
        self.document = {"uri": "file:///legacy-script.pies", "version": 8, "text": "a := [2,3]\nx = a"}

    def run_code(self, code, **params):
        return self.runtime.run_script({"document": self.document, "code": code, **params})

    def test_original_shipped_script_runs(self):
        solved = self.runtime.solve(self.document)
        self.assertTrue(solved["success"], solved["message"])
        response = self.run_code((ROOT / "view/editor/default_text/editor.default.python.txt").read_text())
        self.assertNotIn("error", response)
        self.assertIn("[{'a': 2}, {'a': 3}]", response["output"])
        self.assertIn("['a', 'x']", response["output"])
        self.assertEqual(len(response["results"]), 1)

    def test_attribute_aliases_and_parameter_function_unit_metadata(self):
        self.runtime.update_namespace({"code": "def f(value):\n    return value"})
        self.document["text"] = "a := 2\nf(x) = a"
        response = self.run_code("""
EqSys.variables['x'].starting_guess = 1.5
EqSys.variables['x'].lower_bound = 0
EqSys.variables['x'].upper_bound = 5
EqSys.variables['x'].unit = EqSys.ureg.meter
EqSys.parameters['a'].unit = 'second'
EqSys.functions['f'].unit = 'meter'
print(EqSys.variables['x']['initial'])
print(EqSys.parameters['a'].name)
print(EqSys.functions['f'].unit)
""")
        self.assertNotIn("error", response)
        self.assertEqual(response["variables"]["x"]["initial"], 1.5)
        self.assertEqual(response["variables"]["x"]["lower"], 0)
        self.assertEqual(response["variables"]["x"]["unit"], "meter")
        self.assertEqual(response["parameters"], {"a": {"unit": "second"}})
        self.assertEqual(response["functions"], {"f": {"unit": "meter"}})
        self.assertIn("unit-mismatch", {d["code"] for d in self.runtime.analyzer.last_document.analysis["diagnostics"]})
        other = self.runtime.analyze({"uri": "file:///other.pies", "text": self.document["text"]})
        self.assertEqual(other["parameters"][0]["unit"], "")
        self.assertEqual(other["functionDetails"][0]["unit"], "")
        restored = self.runtime.analyze(self.document)
        self.assertEqual(restored["parameters"][0]["unit"], "second")

    def test_legacy_ast_mutations_return_actual_source_and_solve(self):
        response = self.run_code("""
import ast
EqSys.delete_equation('x = a')
EqSys.insert_parameter('a', ast.parse('a=7').body[0])
EqSys.insert_equation('x == a', ast.parse('x==a', mode='eval'))
EqSys.insert_parameter('extra', '9')
EqSys.delete_parameter('extra')
""")
        self.assertNotIn("error", response)
        changed = response["document"]
        self.assertEqual((changed["uri"], changed["version"]), (self.document["uri"], 8))
        self.assertIn("a := 7", changed["text"])
        self.assertIn("x == a", changed["text"])
        self.assertNotIn("extra", changed["text"])
        solved = self.runtime.solve({**changed, "version": 9})
        self.assertTrue(solved["success"], solved["message"])
        self.assertAlmostEqual(solved["rows"][0]["x"], 7)

    def test_direct_statement_mapping_writes_are_document_edits(self):
        response = self.run_code("""
EqSys.parameters['a'].expression = '[4,5]'
EqSys.equations['x = a'] = 'x = a + 1'
EqSys.equations['x = a + 1'].equation = 'x = a + 2'
""")
        self.assertNotIn("error", response)
        self.assertIn("a := [4,5]", response["document"]["text"])
        self.assertIn("x = a + 2", response["document"]["text"])

    def test_variable_and_parameter_references_remain_live_after_source_edits(self):
        response = self.run_code("""
variable = EqSys.variables['x']
parameter = EqSys.parameters['a']
EqSys.insert_parameter('b','5')
variable.starting_guess = 4
parameter.expression = '[6,7]'
parameter.unit = 'meter'
print(variable is EqSys.variables['x'])
print(parameter is EqSys.parameters['a'])
""")
        self.assertNotIn("error", response)
        self.assertEqual(response["output"], "True\nTrue\n")
        self.assertEqual(response["variables"]["x"]["initial"], 4)
        self.assertEqual(response["parameters"]["a"]["unit"], "meter")

    def test_python_only_array_attributes_survive_source_refresh(self):
        response = self.run_code("""
import numpy as np
variable = EqSys.variables['x']
variable.samples = np.array([1,2,3])
EqSys.insert_parameter('b','5')
print(variable.samples.tolist())
""")
        self.assertNotIn("error", response)
        self.assertEqual(response["output"], "[1, 2, 3]\n")
        self.assertEqual(self.runtime.eqsys.variables['x'].samples.tolist(), [1, 2, 3])
        self.assertNotIn("samples", response["variables"]["x"])
        json.dumps(response, allow_nan=False)

    def test_prepend_equation_does_not_reuse_another_equations_object(self):
        self.document["text"] = "x=1\ny=2"
        response = self.run_code("EqSys.text = 'z=3\\n' + EqSys.text\nprint([e.equation for e in EqSys.equations.values()])")
        self.assertNotIn("error", response)
        self.assertIn("['z=3', 'x=1', 'y=2']", response["output"])

    def test_grid_contains_sweeps_only_and_programmatic_grid_assignment(self):
        self.document["text"] = "constant := 10\na := [2,3]\nb := [4,5]\nx = constant+a+b"
        response = self.run_code("print(EqSys.grid.get_grid())\nEqSys.grid.assign('a', [8,9])")
        self.assertNotIn("error", response)
        self.assertNotIn("constant", response["output"])
        self.assertIn("{'a': 2, 'b': 4}", response["output"])
        self.assertIn("a := [8, 9]", response["document"]["text"])

    def test_unicode_multiline_source_deletion_preserves_neighbor(self):
        self.document["text"] = "# 😀 preserved\nα = (\n    1+2\n)\nβ = α+1\n"
        response = self.run_code("EqSys.delete_equation(next(iter(EqSys.equations)))")
        self.assertNotIn("error", response)
        self.assertEqual(response["document"]["text"], "# 😀 preserved\nβ = α+1\n")

    def test_blocking_returns_ordered_blocks_and_networkx_graph(self):
        self.document["text"] = "x=1\ny=x+1\nz=y+1"
        response = self.run_code("blocks, graph = EqSys.blocking(return_graph=True)\nprint(blocks)\nprint(list(graph.edges()))")
        self.assertNotIn("error", response)
        self.assertIn("[{'x=1'}, {'y=x+1'}, {'z=y+1'}]", response["output"])

    def test_deleting_an_equation_removes_all_duplicate_source_statements(self):
        self.document["text"] = "x=1\nx = 1\ny=2"
        response = self.run_code("EqSys.delete_equation('x=1')")
        self.assertEqual(response["document"]["text"], "y=2")

    def test_equation_ast_is_a_copy_and_residual_code_is_usable(self):
        self.document["text"] = "x=1"
        response = self.run_code("""
equation = next(iter(EqSys.equations.values()))
print(eval(equation.residual, {'x': 3}))
tree = equation.tree
tree.body.right.value = 99
""")
        self.assertNotIn("error", response)
        self.assertEqual(response["output"], "2\n")
        result = self.runtime.solve(self.document)
        self.assertTrue(result["success"], result["message"])
        self.assertAlmostEqual(result["rows"][0]["x"], 1)

    def history(self):
        return [{"id": "frontend-id", "name": "Baseline", "created": 1234, "configuration": 9,
                 "result": {"uri": self.document["uri"], "version": 7, "columns": ["x", "y"],
                            "rows": [{"x": 2, "y": 3}], "success": True, "residualNorm": 1e-12,
                            "message": "Solved", "elapsedMs": 50, "output": "original output"}}]

    def test_history_import_numpy_edit_and_rename_preserve_frontend_ids(self):
        response = self.run_code("""
print(Results.columns)
Results.entries['Baseline'].data *= 2
Results.rename_entry('Baseline', 'Doubled')
print(Results.rows)
""", results=self.history())
        self.assertNotIn("error", response)
        exported = response["results"][0]
        self.assertEqual(exported["name"], "Doubled")
        self.assertEqual((exported["id"], exported["created"], exported["configuration"]), ("frontend-id", 1234, 9))
        self.assertEqual(exported["result"]["rows"], [{"x": 4.0, "y": 6.0}])
        self.assertEqual(exported["result"]["output"], "original output")

    def test_multiline_numpy_result_array_is_preserved_without_truncation(self):
        response = self.run_code("import numpy as np\nResults.entries['Baseline'].data=np.array([[2,3],[4,5],[6,7]],dtype=np.float64)", results=self.history())
        self.assertNotIn("error", response)
        self.assertEqual(response["results"][0]["result"]["rows"], [{"x": 2, "y": 3}, {"x": 4, "y": 5}, {"x": 6, "y": 7}])

    def test_nonfinite_result_cells_are_reported_not_silently_discarded(self):
        response = self.run_code("Results.entries['Baseline'].data[0,0]=float('nan')", results=self.history())
        self.assertIn("Result cells must be finite", response["error"])
        self.assertEqual(response["results"][0]["result"]["rows"], self.history()[0]["result"]["rows"])

    def test_history_creation_commit_and_delete_round_trip(self):
        response = self.run_code("""
name = Results.create_entry(['x','y'])
Results.add_results(name, ['x','y'], [10,20])
Results.commit_results(name)
Results.rename_entry(name, 'Created')
Results.delete_entry('Baseline')
print(Results.rows)
""", results=self.history())
        self.assertNotIn("error", response)
        self.assertEqual(len(response["results"]), 1)
        created = response["results"][0]
        self.assertEqual(created["name"], "Created")
        self.assertNotEqual(created["id"], "frontend-id")
        self.assertEqual(created["result"]["rows"], [{"x": 10, "y": 20}])
        self.assertEqual(created["result"]["uri"], self.document["uri"])
        json.dumps(response, allow_nan=False)

    def test_error_returns_partial_source_metadata_and_history_changes(self):
        response = self.run_code("""
EqSys.variables['x'].starting_guess = 2.5
EqSys.insert_parameter('a', '4')
Results.rename_entry('Baseline', 'Renamed before error')
raise ValueError('deliberate')
""", results=self.history())
        self.assertIn("changes made before the error were retained", response["error"])
        self.assertIn("a := 4", response["document"]["text"])
        self.assertEqual(response["variables"]["x"]["initial"], 2.5)
        self.assertEqual(response["results"][0]["name"], "Renamed before error")

    def test_invalid_result_shape_rolls_back_history_without_losing_source_edits(self):
        response = self.run_code("EqSys.insert_parameter('a','6')\nResults.entries['Baseline'].data = []", results=self.history())
        self.assertIn("Result edits were discarded", response["error"])
        self.assertEqual(response["results"][0]["result"]["rows"], [{"x": 2, "y": 3}])
        self.assertIn("a := 6", response["document"]["text"])

    def test_grid_script_after_cancel_is_not_cancelled(self):
        self.runtime.cancel()
        response = self.run_code("print(EqSys.grid.get_grid())")
        self.assertNotIn("error", response)
        self.assertIn("[{'a': 2}, {'a': 3}]", response["output"])

    def test_nonfinite_metadata_cannot_swallow_document_changes(self):
        for mutation in ["EqSys.variables['x'].starting_guess=float('nan')",
                         "EqSys.variables['x'].update(initial=float('nan'))",
                         "EqSys.variables['x']={'initial':float('nan')}"]:
            with self.subTest(mutation=mutation):
                response = self.run_code("EqSys.insert_parameter('a','5')\n" + mutation)
                self.assertIn("error", response)
                self.assertIn("a := 5", response["document"]["text"])
                self.assertEqual(response["variables"]["x"]["initial"], 1)
                json.dumps(response, allow_nan=False)

    def test_duplicate_result_columns_are_rejected(self):
        response = self.run_code("Results.create_entry(['x','x'])", results=self.history())
        self.assertIn("unique", response["error"])
        self.assertEqual(len(response["results"]), 1)

    def test_duplicate_result_ids_and_invalid_names_cannot_reach_frontend(self):
        response = self.run_code("Results.entries['Copy'] = Results.entries['Baseline']", results=self.history())
        self.assertIn("unique IDs", response["error"])
        self.assertEqual(len(response["results"]), 1)
        response = self.run_code("Results.rename_entry('Baseline',17)", results=self.history())
        self.assertIn("nonempty string", response["error"])
        self.assertEqual(response["results"][0]["name"], "Baseline")

    def test_nonfinite_result_information_rolls_back_instead_of_breaking_json(self):
        response = self.run_code("Results.entries['Baseline'].information['residualNorm']=float('nan')", results=self.history())
        self.assertIn("Result edits were discarded", response["error"])
        json.dumps(response, allow_nan=False)


if __name__ == "__main__":
    unittest.main()
