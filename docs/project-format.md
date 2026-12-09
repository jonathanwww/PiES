# Projects and result datasets

PiES stores result rows in SQLite through `pies_core.storage.ResultStore`. The
frontend keeps dataset metadata and requests pages; history does not contain a
copy of every result matrix. The database location is selected with
`PIES_RESULT_STORE`, and `PIES_PROJECT_ID` selects the active project. The headless
API can supply its own `ResultStore` instead. Omitting a database path creates a
temporary store for that engine session.

Every dataset has a stable ID, a name, its source document/revision, solver
summary, columns and row count. Dataset access is checked against the active
project. Result pages support column projection and sorting over the complete
dataset, and include original row indices so selecting a sorted row still reuses
the correct values. Page size is bounded at 2,000 rows. CSV export iterates the
complete dataset in batches and atomically replaces the selected output file.

Each page and bounded solve preview includes `rowOutcomes` aligned with its rows.
An outcome is `valid`, `failed`, or `unverified`, with a residual and diagnostic
when available. Older data and script-created/replaced values are unverified;
aggregate solve success never substitutes for per-row validity. Results labels
these statuses, Plot omits failed attempts, and failed attempts cannot be reused
as initial guesses. CSV appends `_pies_status`, `_pies_residual`, and
`_pies_message`; numeric suffixes avoid collisions with user columns. Consumers
that require exact CSV headers should account for these additional fields.

`contentRevision` changes when existing dataset contents are replaced. Reading
an unchanged script matrix or appending live rows does not change that revision.
Selections and asynchronous reads are invalidated on replacement. Editing a
matrix clears its former numerical validity; the edited data must be verified
again before being described as a solved result.

Completed sweep rows are committed as they arrive. Ordinary Script execution
receives lazy dataset handles through `Results`; running a script does not load
history rows. Explicit `Results.entries[name].data` access loads that one matrix
for NumPy compatibility, and `Results.rows` explicitly reads the latest dataset.
`create_entry`/`add_results`/`commit_results` append directly to storage. Script
result edits are transactional: valid partial edits survive a script exception,
while malformed matrices or non-finite cells roll back that script's result
changes. Materialized arrays are released after the script. Very large matrices
should be read through pages instead of the legacy `.data` convenience property.
The transaction owner spans execution and all postprocessing. An unexpected
postprocessing failure rolls back result edits and closes the transaction, so
later calculations cannot accidentally remain inside an uncommitted script.

## Portable `.pies-project` archives

`ProjectStore.save(path, manifest)` writes a ZIP archive with:

- `manifest.json`: schema version 2; project identity/name; worksheet snapshots
  and object metadata; Namespace and Script source; solver settings; result
  metadata; result column preferences and selected result.
- `results/<number>.jsonl`: one `{ "values": {...}, "outcome": {...} }` record
  per dataset row, preserving values and validity together.

The importer also reads schema version 1 archives, treating rows with no outcome
as unverified. New archives use version 2 so older applications reject the new
record format explicitly instead of misreading it. Existing archives are not
modified until saved to their selected destination.

The save is atomic: a completed temporary archive replaces the destination.
Saving or opening a project is disabled during execution to keep its snapshot
consistent. The archive contains source and data, not Python modules, pickles,
arbitrary object state or installed packages. Reinstalling needed Python packages
and explicitly applying saved Namespace source remain separate actions.

`ProjectStore.load(path)` validates the manifest, archive members, numeric values,
dataset row counts and column preferences before committing an import. It never
executes saved Python. Imports get new project/dataset IDs and new
`pies-project:/<project-id>/<index>/<filename>` worksheet URIs, with references
updated consistently. Original filesystem worksheets are not overwritten.
Failed imports roll back all imported datasets and leave the previous project
selected. Existing project datasets remain in the database.

The importer accepts at most 64 MiB of manifest JSON, 8 GiB of uncompressed
archive content, 8 MiB per result row, and 10,000 documents/datasets. It reads ZIP
members directly and does not extract arbitrary paths. A future incompatible
format needs a new schema version and an explicit migration.
