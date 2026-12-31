"""Safe declarative expression evaluator for derived anatomical metrics.

Never uses eval() or exec(). Parses expressions with Python's `ast` module and
permits ONLY numeric constants, variable names, basic arithmetic, and a small
allow-listed vocabulary of pure math functions:
    lerp, clamp, smoothstep, gauss, gauss2, min, max, abs, sin, cos, sqrt

Uses strictly iterative, bounded traversals (no unguarded recursion) and
explicitly rejects:
- circular dependencies (direct and transitive cycles)
- excessive expression length, AST node count, AST nesting depth, and dependency depth
- missing variable references and symbol collisions
- unsupported operators, attribute access, indexing, lambdas, or function calls
- division by zero, excessive exponentiation, overflow, invalid mathematical domains,
  and non-finite intermediate or output values (NaN / Inf)
"""

from __future__ import annotations

import ast
import math
from typing import Any, Callable, Dict, FrozenSet, List, Optional, Set, Tuple

from .math_utils import clamp, gauss, gauss2, lerp, smoothstep

MAX_EXPRESSION_LENGTH = 2048
MAX_AST_NODES = 256
MAX_AST_DEPTH = 32
MAX_DEPENDENCY_DEPTH = 32
MAX_EXPONENT_ABS = 32.0
_MAX_POW_LOG10_MAGNITUDE = 300.0


class ExpressionError(ValueError):
    """Raised when a declarative derived-metric expression is invalid or unsafe."""

    def __init__(
        self,
        message: str,
        *,
        section: Optional[str] = None,
        metric: Optional[str] = None,
        referenced_parameters: Optional[Tuple[str, ...]] = None,
        config_label: Optional[str] = None,
        reason: Optional[str] = None,
    ) -> None:
        super().__init__(message)
        self.section = section
        self.metric = metric
        self.referenced_parameters = tuple(referenced_parameters or ())
        self.config_label = config_label
        self.reason = reason or message


_SAFE_FUNCS: Dict[str, Tuple[Callable[..., float], int]] = {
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


def _safe_pow(left: float, right: float, metric_name: str) -> float:
    if abs(right) > MAX_EXPONENT_ABS:
        raise ExpressionError(
            f"Metric '{metric_name}': excessive exponentiation ({right}); "
            f"exponent magnitude must not exceed {MAX_EXPONENT_ABS:g}.",
            metric=metric_name,
            reason="excessive exponentiation",
        )
    if left == 0.0 and right < 0.0:
        raise ExpressionError(
            f"Metric '{metric_name}': division by zero in exponentiation (0 ** {right}).",
            metric=metric_name,
            reason="division by zero",
        )
    if left < 0.0 and not float(right).is_integer():
        raise ExpressionError(
            f"Metric '{metric_name}': invalid mathematical domain (negative base {left} raised to non-integer exponent {right}).",
            metric=metric_name,
            reason="invalid mathematical domain",
        )
    abs_left = abs(left)
    if abs_left > 1.0 and right > 0.0:
        if right * math.log10(abs_left) > _MAX_POW_LOG10_MAGNITUDE:
            raise ExpressionError(
                f"Metric '{metric_name}': arithmetic overflow in exponentiation ({left} ** {right}).",
                metric=metric_name,
                reason="arithmetic overflow",
            )
    elif 0.0 < abs_left < 1.0 and right < 0.0:
        if abs(right) * abs(math.log10(abs_left)) > _MAX_POW_LOG10_MAGNITUDE:
            raise ExpressionError(
                f"Metric '{metric_name}': arithmetic overflow in exponentiation ({left} ** {right}).",
                metric=metric_name,
                reason="arithmetic overflow",
            )
    try:
        raw = left ** right
    except ZeroDivisionError as exc:
        raise ExpressionError(
            f"Metric '{metric_name}': division by zero.",
            metric=metric_name,
            reason="division by zero",
        ) from exc
    except OverflowError as exc:
        raise ExpressionError(
            f"Metric '{metric_name}': arithmetic overflow.",
            metric=metric_name,
            reason="arithmetic overflow",
        ) from exc
    except ValueError as exc:
        raise ExpressionError(
            f"Metric '{metric_name}': invalid mathematical domain: {exc}.",
            metric=metric_name,
            reason="invalid mathematical domain",
        ) from exc
    if isinstance(raw, complex):
        raise ExpressionError(
            f"Metric '{metric_name}': invalid mathematical domain (complex result).",
            metric=metric_name,
            reason="invalid mathematical domain",
        )
    val = float(raw)
    if not math.isfinite(val):
        raise ExpressionError(
            f"Metric '{metric_name}': non-finite exponentiation result.",
            metric=metric_name,
            reason="non-finite intermediate value",
        )
    return val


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


def _collect_and_validate(
    root: ast.AST,
    refs: Set[str],
    metric_name: str,
    *,
    max_nodes: int = MAX_AST_NODES,
    max_depth: int = MAX_AST_DEPTH,
) -> Tuple[int, int]:
    """Iteratively validate an AST against the safe allow-list and bounded complexity limits."""
    stack: List[Tuple[ast.AST, int]] = [(root, 0)]
    node_count = 0
    observed_depth = 0

    while stack:
        node, depth = stack.pop()
        node_count += 1
        if node_count > max_nodes:
            raise ExpressionError(
                f"Metric '{metric_name}': expression exceeds maximum AST complexity ({max_nodes} nodes).",
                metric=metric_name,
                reason="excessive expression complexity",
            )
        if depth > max_depth:
            raise ExpressionError(
                f"Metric '{metric_name}': expression exceeds maximum nesting depth ({max_depth}).",
                metric=metric_name,
                reason="excessive expression nesting depth",
            )
        if depth > observed_depth:
            observed_depth = depth

        if isinstance(node, ast.Expression):
            stack.append((node.body, depth))
        elif isinstance(node, ast.Constant):
            if not isinstance(node.value, (int, float)) or isinstance(node.value, bool):
                raise ExpressionError(
                    f"Metric '{metric_name}': only numeric constants are allowed, got {node.value!r}.",
                    metric=metric_name,
                    reason="invalid constant type",
                )
            if not math.isfinite(float(node.value)):
                raise ExpressionError(
                    f"Metric '{metric_name}': non-finite constant {node.value!r}.",
                    metric=metric_name,
                    reason="non-finite constant",
                )
        elif isinstance(node, ast.Name):
            if not isinstance(node.ctx, ast.Load):
                raise ExpressionError(
                    f"Metric '{metric_name}': invalid variable context for '{node.id}'.",
                    metric=metric_name,
                    reason="invalid variable context",
                )
            refs.add(node.id)
        elif isinstance(node, ast.BinOp):
            if type(node.op) not in _BIN_OPS:
                raise ExpressionError(
                    f"Metric '{metric_name}': unsupported binary operator '{type(node.op).__name__}'.",
                    metric=metric_name,
                    reason="unsupported operator",
                )
            stack.append((node.right, depth + 1))
            stack.append((node.left, depth + 1))
        elif isinstance(node, ast.UnaryOp):
            if type(node.op) not in _UNARY_OPS:
                raise ExpressionError(
                    f"Metric '{metric_name}': unsupported unary operator '{type(node.op).__name__}'.",
                    metric=metric_name,
                    reason="unsupported operator",
                )
            stack.append((node.operand, depth + 1))
        elif isinstance(node, ast.Call):
            if not isinstance(node.func, ast.Name):
                raise ExpressionError(
                    f"Metric '{metric_name}': only direct allow-listed function calls are permitted.",
                    metric=metric_name,
                    reason="disallowed function call",
                )
            if node.keywords:
                raise ExpressionError(
                    f"Metric '{metric_name}': keyword arguments are not supported in expressions.",
                    metric=metric_name,
                    reason="keyword arguments not supported",
                )
            fn_name = node.func.id
            if fn_name not in _SAFE_FUNCS:
                raise ExpressionError(
                    f"Metric '{metric_name}': unsupported or unsafe function '{fn_name}'.",
                    metric=metric_name,
                    reason="unsupported function",
                )
            _, arity = _SAFE_FUNCS[fn_name]
            if arity >= 0 and len(node.args) != arity:
                raise ExpressionError(
                    f"Metric '{metric_name}': function '{fn_name}' expects {arity} args, got {len(node.args)}.",
                    metric=metric_name,
                    reason="invalid function arity",
                )
            if arity == -1 and len(node.args) < 2:
                raise ExpressionError(
                    f"Metric '{metric_name}': function '{fn_name}' expects at least 2 args.",
                    metric=metric_name,
                    reason="invalid function arity",
                )
            for arg in reversed(node.args):
                stack.append((arg, depth + 1))
        else:
            raise ExpressionError(
                f"Metric '{metric_name}': disallowed expression syntax '{type(node).__name__}'.",
                metric=metric_name,
                reason="disallowed expression syntax",
            )

    return node_count, observed_depth


def parse_and_validate_expression(
    expr_str: str,
    metric_name: str = "<expression>",
    *,
    max_length: int = MAX_EXPRESSION_LENGTH,
    max_nodes: int = MAX_AST_NODES,
    max_depth: int = MAX_AST_DEPTH,
) -> Tuple[ast.Expression, Set[str]]:
    """Parse a single expression string via AST allow-list and return `(tree, referenced_symbols)`."""
    if not isinstance(expr_str, str):
        raise ExpressionError(
            f"Metric '{metric_name}': expression must be a string.",
            metric=metric_name,
            reason="invalid expression type",
        )
    cleaned = expr_str.strip()
    if not cleaned:
        raise ExpressionError(
            f"Metric '{metric_name}': expression cannot be empty.",
            metric=metric_name,
            reason="empty expression",
        )
    if len(cleaned) > max_length:
        raise ExpressionError(
            f"Metric '{metric_name}': expression exceeds maximum length ({max_length} characters).",
            metric=metric_name,
            reason="excessive expression complexity",
        )
    try:
        tree = ast.parse(cleaned, mode="eval")
    except (SyntaxError, RecursionError, ValueError) as exc:
        msg = exc.msg if isinstance(exc, SyntaxError) and exc.msg else str(exc)
        raise ExpressionError(
            f"Metric '{metric_name}': syntax error: {msg}.",
            metric=metric_name,
            reason=f"syntax error: {msg}",
        ) from exc

    refs: Set[str] = set()
    _collect_and_validate(tree, refs, metric_name, max_nodes=max_nodes, max_depth=max_depth)
    return tree, refs


def extract_expression_references(
    expr_str: str,
    metric_name: str = "<expression>",
) -> Set[str]:
    """Return identifier names referenced by a valid safe expression (raises ExpressionError if invalid)."""
    _, refs = parse_and_validate_expression(expr_str, metric_name)
    return refs


def _eval_node(root: ast.AST, env: Dict[str, float], metric_name: str) -> float:
    """Iteratively evaluate a validated AST expression without Python call-stack recursion."""
    # Post-order traversal: (node, children_evaluated)
    stack: List[Tuple[ast.AST, bool]] = [(root, False)]
    values: List[float] = []

    while stack:
        node, visited = stack.pop()
        if isinstance(node, ast.Expression):
            stack.append((node.body, False))
        elif isinstance(node, ast.Constant):
            fval = float(node.value)  # type: ignore[arg-type]
            if not math.isfinite(fval):
                raise ExpressionError(
                    f"Metric '{metric_name}': non-finite constant.",
                    metric=metric_name,
                    reason="non-finite constant",
                )
            values.append(fval)
        elif isinstance(node, ast.Name):
            if node.id not in env:
                raise ExpressionError(
                    f"Metric '{metric_name}': missing reference '{node.id}'.",
                    metric=metric_name,
                    reason=f"missing reference '{node.id}'",
                )
            values.append(env[node.id])
        elif isinstance(node, ast.UnaryOp):
            if not visited:
                stack.append((node, True))
                stack.append((node.operand, False))
            else:
                operand = values.pop()
                val = float(_UNARY_OPS[type(node.op)](operand))
                if not math.isfinite(val):
                    raise ExpressionError(
                        f"Metric '{metric_name}': non-finite unary result.",
                        metric=metric_name,
                        reason="non-finite intermediate value",
                    )
                values.append(val)
        elif isinstance(node, ast.BinOp):
            if not visited:
                stack.append((node, True))
                stack.append((node.right, False))
                stack.append((node.left, False))
            else:
                right = values.pop()
                left = values.pop()
                if isinstance(node.op, ast.Pow):
                    val = _safe_pow(left, right, metric_name)
                elif isinstance(node.op, ast.Div):
                    if right == 0.0:
                        raise ExpressionError(
                            f"Metric '{metric_name}': division by zero.",
                            metric=metric_name,
                            reason="division by zero",
                        )
                    try:
                        val = float(left / right)
                    except ZeroDivisionError as exc:
                        raise ExpressionError(
                            f"Metric '{metric_name}': division by zero.",
                            metric=metric_name,
                            reason="division by zero",
                        ) from exc
                    except OverflowError as exc:
                        raise ExpressionError(
                            f"Metric '{metric_name}': arithmetic overflow.",
                            metric=metric_name,
                            reason="arithmetic overflow",
                        ) from exc
                else:
                    try:
                        val = float(_BIN_OPS[type(node.op)](left, right))
                    except OverflowError as exc:
                        raise ExpressionError(
                            f"Metric '{metric_name}': arithmetic overflow.",
                            metric=metric_name,
                            reason="arithmetic overflow",
                        ) from exc
                    except ValueError as exc:
                        raise ExpressionError(
                            f"Metric '{metric_name}': invalid arithmetic domain: {exc}.",
                            metric=metric_name,
                            reason="invalid mathematical domain",
                        ) from exc
                if not math.isfinite(val):
                    raise ExpressionError(
                        f"Metric '{metric_name}': non-finite arithmetic result.",
                        metric=metric_name,
                        reason="non-finite intermediate value",
                    )
                values.append(val)
        elif isinstance(node, ast.Call):
            if not visited:
                stack.append((node, True))
                for arg in reversed(node.args):
                    stack.append((arg, False))
            else:
                assert isinstance(node.func, ast.Name)
                fn_name = node.func.id
                fn, _ = _SAFE_FUNCS[fn_name]
                arg_count = len(node.args)
                args = values[len(values) - arg_count :]
                del values[len(values) - arg_count :]
                if fn_name == "sqrt" and args[0] < 0.0:
                    raise ExpressionError(
                        f"Metric '{metric_name}': invalid square root domain (sqrt({args[0]})).",
                        metric=metric_name,
                        reason="invalid square root domain",
                    )
                try:
                    val = float(fn(*args))
                except ZeroDivisionError as exc:
                    raise ExpressionError(
                        f"Metric '{metric_name}': division by zero in '{fn_name}'.",
                        metric=metric_name,
                        reason=f"division by zero in '{fn_name}'",
                    ) from exc
                except OverflowError as exc:
                    raise ExpressionError(
                        f"Metric '{metric_name}': arithmetic overflow in '{fn_name}'.",
                        metric=metric_name,
                        reason=f"arithmetic overflow in '{fn_name}'",
                    ) from exc
                except ValueError as exc:
                    raise ExpressionError(
                        f"Metric '{metric_name}': invalid domain for '{fn_name}': {exc}.",
                        metric=metric_name,
                        reason=f"invalid domain for '{fn_name}'",
                    ) from exc
                if not math.isfinite(val):
                    raise ExpressionError(
                        f"Metric '{metric_name}': function '{fn_name}' produced non-finite value.",
                        metric=metric_name,
                        reason=f"non-finite output from '{fn_name}'",
                    )
                values.append(val)
        else:
            raise ExpressionError(
                f"Metric '{metric_name}': unsupported AST node '{type(node).__name__}'.",
                metric=metric_name,
                reason="unsupported AST node",
            )

    if len(values) != 1:
        raise ExpressionError(
            f"Metric '{metric_name}': invalid expression evaluation state.",
            metric=metric_name,
            reason="invalid evaluation state",
        )
    return values[0]


class CompiledMetricGraph:
    """Validated, topologically sorted DAG of safe declarative metric expressions."""

    def __init__(
        self,
        expressions: Dict[str, Any],
        allowed_inputs: Set[str],
        *,
        section: Optional[str] = None,
        max_dependency_depth: int = MAX_DEPENDENCY_DEPTH,
        missing_symbol_explainer: Optional[Callable[[str], str]] = None,
    ) -> None:
        if not isinstance(expressions, dict):
            raise ExpressionError(
                "Derived metric expressions must be a mapping.",
                section=section,
                reason="invalid expression section type",
            )

        self._section = section
        self._nodes: Dict[str, ast.Expression] = {}
        self._deps: Dict[str, Set[str]] = {}
        self._allowed_inputs = set(allowed_inputs)

        for name, raw in expressions.items():
            if not isinstance(name, str) or not name.isidentifier():
                raise ExpressionError(
                    f"Invalid derived metric name: {name!r}.",
                    section=section,
                    reason="invalid metric identifier",
                )
            if name in self._allowed_inputs:
                raise ExpressionError(
                    f"Derived metric '{name}' conflicts with an input symbol.",
                    section=section,
                    metric=name,
                    reason="symbol collision with input parameter",
                )
            if name in _SAFE_FUNCS:
                raise ExpressionError(
                    f"Derived metric '{name}' conflicts with built-in function '{name}'.",
                    section=section,
                    metric=name,
                    reason="symbol collision with built-in function",
                )
            if isinstance(raw, (int, float)) and not isinstance(raw, bool):
                fval = float(raw)
                if not math.isfinite(fval):
                    raise ExpressionError(
                        f"Metric '{name}': non-finite numeric literal {raw!r}.",
                        section=section,
                        metric=name,
                        reason="non-finite numeric literal",
                    )
                expr_str = repr(fval)
            elif isinstance(raw, str):
                expr_str = raw.strip()
            else:
                raise ExpressionError(
                    f"Metric '{name}': expression must be a string or finite number.",
                    section=section,
                    metric=name,
                    reason="invalid expression type",
                )

            tree, refs = parse_and_validate_expression(expr_str, name)
            self._nodes[name] = tree
            self._deps[name] = refs

        # Validate references exist either in allowed inputs or in this metric graph
        known = self._allowed_inputs | set(self._nodes.keys())
        for name in sorted(self._deps.keys()):
            refs = self._deps[name]
            missing = sorted(refs - known)
            if missing:
                if missing_symbol_explainer is not None:
                    details = "; ".join(missing_symbol_explainer(sym) for sym in missing)
                    msg = f"Metric '{name}': references disallowed or undefined symbol(s): {details}."
                else:
                    msg = f"Metric '{name}': references undefined symbol(s): {', '.join(missing)}."
                raise ExpressionError(
                    msg,
                    section=section,
                    metric=name,
                    referenced_parameters=tuple(missing),
                    reason="disallowed or undefined symbol reference",
                )

        # Iterative 3-color DFS for topological ordering and direct/transitive cycle detection
        order: List[str] = []
        state: Dict[str, int] = {}  # 0=unvisited, 1=visiting, 2=done

        for start_name in sorted(self._nodes.keys()):
            if state.get(start_name, 0) != 0:
                continue
            dfs_stack: List[Tuple[str, List[str], int]] = [
                (
                    start_name,
                    sorted(d for d in self._deps[start_name] if d in self._nodes),
                    0,
                )
            ]
            state[start_name] = 1
            path_stack: List[str] = [start_name]

            while dfs_stack:
                node_name, metric_deps, idx = dfs_stack[-1]
                if idx < len(metric_deps):
                    dep = metric_deps[idx]
                    dfs_stack[-1] = (node_name, metric_deps, idx + 1)
                    dep_state = state.get(dep, 0)
                    if dep_state == 1:
                        cycle_start = path_stack.index(dep)
                        cycle = " -> ".join(path_stack[cycle_start:] + [dep])
                        raise ExpressionError(
                            f"Circular dependency detected in derived metrics: {cycle}",
                            section=section,
                            metric=dep,
                            reason="circular dependency",
                        )
                    if dep_state == 0:
                        state[dep] = 1
                        path_stack.append(dep)
                        dfs_stack.append(
                            (
                                dep,
                                sorted(d for d in self._deps[dep] if d in self._nodes),
                                0,
                            )
                        )
                else:
                    dfs_stack.pop()
                    path_stack.pop()
                    state[node_name] = 2
                    order.append(node_name)

        self.order: List[str] = order

        # Compute exact dependency depth and transitive input-parameter dependencies
        depths: Dict[str, int] = {}
        metric_input_deps: Dict[str, FrozenSet[str]] = {}
        max_seen_depth = 0

        for name in self.order:
            refs = self._deps[name]
            direct_inputs = refs & self._allowed_inputs
            metric_deps = [d for d in refs if d in self._nodes]
            if not metric_deps:
                depth = 0
                all_inputs = set(direct_inputs)
            else:
                depth = 1 + max(depths[d] for d in metric_deps)
                all_inputs = set(direct_inputs)
                for d in metric_deps:
                    all_inputs.update(metric_input_deps[d])
            if depth > max_dependency_depth:
                raise ExpressionError(
                    f"Metric '{name}': dependency chain depth ({depth}) exceeds maximum allowed ({max_dependency_depth}).",
                    section=section,
                    metric=name,
                    referenced_parameters=tuple(sorted(all_inputs)),
                    reason="excessive dependency depth",
                )
            depths[name] = depth
            metric_input_deps[name] = frozenset(all_inputs)
            if depth > max_seen_depth:
                max_seen_depth = depth

        self.max_dependency_depth: int = max_seen_depth
        self.dependencies: Dict[str, FrozenSet[str]] = {
            k: frozenset(v) for k, v in self._deps.items()
        }
        self.metric_input_dependencies: Dict[str, FrozenSet[str]] = metric_input_deps
        all_ref_inputs: Set[str] = set()
        for inp_set in metric_input_deps.values():
            all_ref_inputs.update(inp_set)
        self.referenced_inputs: FrozenSet[str] = frozenset(all_ref_inputs)

    def evaluate(self, inputs: Dict[str, float]) -> Dict[str, float]:
        return self.evaluate_with_context(inputs)

    def evaluate_with_context(
        self,
        inputs: Dict[str, float],
        *,
        section: Optional[str] = None,
        config_label: Optional[str] = None,
    ) -> Dict[str, float]:
        eff_section = section or self._section
        env: Dict[str, float] = {}
        for k, v in inputs.items():
            fval = float(v)
            if not math.isfinite(fval):
                raise ExpressionError(
                    f"Input '{k}' must be finite, got {v!r}.",
                    section=eff_section,
                    referenced_parameters=(k,),
                    config_label=config_label,
                    reason="non-finite input",
                )
            env[k] = fval

        out: Dict[str, float] = {}
        for name in self.order:
            try:
                val = _eval_node(self._nodes[name], env, name)
            except ExpressionError as exc:
                ref_params = tuple(sorted(self.metric_input_dependencies.get(name, frozenset())))
                parts: List[str] = []
                if eff_section:
                    parts.append(f"section '{eff_section}'")
                parts.append(f"metric '{name}'")
                if config_label:
                    parts.append(f"input '{config_label}'")
                if ref_params:
                    parts.append(f"params [{', '.join(ref_params)}]")
                prefix = ", ".join(parts)
                raise ExpressionError(
                    f"Expression evaluation failed ({prefix}): {exc.reason}",
                    section=eff_section,
                    metric=name,
                    referenced_parameters=ref_params,
                    config_label=config_label,
                    reason=exc.reason,
                ) from exc
            env[name] = val
            out[name] = val
        return out
