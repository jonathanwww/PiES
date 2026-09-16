"""Pure parsing: cached records never contain mutable document state.

PiES uses ``lhs = rhs`` for equations and ``name := expression`` for parameters.
The explicit Python compatibility dialect uses ``==`` and ``=`` respectively.
"""

from __future__ import annotations

import ast
import io
import re
import tokenize
from dataclasses import dataclass
from functools import lru_cache
from types import CodeType


@dataclass(frozen=True)
class Statement:
    text: str
    line: int
    character: int

    @property
    def range(self) -> dict:
        lines = self.text.splitlines() or [""]
        return {
            "start": {"line": self.line, "character": self.character},
            "end": {
                "line": self.line + len(lines) - 1,
                "character": (self.character if len(lines) == 1 else 0) + utf16_len(lines[-1]),
            },
        }


@dataclass(frozen=True)
class Parsed:
    kind: str
    name: str = ""
    expression: str = ""
    operator: str = ""
    names: tuple[str, ...] = ()
    calls: tuple[str, ...] = ()
    subscripts: tuple[str, ...] = ()
    left: CodeType | None = None
    right: CodeType | None = None
    expression_tree: ast.AST | None = None
    left_tree: ast.AST | None = None
    right_tree: ast.AST | None = None
    canonical: str = ""
    error: str = ""
    error_line: int = 0
    error_character: int = 0


def utf16_len(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


def logical_statements(text: str) -> list[Statement]:
    """Split physical lines while retaining bracketed and quoted expressions.

    An unindented new assignment after an unmatched opening bracket is an error
    recovery boundary. Indent continuation lines to remove that ambiguity.
    """
    result: list[Statement] = []
    buffer: list[str] = []
    start_line = 0
    stack: list[str] = []
    quote = ""
    escaped = False
    continued = False

    def flush() -> None:
        nonlocal buffer
        raw = "".join(buffer).rstrip()
        if raw.strip() and not all(not x.strip() or x.lstrip().startswith("#") for x in raw.splitlines()):
            first = raw.splitlines()[0]
            trim = len(first) - len(first.lstrip())
            result.append(Statement(raw[trim:], start_line, utf16_len(first[:trim])))
        buffer = []

    for number, line in enumerate(text.splitlines(keepends=True)):
        # Recover a following statement after a transient missing close bracket.
        if buffer and stack and not quote and line and not line[0].isspace() and re.search(r"(?<![<>=!:])(?:=|:=)(?!=)", line.split("#", 1)[0]):
            flush()
            stack.clear()
            continued = False
        if not buffer:
            start_line = number
        buffer.append(line)
        i = 0
        while i < len(line):
            char = line[i]
            if quote:
                if escaped:
                    escaped = False
                elif char == "\\":
                    escaped = True
                elif line.startswith(quote, i):
                    i += len(quote) - 1
                    quote = ""
            elif char == "#":
                break
            elif char in "\"'":
                quote = char * 3 if line.startswith(char * 3, i) else char
                i += len(quote) - 1
            elif char in "([{":
                stack.append(char)
            elif char in ")]}":
                if stack:
                    stack.pop()
            i += 1
        continued = line.rstrip().endswith("\\") and not quote
        # A single quoted string cannot cross an unescaped physical newline.
        if len(quote) == 1 and not escaped:
            quote = ""
        escaped = False
        if not stack and not quote and not continued:
            flush()
    flush()
    return result


class _Names(ast.NodeVisitor):
    def __init__(self) -> None:
        self.names: set[str] = set()
        self.calls: set[str] = set()
        self.subscripts: set[str] = set()
        self.bound: list[set[str]] = [set()]

    def visit_Name(self, node: ast.Name) -> None:
        if isinstance(node.ctx, ast.Load) and not any(node.id in scope for scope in self.bound):
            self.names.add(node.id)

    def visit_Call(self, node: ast.Call) -> None:
        if isinstance(node.func, (ast.Name, ast.Attribute)):
            self.calls.add(ast.unparse(node.func))
        self.generic_visit(node)

    def visit_Subscript(self, node: ast.Subscript) -> None:
        if isinstance(node.value, ast.Name):
            self.subscripts.add(node.value.id)
        self.generic_visit(node)

    def visit_ListComp(self, node: ast.ListComp) -> None:
        self.bound.append(set())
        for generator in node.generators:
            self.visit(generator.iter)
            self.bound[-1].update(n.id for n in ast.walk(generator.target) if isinstance(n, ast.Name))
            for condition in generator.ifs:
                self.visit(condition)
        self.visit(node.elt)
        self.bound.pop()

    visit_SetComp = visit_ListComp
    visit_GeneratorExp = visit_ListComp

    def visit_DictComp(self, node: ast.DictComp) -> None:
        self.bound.append(set())
        for generator in node.generators:
            self.visit(generator.iter)
            self.bound[-1].update(n.id for n in ast.walk(generator.target) if isinstance(n, ast.Name))
            for condition in generator.ifs:
                self.visit(condition)
        self.visit(node.key)
        self.visit(node.value)
        self.bound.pop()

    def visit_Lambda(self, node: ast.Lambda) -> None:
        self.bound.append({arg.arg for arg in (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs)})
        self.visit(node.body)
        self.bound.pop()


def _free_names(*trees: ast.AST) -> tuple[tuple[str, ...], tuple[str, ...], tuple[str, ...]]:
    visitor = _Names()
    for tree in trees:
        visitor.visit(tree)
    return tuple(sorted(visitor.names)), tuple(sorted(visitor.calls)), tuple(sorted(visitor.subscripts))


def _position(text: str, row: int, column: int) -> int:
    return sum(len(s) for s in text.splitlines(keepends=True)[:row - 1]) + column


def _expression(text: str) -> ast.Expression:
    # Parentheses permit indented and comment-containing multiline expressions.
    return ast.parse("(" + text + "\n)", mode="eval")


@lru_cache(maxsize=32768)
def parse_statement(text: str, syntax: str = "pies") -> Parsed:
    try:
        separators = []
        depth = 0
        for token in tokenize.generate_tokens(io.StringIO(text).readline):
            if token.type != tokenize.OP:
                continue
            if token.string in "([{":
                depth += 1
            elif token.string in ")]}":
                depth -= 1
            elif depth == 0 and token.string in ("=", ":=", "==", "<=", ">=", "<", ">", "!="):
                separators.append(token)
        if len(separators) != 1:
            raise ValueError("Expected one equation (=) or parameter declaration (:=). Chained comparisons are not supported.")
        separator = separators[0]
        operator = separator.string
        offset = _position(text, *separator.start)
        end = _position(text, *separator.end)
        lhs, rhs = text[:offset].strip(), text[end:].strip()
        if not lhs or not rhs or rhs.startswith("#"):
            raise ValueError("Complete both sides of the statement.")
        is_parameter = operator == ("=" if syntax == "python" else ":=")
        if syntax == "python" and operator == ":=":
            raise ValueError("Python compatibility mode uses = for parameters and == for equations.")
        if operator in ("<", ">", "!="):
            raise ValueError("Strict inequalities and != are not supported; use <= or >= constraints.")
        if is_parameter:
            if not lhs.isidentifier():
                raise ValueError("A parameter must have one simple name on the left.")
            right = _expression(rhs)
            names, calls, subscripts = _free_names(right)
            return Parsed("parameter", name=lhs, expression=rhs, names=names, calls=calls,
                          subscripts=subscripts, right=compile(right, "<PiES parameter>", "eval"),
                          expression_tree=right, canonical=lhs + ":=" + ast.dump(right, include_attributes=False))
        left, right = _expression(lhs), _expression(rhs)
        names, calls, subscripts = _free_names(left, right)
        op = "==" if operator == "=" else operator
        return Parsed("equation", operator=op, names=names, calls=calls, subscripts=subscripts,
                      left=compile(left, "<PiES left>", "eval"), right=compile(right, "<PiES right>", "eval"),
                      left_tree=left, right_tree=right,
                      canonical=ast.dump(left, include_attributes=False) + op + ast.dump(right, include_attributes=False))
    except (SyntaxError, ValueError, tokenize.TokenError, IndentationError) as error:
        line = max(0, (getattr(error, "lineno", None) or 1) - 1)
        character = max(0, (getattr(error, "offset", None) or 1) - 2)
        return Parsed("invalid", error=str(error).split(" (<unknown>")[0],
                      error_line=line, error_character=character)
