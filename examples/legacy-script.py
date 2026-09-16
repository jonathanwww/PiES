"""Paste into PiES → Script after solving examples/parameter-sweep.pies.

Demonstrates the supported legacy EqSys/Results API without changing equations
or overwriting a saved result. It updates guesses/units and creates a new named
summary dataset. Run it again to create another independently named summary.
"""

if not {'left', 'right'} <= set(EqSys.variables) or 'load' not in EqSys.parameters:
    raise ValueError('Open and solve examples/parameter-sweep.pies first.')

# Pick a successful source run from this worksheet, independent of which result
# is currently selected in the Results panel. Underscored scratch names avoid
# advertising temporary script values as equation namespace symbols.
_source = next((
    _entry for _entry in Results.entries.values()
    if _entry.information.get('uri') == EqSys.uri
    and _entry.information.get('success')
    and {'load', 'left', 'right'} <= set(_entry.variables)
    and len(_entry.data)
), None)
if _source is None:
    raise ValueError('Solve the parameter-sweep worksheet before running this script.')

print('Equations:', list(EqSys.equations))
print('Variables:', list(EqSys.variables))
print('Parameters:', list(EqSys.parameters))
print('Functions:', list(EqSys.functions))
print('Parameter grid:', EqSys.grid.get_grid())  # Explicitly evaluates parameters.
_blocks, _graph = EqSys.blocking(return_graph=True)
print('Structural blocks:', _blocks)
print('Dependency edges:', list(_graph.edges()))

# Attribute and dictionary styles both update the Objects panel.
EqSys.variables['left'].starting_guess = 50
EqSys.variables['right']['initial'] = 25
for _variable_name in ('left', 'right'):
    _variable = EqSys.variables[_variable_name]
    _variable.lower_bound = 0
    _variable.upper_bound = float('inf')
    _variable.unit = EqSys.ureg.newton
EqSys.parameters['load'].unit = 'newton'

# Build a separate dataset. Fill every column before committing each row.
_created_name = Results.create_entry(['load', 'total', 'imbalance'])
_summary_name = 'Sweep summary'
_suffix = 2
while _summary_name in Results.entries:
    _summary_name = f'Sweep summary {_suffix}'
    _suffix += 1
Results.rename_entry(_created_name, _summary_name)
_indices = {name: _source.variables.index(name) for name in ('load', 'left', 'right')}
for _source_row in _source.data:
    _load = float(_source_row[_indices['load']])
    _left = float(_source_row[_indices['left']])
    _right = float(_source_row[_indices['right']])
    Results.add_results(
        _summary_name, ['load', 'total', 'imbalance'],
        [_load, _left + _right, _left - 2 * _right]
    )
    Results.commit_results(_summary_name)
Results.entries[_summary_name].information['message'] = (
    'Derived from a solved sweep: total = left + right; imbalance = left - 2*right.'
)

print('Created:', _summary_name)
print('Columns:', Results.entries[_summary_name].variables)
print(Results.entries[_summary_name].data)
print('All named runs:', list(Results.entries))

# Optional worksheet edits: uncomment, run, then solve the updated worksheet.
# Changes to equation text support Undo in its editor.
# EqSys.grid.assign('load', [150, 250, 350])
# EqSys.insert_parameter('scale', '2')
# EqSys.insert_equation('extra = scale * right')
# EqSys.delete_equation('extra = scale * right')
# EqSys.delete_parameter('scale')

# To remove a derived dataset later, use its exact displayed name:
# Results.delete_entry('Sweep summary')
