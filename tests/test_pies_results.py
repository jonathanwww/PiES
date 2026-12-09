"""Core result ownership across ordinary solves and the supported scripting view."""

import unittest
from unittest.mock import patch

from pies_core import Engine


class ResultOwnershipTests(unittest.TestCase):
    def setUp(self):
        self.engine = Engine()
        self.addCleanup(self.engine.close)

    def test_normal_engine_lifecycle_does_not_construct_a_result_scripting_facade(self):
        with patch('pies_core.compatibility.ResultsFacade', side_effect=AssertionError('Scripting facade must not participate in a solve')):
            with Engine(project_id='headless-results') as engine:
                engine.update_namespace('def identity(value): return value')
                self.assertFalse(engine.analyze('identity(x)=2')['diagnostics'])
                result = engine.solve('a := list(range(125))\nidentity(x) = a')
                self.assertTrue(result['success'], result)
                self.assertEqual(result['rowCount'], 125)
                self.assertEqual(len(result['rows']), 100)
                self.assertEqual(len(result['rowOutcomes']), 100)
                history = engine.list_results()
                self.assertEqual(history[0]['id'], result['datasetId'])
                self.assertEqual(history[0]['result']['rows'], [])
                page = engine.result_page(result['datasetId'], offset=124, limit=1)
                self.assertAlmostEqual(page['rows'][0]['x'], 124)
                self.assertEqual(page['rowOutcomes'][0]['status'], 'valid')
                # A failed calculation before any live dataset event still gets history.
                failed = engine.solve('missing_function(x) = 2')
                self.assertFalse(failed['success'])
                self.assertEqual(failed['rowCount'], 0)
                self.assertEqual(engine.list_results()[0]['id'], failed['datasetId'])
                self.assertEqual(len(engine.list_results()), 2)

    def test_scripts_and_solves_share_names_without_sharing_mutable_entry_handles(self):
        first = self.engine.solve('x=2')
        script = self.engine.run_script("""
Results.base_name = 'Sample'
name = Results.create_entry(['x'])
Results.add_results(name, ['x'], [9])
Results.commit_results(name)
Results.rename_entry(name, 'Manual')
print(Results.entries['Entry 1'].data[0,0])
""")
        self.assertNotIn('error', script)
        self.assertEqual(script['output'], '2.0\n')
        manual = next(entry for entry in script['results'] if entry['name'] == 'Manual')
        self.assertEqual(self.engine.result_page(manual['id'])['rowOutcomes'][0]['status'], 'unverified')
        self.assertEqual(self.engine.result_page(first['datasetId'])['rowOutcomes'][0]['status'], 'valid')
        second = self.engine.solve('x=3')
        self.assertTrue(second['success'], second)
        self.assertEqual(self.engine.list_results()[0]['name'], 'Sample 1')
        script = self.engine.run_script("""
print(list(Results.entries))
print(Results.rows[0]['x'])
Results.entries['Entry 1'].data[0,0] = 7
""")
        self.assertNotIn('error', script)
        self.assertEqual(script['output'], "['Sample 1', 'Manual', 'Entry 1']\n3.0\n")
        old_page = self.engine.result_page(first['datasetId'])
        self.assertEqual(old_page['rows'], [{'x': 7}])
        self.assertEqual(old_page['rowOutcomes'][0]['status'], 'unverified')
        self.assertEqual(self.engine.result_page(second['datasetId'])['rowOutcomes'][0]['status'], 'valid')

    def test_script_entry_creation_respects_names_pending_in_the_dictionary(self):
        solved = self.engine.solve('x=2')
        script = self.engine.run_script("""
Results.rename_entry('Entry 1', 'Entry 2')
print(Results.create_entry(['x']))
""")
        self.assertNotIn('error', script)
        self.assertEqual(script['output'], 'Entry 3\n')
        self.assertEqual([entry['name'] for entry in script['results']], ['Entry 3', 'Entry 2'])
        renamed = next(entry for entry in script['results'] if entry['name'] == 'Entry 2')
        self.assertEqual(renamed['id'], solved['datasetId'])
        self.assertEqual(self.engine.result_page(renamed['id'])['rowOutcomes'][0]['status'], 'valid')

    def test_invalid_script_result_edits_roll_back_before_the_next_core_solve(self):
        solved = self.engine.solve('x=2')
        script = self.engine.run_script("""
Results.entries['Entry 1'].data[0,0] = 99
name = Results.create_entry(['x'])
Results.entries[name].data = [[1, 2]]
""")
        self.assertIn('Result edits were discarded', script['error'])
        self.assertEqual(len(script['results']), 1)
        original = self.engine.result_page(solved['datasetId'])
        self.assertEqual(original['rows'], [{'x': 2}])
        self.assertEqual(original['rowOutcomes'][0]['status'], 'valid')
        next_solve = self.engine.solve('x=4')
        self.assertTrue(next_solve['success'], next_solve)
        self.assertEqual([entry['name'] for entry in self.engine.list_results()], ['Entry 2', 'Entry 1'])
        script = self.engine.run_script("print(Results.rows[0]['x'])")
        self.assertEqual(script['output'], '4.0\n')
        self.assertNotIn('error', script)
