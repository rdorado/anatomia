"""Safe declarative expression evaluator for derived anatomical metrics.

Never uses eval() or exec(). Parses expressions with Python's `ast` module and
permits ONLY numeric constants, variable names, basic arithmetic, and a small
allow-listed vocabulary of pure math functions:
    lerp, clamp, smoothstep, gauss, gauss2, min, max, abs, pow, sin, cos, sqrt

Resolves metric graphs in topological order and explicitly rejects:
- circular dependencies (cycles)
- missing variable references
- unsupported operators, attribute access, indexing, lambdas, or function calls
- non-finite outputs (NaN / Inf)
"""

from __future__ import annotations

import ast
import math
from typing import Any, Callable, Dict, List, Set

from .math_utils import clamp, gauss, gauss2, lerp, smoothstep


class ExpressionError(ValueError):
    """Raised when a declarative derived-metric expression is invalid or unsafe."""


_SAFE_FUNCS: Dict[str, tuple[Callable[..., float], int]] = {
    "lerp": (lerp, 3),
    "clamp": (clamp, 3),
    "smoothstep": (smoothstep, 3),
    "gauss": (gauss, 2),
    "gauss2": (gauss2, 4),
    "min": (min, -1),
    "max": (max, -1),
    "abs": (abs, 1),
    "sin": (math.sin, 1),
    "cos": (math.cos, 1),
    "sqrt": (math.sqrt, 1),
}

_BIN_OPS: Dict[type[ast.operator], Callable[[float, float], float]] = {
    ast.Add: lambda a, b: a + b,
    ast.Sub: lambda a, b: a - b,
    ast.Mult: lambda a, b: a * b,
    ast.Div: lambda a, b: a / b,
    ast.Pow: lambda a, b: a ** b,
}

_UNARY_OPS: Dict[type[ast.unaryop], Callable[[float], float]] = {
    ast.UAdd: lambda a: +a,
    ast.USub: lambda a: -a,
}


def _collect_and_validate(node: ast.AST, refs: Set[str], metric_name: str) -> None:
    if isinstance(node, ast.Expression):
        _collect_and_validate(node.body, refs, metric_name)
    elif isinstance(node, ast.Constant):
        if not isinstance(node.value, (int, float)) or isinstance(node.value, bool):
            raise ExpressionError(
                f"Metric '{metric_name}': only numeric constants are allowed, got {node.value!r}."
            )
        if not math.isfinite(float(node.value)):
            raise ExpressionError(f"Metric '{metric_name}': non-finite constant {node.value!r}.")
    elif isinstance(node, ast.Name):
        if not isinstance(node.ctx, ast.Load):
            raise ExpressionError(f"Metric '{metric_name}': invalid variable context for '{node.id}'.")
        refs.add(node.id)
    elif isinstance(node, ast.BinOp):
        if type(node.op) not in _BIN_OPS:
            raise ExpressionError(
                f"Metric '{metric_name}': unsupported binary operator '{type(node.op).__name__}'."
            )
        _collect_and_validate(node.left, refs, metric_name)
        _collect_and_validate(node.right, refs, metric_name)
    elif isinstance(node, ast.UnaryOp):
        if type(node.op) not in _UNARY_OPS:
            raise ExpressionError(
                f"Metric '{metric_name}': unsupported unary operator '{type(node.op).__name__}'."
            )
        _collect_and_validate(node.operand, refs, metric_name)
    elif isinstance(node, ast.Call):
        if not isinstance(node.func, ast.Name):
            raise ExpressionError(
                f"Metric '{metric_name}': only direct allow-listed function calls are permitted."
            )
        if node.keywords:
            raise ExpressionError(
                f"Metric '{metric_name}': keyword arguments are not supported in expressions."
            )
        fn_name = node.func.id
        if fn_name not in _SAFE_FUNCS:
            raise ExpressionError(
                f"Metric '{metric_name}': unsupported or unsafe function '{fn_name}'."
            )
        _, arity = _SAFE_FUNCS[fn_name]
        if arity >= 0 and len(node.args) != arity:
            raise ExpressionError(
                f"Metric '{metric_name}': function '{fn_name}' expects {arity} args, got {len(node.args)}."
            )
        if arity == -1 and len(node.args) < 2:
            raise ExpressionError(
                f"Metric '{metric_name}': function '{fn_name}' expects at least 2 args."
            )
        for arg in node.args:
            _collect_and_validate(arg, refs, metric_name)
    else:
        raise ExpressionError(
            f"Metric '{metric_name}': disallowed expression syntax '{type(node).__name__}'."
        )


def _eval_node(node: ast.AST, env: Dict[str, float], metric_name: str) -> float:
    if isinstance(node, ast.Expression):
        return _eval_node(node.body, env, metric_name)
    if isinstance(node, ast.Constant):
        return float(node.value)  # type: ignore[arg-type]
    if isinstance(node, ast.Name):
        if node.id not in env:
            raise ExpressionError(f"Metric '{metric_name}': missing reference '{node.id}'.")
        return env[node.id]
    if isinstance(node, ast.BinOp):
        left = _eval_node(node.left, env, metric_name)
        right = _eval_node(node.right, env, metric_name)
        if isinstance(node.op, ast.Div) and right == 0.0:
            raise ExpressionError(f"Metric '{metric_name}': division by zero.")
        try:
            val = float(_BIN_OPS[type(node.op)](left, right))
        except ZeroDivisionError as exc:
            raise ExpressionError(f"Metric '{metric_name}': division by zero.") from exc
        except OverflowError as exc:
            raise ExpressionError(f"Metric '{metric_name}': arithmetic overflow.") from exc
        except ValueError as exc:
            raise ExpressionError(f"Metric '{metric_name}': invalid arithmetic domain: {exc}.") from exc
        if not math.isfinite(val):
            raise ExpressionError(f"Metric '{metric_name}': non-finite arithmetic result.")
        return val
    if isinstance(node, ast.UnaryOp):
        val = float(_UNARY_OPS[type(node.op)](_eval_node(node.operand, env, metric_name)))
        if not math.isfinite(val):
            raise ExpressionError(f"Metric '{metric_name}': non-finite unary result.")
        return val
    if isinstance(node, ast.Call):
        assert isinstance(node.func, ast.Name)
        fn, _ = _SAFE_FUNCS[node.func.id]
        args = [_eval_node(a, env, metric_name) for a in node.args]
        try:
            val = float(fn(*args))
        except ZeroDivisionError as exc:
            raise ExpressionError(f"Metric '{metric_name}': division by zero in '{node.func.id}'.") from exc
        except OverflowError as exc:
            raise ExpressionError(f"Metric '{metric_name}': arithmetic overflow in '{node.func.id}'.") from exc
        except ValueError as exc:
            raise ExpressionError(f"Metric '{metric_name}': invalid domain for '{node.func.id}': {exc}.") from exc
        if not math.isfinite(val):
            raise ExpressionError(f"Metric '{metric_name}': function '{node.func.id}' produced non-finite value.")
        return val
    raise ExpressionError(f"Metric '{metric_name}': unsupported AST node '{type(node).__name__}'.")


class CompiledMetricGraph:
    """Validated, topologically sorted DAG of safe declarative metric expressions."""

    def __init__(self, expressions: Dict[str, Any], allowed_inputs: Set[str]) -> None:
        self._nodes: Dict[str, ast.Expression] = {}
        self._deps: Dict[str, Set[str]] = {}
        self._allowed_inputs = set(allowed_inputs)

        for name, raw in expressions.items():
            if not isinstance(name, str) or not name.isidentifier():
                raise ExpressionError(f"Invalid derived metric name: {name!r}.")
            if name in self._allowed_inputs:
                raise ExpressionError(f"Derived metric '{name}' conflicts with an input symbol.")
            if isinstance(raw, (int, float)) and not isinstance(raw, bool):
                expr_str = repr(float(raw))
            elif isinstance(raw, str):
                expr_str = raw.strip()
            else:
                raise ExpressionError(f"Metric '{name}': expression must be a string or number.")

            if not expr_str:
                raise ExpressionError(f"Metric '{name}': expression cannot be empty.")
            try:
                tree = ast.parse(expr_str, mode="eval")
            except SyntaxError as exc:
                raise ExpressionError(f"Metric '{name}': syntax error: {exc.msg}.") from exc

            refs: Set[str] = set()
            _collect_and_validate(tree, refs, name)
            self._nodes[name] = tree
            self._deps[name] = refs

        # Validate references exist either in allowed inputs or in this metric graph
        known = self._allowed_inputs | set(self._nodes.keys())
        for name, refs in self._deps.items():
            missing = sorted(refs - known)
            if missing:
                raise ExpressionError(
                    f"Metric '{name}': references undefined symbol(s): {', '.join(missing)}."
                )

        # Topological sort with explicit cycle detection
        order: List[str] = []
        state: Dict[str, int] = {}  # 0=unvisited, 1=visiting, 2=done

        def visit(node_name: str, trail: List[str]) -> None:
            st = state.get(node_name, 0)
            if st == 2:
                return
            if st == 1:
                cycle = " -> ".join(trail[trail.index(node_name) :] + [node_name])
                raise ExpressionError(f"Circular dependency detected in derived metrics: {cycle}")
            state[node_name] = 1
            for dep in sorted(self._deps[node_name]):
                if dep in self._nodes:
                    visit(dep, trail + [node_name])
            state[node_name] = 2
            order.append(node_name)

        for name in sorted(self._nodes.keys()):
            if state.get(name, 0) == 0:
                visit(name, [])

        self.order: List[str] = order

    def evaluate(self, inputs: Dict[str, float]) -> Dict[str, float]:
        env: Dict[str, float] = {}
        for k, v in inputs.items():
            fval = float(v)
            if not math.isfinite(fval):
                raise ExpressionError(f"Input '{k}' must be finite, got {v!r}.")
            env[k] = fval
        out: Dict[str, float] = {}
        for name in self.order:
            val = _eval_node(self._nodes[name], env, name)
            env[name] = val
            out[name] = val
        return out
