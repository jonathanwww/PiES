"""Qt-free scripting facades for the original PiES EqSys and Results APIs.

Document mutations call back into the runtime and are returned as actual source
edits. These facades are used only by explicit script execution, never by live
analysis, so grid expressions and arbitrary Python remain execution-only.
"""

from __future__ import annotations

import ast
import copy
from contextlib import contextmanager
from itertools import zip_longest
import json
import math
import uuid
from collections import OrderedDict
from collections.abc import MutableMapping

from .analysis import maximum_matching
from .language import parse_statement


class MetadataObject(dict):
    """Mapping for new scripts, attribute-compatible with the old model objects."""

    aliases = {"starting_guess": "initial", "lower_bound": "lower", "upper_bound": "upper"}

    def __init__(self, values, owner):
        super().__init__(values)
        object.__setattr__(self, "_owner", owner)

    def __getattr__(self, name):
        key = self.aliases.get(name, name)
        if key not in self:
            raise AttributeError(name)
        value = self[key]
        if name == "lower_bound" and value is None:
            return -math.inf
        if name == "upper_bound" and value is None:
            return math.inf
        if name == "unit":
            return self._owner.ureg.Unit(value) if value else None
        return value

    def __setattr__(self, name, value):
        if name.startswith("_"):
            object.__setattr__(self, name, value)
        else:
            self[self.aliases.get(name, name)] = value

    def __setitem__(self, key, value):
        key = self.aliases.get(key, key)
        if key == "name" and "name" in self and value != self["name"]:
            raise ValueError("Rename objects by editing their worksheet declarations.")
        if key == "initial" and value is None:
            raise ValueError("initial must be a finite number.")
        if key == "unit":
            value = "" if value is None else str(value)
        elif key in ("initial", "lower", "upper") and value is not None:
            value = float(value)
            if math.isnan(value) or key == "initial" and not math.isfinite(value):
                raise ValueError(f"{key} must be a finite number.")
            if math.isinf(value):
                if (key == "lower" and value < 0) or (key == "upper" and value > 0):
                    value = None
                else:
                    raise ValueError(f"Invalid infinite {key} bound.")
        super().__setitem__(key, value)

    def update(self, values=(), **kwargs):
        for key, value in dict(values, **kwargs).items():
            self[key] = value

    def setdefault(self, key, default=None):
        if key not in self:
            self[key] = default
        return self[key]

    def __getitem__(self, key):
        return super().__getitem__(self.aliases.get(key, key))


class ParameterObject(MetadataObject):
    def __init__(self, values, owner, parsed):
        super().__init__(values, owner)
        object.__setattr__(self, "_parsed", parsed)

    def __str__(self):
        # Preserve the first port's useful expression-string display.
        return self["expression"]

    @property
    def code(self):
        return self._parsed.right

    @property
    def tree(self):
        return ast.parse(f"{self.name} = ({self.expression}\n)").body[0]

    @property
    def objects(self):
        return set(self._parsed.names) | {self.name}

    @property
    def functions(self):
        return set(self._parsed.calls)

    @property
    def grid(self):
        return self.name in self._owner.grid.variables

    def __setitem__(self, key, value):
        if key == "expression" and "expression" in self:
            self._owner.insert_parameter(self.name, str(value))
            return
        super().__setitem__(key, value)


class EquationObject(dict):
    def __init__(self, values, parsed, owner):
        super().__init__(values)
        self._parsed = parsed
        self._owner = owner

    def __setitem__(self, key, value):
        if key == "text" and "text" in self:
            self._owner._replace_equation(self["text"], str(value))
            return
        super().__setitem__(key, value)

    @property
    def equation(self):
        return self["text"]

    @equation.setter
    def equation(self, value):
        self["text"] = value

    input_form = equation

    @property
    def variables(self):
        return self["variables"]

    @property
    def objects(self):
        return set(self._parsed.names)

    @property
    def functions(self):
        return set(self._parsed.calls)

    @property
    def tree(self):
        left = copy.deepcopy(self._parsed.left_tree.body)
        right = copy.deepcopy(self._parsed.right_tree.body)
        difference = ast.BinOp(left=left, op=ast.Sub(), right=right)
        if self._parsed.operator == ">=":
            difference = ast.UnaryOp(op=ast.USub(), operand=difference)
        if self._parsed.operator in ("<=", ">="):
            difference = ast.Call(func=ast.Name(id="max", ctx=ast.Load()), args=[ast.Constant(0.0), difference], keywords=[])
        return ast.fix_missing_locations(ast.Expression(difference))

    @property
    def residual(self):
        return compile(self.tree, "<PiES script residual>", "eval")

    def __str__(self):
        return self.equation


class StatementMap(MutableMapping):
    """Map writes/deletes are source edits, never silent model-only mutations."""

    def __init__(self, owner, kind):
        self.owner, self.kind = owner, kind
        self._items = OrderedDict()

    def _replace(self, values):
        self._items = OrderedDict(values)

    def __getitem__(self, key):
        return self._items[key]

    def __iter__(self):
        return iter(self._items)

    def __len__(self):
        return len(self._items)

    def __setitem__(self, key, value):
        if self.kind == "parameter":
            expression = value.get("expression") if isinstance(value, dict) else value
            self.owner.insert_parameter(key, expression)
        else:
            text = value.get("text", key) if isinstance(value, dict) else value if isinstance(value, str) else key
            if key in self._items:
                self.owner._replace_equation(key, text)
            else:
                self.owner.insert_equation(text)

    def __delitem__(self, key):
        if self.kind == "parameter":
            self.owner.delete_parameter(key)
        else:
            self.owner.delete_equation(key)

    def __repr__(self):
        return repr(dict(self._items))


class GridFacade:
    def __init__(self, owner):
        self.owner = owner

    def get_grid(self):
        document = self.owner._document
        if document is None:
            return [{}]
        # Explicit script call: evaluation is allowed here, not during parsing.
        return self.owner._runtime._parameter_runs(document, grid_only=True)

    @property
    def variables(self):
        rows = self.get_grid()
        values = OrderedDict()
        for row in rows:
            for name, value in row.items():
                if name not in values:
                    values[name] = []
                if value not in values[name]:
                    values[name].append(value)
        return values

    def assign(self, name, values):
        self.owner.insert_parameter(name, repr(list(values)))

    def clear(self):
        # Keep parameters, converting each sweep to its first value.
        for name, values in list(self.variables.items()):
            if values:
                self.owner.insert_parameter(name, repr(values[0]))


class EquationSystemFacade:
    def __setattr__(self, name, value):
        if name in ("parameters", "equations", "grid", "eq_manager") and name in self.__dict__:
            raise AttributeError(f"EqSys.{name} cannot be replaced; use its insert/delete/update methods.")
        object.__setattr__(self, name, value)

    def __init__(self, runtime):
        self._runtime = runtime
        self._document = None
        self._ureg = None
        self.uri = "untitled:pies"
        self.version = 0
        self.variables = {}
        self.parameters = StatementMap(self, "parameter")
        self.functions = {}
        self.equations = StatementMap(self, "equation")
        self.grid = GridFacade(self)
        self.eq_manager = self  # set_attr compatibility used by old scripts.

    @property
    def ureg(self):
        if self._ureg is None:
            import pint
            self._ureg = pint.UnitRegistry()
        return self._ureg

    @property
    def namespace(self):
        return self._runtime.namespace

    @namespace.setter
    def namespace(self, value):
        if not isinstance(value, dict):
            raise TypeError("EqSys.namespace must be a dictionary.")
        self._runtime.namespace_service.validate(value)
        self._runtime.namespace = value

    @property
    def text(self):
        return self._runtime._current_request.get("text", "")

    @text.setter
    def text(self, value):
        self._runtime._replace_document_text(str(value))

    def _load(self, request, document):
        self._document = document
        analysis = document.analysis
        same_document = self.uri == analysis["uri"]
        old_variables = dict(self.variables) if same_document else {}
        old_parameters = dict(self.parameters) if same_document else {}
        old_functions = dict(self.functions) if same_document else {}
        old_equations = dict(self.equations) if same_document else {}
        new_equation_texts = {item["text"] for item in analysis["equations"]}
        old_equations_by_id = {value.get("id"): value for text, value in old_equations.items() if text not in new_equation_texts}
        self.uri, self.version = analysis["uri"], analysis["version"]

        def reuse(previous, values, construct):
            if isinstance(previous, (MetadataObject, EquationObject)):
                # Retain Python-only extension attributes (including arrays).
                # Only defined wire metadata is exported by the runtime.
                dict.update(previous, values)
                return previous
            return construct()

        variables = {item["name"]: reuse(old_variables.get(item["name"]), item, lambda item=item: MetadataObject(item, self)) for item in analysis["variables"]}
        self.variables.clear()
        self.variables.update(variables)
        parameters = []
        for item in analysis["parameters"]:
            parsed = document.parameters[item["name"]]
            value = reuse(old_parameters.get(item["name"]), item, lambda: ParameterObject(item, self, parsed))
            object.__setattr__(value, "_parsed", parsed)
            parameters.append((item["name"], value))
        self.parameters._replace(parameters)
        functions = {item["name"]: reuse(old_functions.get(item["name"]), item, lambda item=item: MetadataObject(item, self)) for item in analysis.get("functionDetails", [])}
        self.functions.clear()
        self.functions.update(functions)
        equations = []
        for info, (_, parsed) in zip(analysis["equations"], document.equations):
            previous = old_equations.get(info["text"], old_equations_by_id.get(info["id"]))
            value = reuse(previous, info, lambda: EquationObject(info, parsed, self))
            value._parsed = parsed
            equations.append((info["text"], value))
        self.equations._replace(equations)

    def set_attr(self, object_name, object_type, attribute_name, value):
        collection = {"Variables": self.variables, "Parameters": self.parameters, "Functions": self.functions}[object_type]
        setattr(collection[object_name], attribute_name, value)

    def _syntax(self):
        return self._runtime._current_request.get("syntax", "pies")

    @staticmethod
    def _ast_text(value):
        if isinstance(value, ast.Module):
            value = value.body[0]
        if isinstance(value, ast.Assign):
            value = value.value
        return ast.unparse(value) if isinstance(value, ast.AST) else str(value)

    def insert_equation(self, equation, equation_tree=None):
        text = str(equation)
        parsed = parse_statement(text, self._syntax())
        if parsed.kind != "equation" and equation_tree is not None:
            text = self._ast_text(equation_tree)
            parsed = parse_statement(text, self._syntax())
        if parsed.kind != "equation":
            raise ValueError(parsed.error or "Expected an equation statement.")
        existing = next((item for item, other in self._document.equations if other.canonical == parsed.canonical), None) if self._document else None
        if existing:
            self._rewrite([(existing, text)])
        else:
            self.text = self.text.rstrip() + ("\n" if self.text.strip() else "") + text + "\n"

    def _find_equations(self, equation):
        parsed = parse_statement(str(equation), self._syntax())
        result = [(item, other) for item, other in self._document.statements
                  if other.kind == "equation" and (item.text == equation or (parsed.kind == "equation" and parsed.canonical == other.canonical))] if self._document else []
        if not result:
            raise KeyError(f"No equation '{equation}'.")
        return result

    def _replace_equation(self, old, new):
        parsed = parse_statement(str(new), self._syntax())
        if parsed.kind != "equation":
            raise ValueError(parsed.error or "Expected an equation.")
        self._rewrite([(self._find_equations(old)[0][0], str(new))])

    def delete_equation(self, equation):
        self._rewrite([(item, "") for item, _ in self._find_equations(equation)])

    def insert_parameter(self, parameter_name, parameter_tree=None):
        if parameter_tree is None:
            parsed = parse_statement(str(parameter_name), self._syntax())
            if parsed.kind != "parameter":
                raise ValueError("Supply a parameter name and expression, or a complete declaration.")
            name, expression = parsed.name, parsed.expression
        else:
            name, expression = str(parameter_name), self._ast_text(parameter_tree)
        operator = "=" if self._syntax() == "python" else ":="
        text = f"{name} {operator} {expression}"
        parsed = parse_statement(text, self._syntax())
        if parsed.kind != "parameter":
            raise ValueError(parsed.error or "Expected a parameter.")
        matches = [item for item, other in self._document.statements if other.kind == "parameter" and other.name == name] if self._document else []
        if matches:
            self._rewrite([(item, text if i == 0 else "") for i, item in enumerate(matches)])
        else:
            self.text = self.text.rstrip() + ("\n" if self.text.strip() else "") + text + "\n"

    def delete_parameter(self, name):
        matches = [item for item, parsed in self._document.statements if parsed.kind == "parameter" and parsed.name == name] if self._document else []
        if not matches:
            raise KeyError(f"No parameter '{name}'.")
        self._rewrite([(item, "") for item in matches])

    def _rewrite(self, replacements):
        lines = self.text.splitlines(keepends=True)
        offsets, cursor = [], 0
        for line in lines:
            offsets.append(cursor)
            cursor += len(line)
        edits = []
        for statement, replacement in replacements:
            # Parsed statement starts after leading whitespace; count UTF-16
            # code units to convert its editor coordinate back to Python text.
            line = lines[statement.line]
            chars, units = 0, 0
            while chars < len(line) and units < statement.character:
                units += len(line[chars].encode("utf-16-le")) // 2
                chars += 1
            start = offsets[statement.line] + chars
            end = start + len(statement.text)
            if not replacement:
                start = offsets[statement.line]
                if self.text[end:end + 2] == "\r\n":
                    end += 2
                elif self.text[end:end + 1] == "\n":
                    end += 1
            edits.append((start, end, replacement))
        text = self.text
        for start, end, replacement in sorted(edits, reverse=True):
            text = text[:start] + replacement + text[end:]
        self.text = text

    def blocking(self, return_graph=False):
        """Structural matching plus SCCs, ordered by dependency, not proof of rank."""
        import networkx as nx

        equations = list(self.equations.values())
        unknowns = list(self.variables)
        indices = {name: i for i, name in enumerate(unknowns)}
        adjacency = [[indices[name] for name in eq.objects if name in indices] for eq in equations]
        _, matched = maximum_matching(adjacency, len(unknowns))
        owners = {unknowns[v]: i for i, v in enumerate(matched) if v >= 0}
        graph = nx.DiGraph()
        graph.add_nodes_from(eq.equation for eq in equations)
        for i, equation in enumerate(equations):
            for variable in equation.objects:
                owner = owners.get(variable)
                if owner is not None and owner != i:
                    graph.add_edge(equations[owner].equation, equation.equation)
        condensed = nx.condensation(graph)
        blocks = [set(condensed.nodes[node]["members"]) for node in nx.topological_sort(condensed)]
        return (blocks, graph) if return_graph else blocks


def _plain(value):
    """Convert NumPy scalars and missing cells to the frontend's cell schema."""
    import numpy as np

    if isinstance(value, np.generic):
        value = value.item()
    if value is None:
        return ""
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError("Result cells must be finite numbers or strings; non-finite values cannot be exported to the worksheet history.")
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, (str, int, float)):
        return value
    raise ValueError(f"Unsupported result cell type {type(value).__name__}; use finite real numbers or strings.")


class ResultsEntry:
    """Legacy NumPy access is lazy and materializes only this chosen dataset."""

    def __init__(self, envelope, store):
        self._store = store
        self._envelope = copy.deepcopy(envelope)
        self.information = copy.deepcopy(envelope["result"])
        self.variables = list(self.information.get("columns", []))
        _validate_columns(self.variables)
        self._loaded_data = None
        self._temp_results = None

    @property
    def dataset_id(self):
        return self._envelope["id"]

    @property
    def data(self):
        import numpy as np
        if self._loaded_data is None:
            rows = [[row.get(name, "") for name in self.variables]
                    for row in self._store.iter_rows(self.dataset_id)]
            numeric = all(isinstance(value, (int, float)) for row in rows for value in row)
            self._loaded_data = np.asarray(rows, dtype=float if numeric else object).reshape(len(rows), len(self.variables))
        return self._loaded_data

    @data.setter
    def data(self, value):
        self._loaded_data = value

    @property
    def temp_results(self):
        import numpy as np
        if self._temp_results is None:
            self._temp_results = np.full(len(self.variables), np.nan, dtype=object)
        return self._temp_results

    @temp_results.setter
    def temp_results(self, value):
        self._temp_results = value

    def _matrix(self, name):
        import numpy as np
        matrix = np.asarray(self._loaded_data)
        if matrix.ndim != 2 or matrix.shape[1] != len(self.variables):
            raise ValueError(f"Result '{name}' data must be a matrix with one column per variable.")
        return matrix

    def validate(self, name):
        _validate_name(name)
        _validate_columns(self.variables)
        json.dumps(self.information, allow_nan=False)
        if self._loaded_data is not None:
            for row in self._matrix(name):
                for value in row:
                    _plain(value)
        elif self.variables != self._envelope["result"]["columns"]:
            raise ValueError("Load or assign result data before changing its variables.")

    def flush(self, name):
        self.validate(name)
        if self._loaded_data is not None:
            def rows():
                return (dict(zip(self.variables, map(_plain, row))) for row in self._matrix(name))

            changed = self.variables != self._envelope["result"]["columns"]
            if not changed:
                stored = self._store.iter_rows(self.dataset_id)
                try:
                    changed = any(current != previous for current, previous in zip_longest(rows(), stored, fillvalue=object()))
                finally:
                    stored.close()
            # Reading .data alone must preserve solver validity and selection
            # revisions. Compare against bounded repository pages, not another
            # full copy of the materialized matrix.
            if changed:
                self._store.replace_rows(self.dataset_id, self.variables, rows())
        if self.information != self._envelope["result"] or self.variables != self._envelope["result"]["columns"]:
            self._store.finalize(self.dataset_id, {**self.information, "columns": list(self.variables)})
        if name != self._envelope["name"]:
            self._store.rename(self.dataset_id, name)

    def export(self, name, preview_limit=100):
        envelope = self._store.get(self.dataset_id, preview_limit=preview_limit)
        envelope["name"] = name
        return envelope


def _validate_name(name):
    if not isinstance(name, str) or not name.strip():
        raise ValueError("A result entry name must be a nonempty string.")


def _validate_columns(columns):
    if any(not isinstance(name, str) or not name.strip() for name in columns) or len(set(columns)) != len(columns):
        raise ValueError("Result variables must have unique, nonempty string names.")


class ResultsFacade:
    """Stable scripting facade over a project-scoped, disk-backed repository.

    A script receives only dataset handles. Explicit `.data`/`.rows` access can
    load a dataset; merely running a script never copies the result history.
    """

    def __init__(self, runtime, results):
        self._runtime = runtime
        self._results = results
        self.store = results.store
        self.entries = OrderedDict()
        self._reload()

    @property
    def base_name(self):
        return self._results.base_name

    @base_name.setter
    def base_name(self, value):
        self._results.base_name = value

    def _reload(self):
        self.entries = OrderedDict((envelope["name"], ResultsEntry(envelope, self.store)) for envelope in self.store.list())

    def import_history(self, history):
        self.store.import_history(history)
        self._reload()

    def begin_transaction(self):
        self._reload()
        self.store.begin()

    @contextmanager
    def transaction(self):
        """Own result edits across script execution and all state postprocessing."""
        self.begin_transaction()
        with self._complete_transaction():
            yield self

    @contextmanager
    def _complete_transaction(self):
        try:
            yield
            identifiers = [entry.dataset_id for entry in self.entries.values()]
            if len(set(identifiers)) != len(identifiers):
                raise ValueError("Result entries must have unique IDs; use Results.create_entry() to create an independent copy.")
            for name, entry in self.entries.items():
                if not isinstance(entry, ResultsEntry) or entry._store is not self.store:
                    raise ValueError("Use Results.create_entry() to create result entries.")
                entry.validate(name)
            for envelope in self.store.list():
                if envelope["id"] not in identifiers:
                    self.store.delete(envelope["id"])
            # Allow a script to swap names using a temporary name without an
            # intermediate collision when the final mapping is persisted.
            for name, entry in self.entries.items():
                if name != entry._envelope["name"]:
                    self.store.rename(entry.dataset_id, f"__pies_rename_{uuid.uuid4()}")
            for name, entry in self.entries.items():
                entry.flush(name)
            # Prepare fresh handles before committing: response/cache preparation
            # failures must not turn a reported rollback into committed edits.
            self._reload()
            self.store.commit()
        except BaseException:
            self.store.rollback()
            self._reload()
            raise

    def finish_transaction(self):
        # Preserve the original explicit begin/finish adapter for callers.
        with self._complete_transaction():
            pass
        return self.export_history()

    def export_history(self, preview_limit=0):
        return self.store.list(preview_limit=preview_limit)

    @property
    def columns(self):
        return list(next(iter(self.entries.values())).variables) if self.entries else []

    @property
    def rows(self):
        if not self.entries:
            return []
        name, entry = next(iter(self.entries.items()))
        if entry._loaded_data is not None:
            return [dict(zip(entry.variables, map(_plain, row))) for row in entry._matrix(name)]
        return list(self.store.iter_rows(entry.dataset_id))

    def create_entry(self, variables):
        variables = list(variables)
        _validate_columns(variables)
        result = {"uri": self._runtime.eqsys.uri, "version": self._runtime.eqsys.version,
                  "columns": variables, "rows": [], "success": True,
                  "message": "Created by script", "residualNorm": 0.0, "elapsedMs": 0.0}
        metadata = self._results.create(result, reserved_names=self.entries)
        name = metadata["name"]
        self.entries[name] = ResultsEntry(metadata, self.store)
        self.entries.move_to_end(name, last=False)
        return name

    def rename_entry(self, old_name, new_name):
        _validate_name(new_name)
        if old_name not in self.entries:
            raise KeyError(f"No entry named '{old_name}'.")
        if new_name in self.entries and new_name != old_name:
            raise ValueError(f"Entry '{new_name}' already exists.")
        self.entries = OrderedDict((new_name if name == old_name else name, entry) for name, entry in self.entries.items())

    def delete_entry(self, name):
        entry = self.entries.pop(name)
        self.store.delete(entry.dataset_id)

    def add_results(self, name, variables, results):
        variables, results = list(variables), list(results)
        _validate_columns(variables)
        if len(variables) != len(results):
            raise ValueError("Supply one result value per variable.")
        entry = self.entries[name]
        for variable, value in zip(variables, results):
            entry.temp_results[entry.variables.index(variable)] = value

    def commit_results(self, name):
        import numpy as np
        entry = self.entries[name]
        values = list(map(_plain, entry.temp_results))
        if entry._loaded_data is None:
            self.store.append(entry.dataset_id, [dict(zip(entry.variables, values))])
        else:
            entry.data = np.vstack([entry.data, values])
        entry._temp_results = None
