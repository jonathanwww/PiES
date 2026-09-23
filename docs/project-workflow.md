# Projects, results and solving

Updated 2026-09-23. These commands live in the **PiES** menu and command palette.

## Save and open a portable project

1. Use **Save Project…** and choose a `.pies-project` file. The archive includes the project's equation worksheets, current editor text, variable/parameter/function metadata, Namespace and Script source, solver settings, stored result datasets, selected result and column preferences.
2. Use **Open Project…** to restore an archive. Worksheets open as separate project resources; importing never overwrites the original worksheet files. **Open Project Worksheet…** chooses another worksheet in the archive. New/example/proposed worksheets created while an imported project is active belong to that project.
3. Use **Apply namespace** if you want to execute the restored Namespace source. Opening a project does not run Namespace or Script code and does not carry over the previous project's live Python namespace.
4. Save with **Save Project…** again after editing imported worksheets. **Use Workspace Project** returns to the normal filesystem workspace and its separately scoped drafts/results/settings.

For filesystem worksheets, normal editor Save still writes the individual file. A portable project additionally captures related configuration and data. Namespace and Script drafts, object settings, solver settings and result column preferences are project-scoped; switching projects does not merge these fields.

Archives contain JSON metadata and JSON-lines result rows, not pickled Python objects. Installed packages, arbitrary namespace objects, open OS resources and custom Python-only object attributes are not included. Reapply saved source in an environment containing its required packages. Source restoration and execution are separate operations.

## Stored result datasets

Results reside in a project-scoped SQLite database, by default `.pies-data/results.sqlite`; `PIES_RESULT_STORE` can choose another database path. Completed rows survive an execution-worker reset. The database is local working storage; use **Save Project…** for a portable copy.

Results retrieves bounded row/column pages and sorts against the complete dataset in storage. Selected columns are retained for each run. Plot reads at most 500 solutions per page. Neither tab needs a complete result matrix in browser memory. Script requests receive metadata and lazy dataset handles; reading a NumPy `.data` array explicitly loads that dataset.

The Results export actions prompt for a local CSV file and stream all rows for all or chosen columns, independently of the visible table page. Selected solution values can be reused as guesses in the run's own worksheet. Cross-worksheet name matching remains deferred.

## Solver settings and live progress

The bottom bar always contains **Solve system**, counts/status and the settings gear. The button's label remains fixed while its color indicates state. Settings are applied together with **Save**; tolerance must be `1e-14` through `1`, and iteration limit must be an integer from `1` through `100000`.

**Solve dependency blocks separately** defaults to off. When enabled, structurally square equality systems are split into coupled blocks and solved in dependency order with the chosen least-squares or Newton method. Non-square systems, constraints and incomplete matchings explicitly fall back to the whole-system strategy. Newton still requires square equalities. The complete system is checked against the residual tolerance after every run.

During solving, the status bar shows elapsed time, run count and current block. Completed solutions appear before the entire sweep finishes. Graph shows failed-block context. Stop cooperatively cancels between evaluations and terminates an unresponsive worker when needed. A timed-out request also terminates its worker; reapply Namespace after a process reset. Previously completed rows remain available.

## Sweep preview and fixed data

Typing invokes analysis without executing parameter expressions. A sweep count appears when syntax alone determines it. For a dynamic expression, choose **Preview Parameter Sweep**: this explicitly evaluates parameters under the same execution trust requirement as Solve and reports the count/output. It does not solve the equations. Stateful parameter functions may therefore run once for preview and again for a later solve.

Only list-valued worksheet parameters create sweeps, with at most 10,000 combinations. Tuples and NumPy arrays remain fixed data. Use `list(array)` to request an explicit array sweep. Fixed array data is available to equation functions but excluded from scalar result-table columns.
