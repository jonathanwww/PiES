# PiES scripting API

The Theia port provides a Qt-free compatibility layer for the useful `EqSys` and `Results` interfaces from the original application. Scripts can inspect equations, update guesses and units, edit worksheet text, and read or modify named result datasets. This is a supported subset of the old object API, not the original Qt object graph.

Open an equation worksheet, then open **PiES → Open Script**. Paste Python into the Script editor and choose **Run script**, or press **Ctrl/⌘ + Enter** there. Output appears in Script and the separate Output panel. The [runnable example](../examples/legacy-script.py) uses [parameter-sweep.pies](../examples/parameter-sweep.pies); solve that worksheet before running it.

## Execution and worksheet context

Scripts run explicitly in the local Python execution worker. Workspace Trust must allow execution. Python imports, functions and other code run with that process's permissions; this is not a Python sandbox. Live equation analysis does not execute scripts or parameter expressions.

- `EqSys` represents the worksheet active when the script starts. Keep the intended `.pies` or `.pies-python` worksheet open and active before running a script.
- `Results.entries` contains dataset handles for the active project, including runs from its other worksheets. Ordinary Script requests carry no result-row history. Accessing `entry.data` or `Results.rows` explicitly loads that dataset.
- Each Script run receives fresh global bindings with access to the scientific namespace and `EqSys`/`Results`. Plain assignments and definitions are temporary and do not become solver symbols. Persist intentionally with `EqSys.namespace['factor'] = 3`, `EqSys.namespace['my_function'] = my_function`, or the Namespace editor. Existing mutable objects retain normal shared-reference mutation semantics; fresh bindings are not deep isolation of arbitrary Python objects.
- **Apply namespace** evaluates a fresh namespace; a failed update preserves the previous working namespace. Applying it successfully replaces earlier explicit namespace exports.
- **Stop** or a request timeout during a script terminates its execution process. Reapply your namespace afterward. A stopped script cannot return its pending object or worksheet changes; its uncommitted result transaction rolls back. Previously completed solve rows remain stored on disk.

## Equation-system objects

`EqSys.variables`, `EqSys.parameters`, `EqSys.functions`, and `EqSys.equations` are ordered/name-addressable collections appropriate for inspection with `keys()`, `values()`, `items()`, and iteration. Variables and functions use dictionaries; parameters and equations use mappings whose supported writes also update source text.

`EqSys.namespace` is the live Python namespace dictionary, so `EqSys.namespace['factor'] = 3` defines a constant for later equation evaluation. `EqSys.functions` describes function calls in the current worksheet, not every callable in that namespace.

### Variables, parameters and functions

Variables are inferred from equations. Their metadata supports both attribute access and dictionary access:

```python
variable = EqSys.variables['left']
variable.starting_guess = 50
variable.lower_bound = 0
variable.upper_bound = float('inf')
variable.unit = EqSys.ureg.newton

# Equivalent dictionary names:
variable['initial'] = 50
variable.update(lower=0, upper=None, unit='newton')
print(variable.name, variable.starting_guess, variable['unit'])

EqSys.parameters['load'].unit = 'newton'
# For a function actually called in the worksheet:
# EqSys.functions['pressure_drop']['unit'] = 'pascal'
```

| Object | Supported metadata | Other inspection fields |
| --- | --- | --- |
| `EqSys.variables[name]` | `initial` / `starting_guess`, `lower` / `lower_bound`, `upper` / `upper_bound`, `unit` | `name` |
| `EqSys.parameters[name]` | `unit`; assigning `expression` changes the worksheet declaration | `name`, `expression`, `range`, `code`, `tree`, `objects`, `functions`, `grid` |
| `EqSys.functions[name]` | `unit` | `name`; `signature` when available |

`starting_guess`, `lower_bound` and `upper_bound` also work as dictionary keys. Guesses must be finite numbers. Bounds use `None` for an unbounded end; reading `.lower_bound` or `.upper_bound` returns negative or positive infinity in that case. Bounds must satisfy `lower < upper` and contain the initial guess; inconsistent combinations appear as analysis errors. NaN and invalid infinite bounds are rejected.

Dictionary unit values are strings. Attribute `.unit` returns a Pint `Unit`, or `None` when no unit is set; assignment accepts a unit string, a Pint unit, or `None` to clear it. `EqSys.ureg` supplies the unit registry. Units provide metadata for conservative dimensional checking; they do not automatically convert numerical values.

The legacy setter is also available:

```python
EqSys.set_attr('left', 'Variables', 'starting_guess', 50)
EqSys.eq_manager.set_attr('load', 'Parameters', 'unit', 'newton')
```

The collection names here are exactly `Variables`, `Parameters`, and `Functions`. Rename symbols by editing their worksheet declarations and uses; changing `.name` is rejected. Metadata is associated with the worksheet URI. Custom Python-only attributes are not frontend settings or a portable project format.

Parameter `.code` is its compiled expression; `.tree` is an `ast.Assign`. `.objects` contains referenced names plus the parameter's own name; `.functions` describes calls. Reading `.grid` evaluates the grid to determine whether the parameter is a sweep. Use `.expression` when you only need the expression text. Retained metadata-object references stay live across source edits to the same worksheet while the object remains present.

### Equations and source edits

Equation entries are keyed by their current source text:

```python
for text, equation in EqSys.equations.items():
    print(text, equation.variables, equation.objects, equation.functions)

equation = EqSys.equations['left = 2 * right']
equation.equation = 'left = 3 * right'
# equation.input_form and equation['text'] are equivalent source setters.
```

An equation's `.tree` is an independent Python expression AST for its residual; editing this copy does not change the worksheet. `.residual` is a compiled expression. Equality residuals are left minus right. `<=` and `>=` use hinge residuals that are zero when satisfied. Evaluating either form yourself is an explicit Python operation:

```python
equation = next(iter(EqSys.equations.values()))
values = {**EqSys.namespace, 'load': 100, 'left': 60, 'right': 40}
print(eval(equation.residual, values))
```

Supported source-edit methods:

| Call | Effect |
| --- | --- |
| `EqSys.insert_equation(text, equation_tree=None)` | Insert an equation; replace an existing canonically equivalent equation instead of adding another copy. An optional legacy AST is a fallback if `text` is not an equation. |
| `EqSys.delete_equation(text)` | Delete matching equation statements; raise `KeyError` if none match. |
| `EqSys.insert_parameter(name, expression_or_ast)` | Insert or replace a parameter declaration. Accept expression text or a Python expression/assignment AST. |
| `EqSys.insert_parameter(declaration)` | Insert or replace a complete parameter declaration in the worksheet's dialect. |
| `EqSys.delete_parameter(name)` | Delete the parameter's declarations; raise `KeyError` if absent. |
| `EqSys.text = text` | Replace the complete worksheet text. |

For example, in a `.pies` worksheet:

```python
EqSys.insert_parameter('scale', '2')
EqSys.insert_equation('extra = scale * right')
EqSys.parameters['scale'].expression = '3'
EqSys.equations['extra = scale * right'] = 'extra = scale + right'
EqSys.delete_equation('extra = scale + right')
EqSys.delete_parameter('scale')

# The parameter/equation mappings also support these source operations:
EqSys.parameters['temporary'] = '7'
del EqSys.parameters['temporary']
```

`.pies` uses `=` for equations and `:=` for parameter declarations. `.pies-python` uses `==` and `=` respectively. `insert_parameter(name, expression)` chooses the correct declaration operator automatically. Equation text must use an equation operator supported by the active dialect. `EqSys.uri` and `EqSys.version` identify the source snapshot; treat them as read-only.

### Parameter grids and structural blocks

```python
print(EqSys.grid.get_grid())   # [{'load': 100}, {'load': 200}, {'load': 300}]
print(EqSys.grid.variables)    # Parameter names mapped to distinct sweep values.

# These commands change worksheet declarations:
# EqSys.grid.assign('load', [150, 250, 350])
# EqSys.grid.clear()          # Replace every sweep with its first value.

blocks, graph = EqSys.blocking(return_graph=True)
print(blocks)                 # List of sets of equation source strings.
print(list(graph.edges()))    # NetworkX directed dependency graph.
```

`get_grid()` explicitly evaluates parameter expressions. It returns Cartesian sweep combinations, with dependent parameters evaluated in dependency order; scalar parameters are omitted from the returned grid dictionaries. Without sweep parameters it returns `[{}]`. `grid.variables` is a computed snapshot; use `assign` or `clear` to change the grid. `grid.variables` and parameter `.grid` also evaluate expressions, so repeated reads can repeat user-defined function calls. Only lists supply sweep values. Tuples and NumPy arrays are fixed data, including multidimensional arrays; use `list(array)` or `list(tuple_value)` to sweep explicitly. Fixed data is available to expressions but omitted from scalar result columns. Namespace names take precedence over colliding worksheet parameters, with a diagnostic warning. The current runtime limits expansion to **10,000 rows**; this is separate from the number of equations.

`EqSys.blocking()` returns the blocks alone. Blocks come from structural matching and strongly connected components, ordered by dependency. They do not prove numerical rank, feasibility or uniqueness. The solver uses the assembled system by default. **Solver settings → Solve dependency blocks separately** enables numerical block execution for structurally square equalities, with explicit whole-system fallback for other systems. The entire residual is verified afterward. `EqSys.blocking()` remains structural inspection; it does not start a solve. Static sweep previews do not evaluate code; **PiES → Preview Parameter Sweep** is the separate explicit preflight command.

## Named result datasets

The entry name is its key in `Results.entries`:

```python
for name, entry in Results.entries.items():
    print(name, entry.variables, entry.data.shape)
    print(entry.information['message'])
```

| Entry field | Meaning |
| --- | --- |
| `entry.variables` | Ordered column names, including sweep parameters and solved variables. Names must be unique, nonempty strings. |
| `entry.data` | Lazily loaded two-dimensional NumPy array: rows are solutions, columns correspond to `variables`. Accessing it deliberately materializes that dataset. Numerical tables use floating-point data; mixed tables can use object data. |
| `entry.information` | Result metadata dictionary: worksheet `uri` and `version`, `success`, `message`, `residualNorm`, `elapsedMs`, and optional `output`. It also identifies the stored `datasetId` and `rowCount`; ordinary metadata has `rows: []`, not a copy of the full dataset. |
| `entry.temp_results` | Working row populated by `add_results` and appended by `commit_results`. Normally use those methods. |

Edit cell values through `entry.data`. On return, `variables` and `data` determine the exported columns and rows; changing `information['rows']` or `information['columns']` does not replace the table. Editing data does not recompute convergence or residual metadata. A script-created dataset likewise has not been checked by the solver.

```python
name = Results.create_entry(['input', 'output'])
Results.add_results(name, ['input', 'output'], [2, 4])
Results.commit_results(name)
Results.add_results(name, ['input', 'output'], [3, 9])
Results.commit_results(name)
Results.rename_entry(name, 'Calculated samples')
Results.entries['Calculated samples'].information['message'] = 'Computed by script'
```

| Interface | Behavior |
| --- | --- |
| `Results.create_entry(variables)` | Create an empty dataset with a fresh identity, add it at the start of history, and return its generated name. |
| `Results.base_name` | Prefix for generated names; default `Entry`. |
| `Results.rename_entry(old_name, new_name)` | Rename an entry while preserving its identity, creation time and worksheet/solver metadata. The new name must be a unique, nonempty string. |
| `Results.delete_entry(name)` | Remove a named entry. |
| `Results.add_results(name, variables, results)` | Fill the specified columns of the pending row. Supply equally sized sequences. Multiple calls can fill one row. |
| `Results.commit_results(name)` | Append the pending row and clear it. Fill every column first: unfilled cells start as NaN and cannot be exported. |
| `Results.columns` | Column names from the first entry in history, or `[]` when history is empty. |
| `Results.rows` | A list of row dictionaries from the first entry, or `[]`. This is an exported copy; edit `entry.data` to modify stored data. |

The first entry is normally the latest solve or newly created dataset. Selecting another run in the Results panel does not change these shortcuts; use `Results.entries[name]` when you need a specific run. Create an independent copy with `create_entry`, then assign a copy of its source data:

```python
source = Results.entries['Calculated samples']
copy_name = Results.create_entry(source.variables)
Results.entries[copy_name].data = source.data.copy()
```

Do not copy an entry object into a second dictionary key: the duplicated internal identity is rejected. Matrix dimensions must match the columns. Exported cells support finite real numbers and strings; `None` becomes an empty string. NaN, infinity, complex values and arbitrary objects are rejected. JSON transport preserves supported values, not a NumPy array's specific dtype. Result information must remain JSON-serializable. The history import/export helpers and underscored fields are transport internals, not legacy scripting contracts.

## Applying changes, errors and Undo

When a script finishes, the frontend receives object/dataset metadata and any changed worksheet text. It fetches visible result pages separately. Valid edits to materialized arrays are committed to the dataset store and temporary matrices are released; ordinary requests do not transfer all rows. Explicit legacy history-import callers retain bounded previews for compatibility. Changes to existing result names retain their frontend IDs. Worksheet edits carry the **original source version**, not a fabricated later version.

- If the same worksheet is still open at that version, source changes enter its editor as one undoable replacement. **Undo in that worksheet reverses the text change**. It does not reverse result history, variable settings, Python globals, or other effects of the script.
- If the worksheet changed or closed while the script ran, PiES preserves the current editor text. The Script panel offers **Open proposed worksheet** so you can review the script's proposed text separately.
- Manual metadata edits made while Python was running take precedence over conflicting returned script metadata.
- If a script raises an exception, valid changes made before the exception are retained and returned, together with captured output and the error. Scripts are not transactions.
- If result changes cannot be validated—for example, because a matrix has the wrong shape—the result transaction rolls back to its pre-script state without copying all history. Valid source and metadata changes still return, and the error explains the discarded result edits. Invalid metadata is rejected or repaired rather than silently sending invalid JSON.

Result history is stored on disk and scoped to the project. **PiES → Save Project…** includes datasets, supported metadata, solver settings and Namespace/Script source text. **Open Project…** restores those sources without executing them; use **Apply namespace** when ready. A project is a data/source archive, not a dump of live Python objects, imported packages or custom Python-only attributes. See [project workflow](project-workflow.md).

To use the core from a Python program, use the separate public [Engine API](headless-engine.md). To build a tab, use the [module API](module-api.md); the compatibility facade is intended for trusted scripts rather than frontend modules.

## Compatibility boundaries and evidence

The implemented contract covers the interfaces above, including attribute aliases, legacy AST insertion, source mutation, grids, structural blocking, and named result management. Qt widgets/signals, QObject internals, direct access to the old solver manager, arbitrary legacy private fields, and automatic restoration of an old application session are outside this contract. Solve through the workbench's Solve command; the facade does not provide the original solver's complete API.

This reference was checked against the primary implementation in [compatibility.py](../pies_core/compatibility.py), [runtime.py](../pies_core/runtime.py), and [frontend state](../theia-extension/src/browser/pies-state.ts). [Compatibility tests](../tests/test_pies_compatibility.py) and [Node/Python integration checks](../scripts/smoke-service.mjs) exercise the documented round trips and error handling. They support these tested behaviors, not a claim that every third-party Qt-era script will work unchanged.
