"""Assertion engine for HTTP API responses."""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

import jsonschema
from jsonschema.exceptions import SchemaError

from ..models import AssertionResult, AssertionSpec
from .jsonpath_lite import resolve_path

SUPPORTED_ASSERTION_TYPES = frozenset(
    {
        "status_in",
        "status_class",
        "response_time_under",
        "json_path_equals",
        "json_path_contains",
        "json_path_exists",
        "json_path_not_exists",
        "body_contains",
        "header_exists",
        "header_equals",
        "json_schema",
        "content_type",
    }
)

_JSON_MISSING = object()


@dataclass
class HttpObservation:
    """What assertions are allowed to inspect."""

    status_code: int | None
    headers: dict[str, str] = field(default_factory=dict)  # lower-cased names
    body_text: str = ""
    response_time_ms: int | None = None
    body_truncated: bool = False
    _json_cache: Any = field(default=_JSON_MISSING, init=False, repr=False)

    def json_body(self) -> tuple[bool, Any, str | None]:
        """Return ``(ok, parsed, error)`` lazily parsing the body as JSON."""
        if self._json_cache is _JSON_MISSING:
            try:
                self._json_cache = (True, json.loads(self.body_text), None)
            except (ValueError, TypeError) as exc:
                self._json_cache = (
                    False,
                    None,
                    f"Response body is not valid JSON ({exc})"
                    + (" — body was truncated" if self.body_truncated else ""),
                )
        return self._json_cache


def _deep_equal(a: Any, b: Any) -> bool:
    """Strict deep equality (bool is not equal to int)."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_deep_equal(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_deep_equal(x, y) for x, y in zip(a, b))
    return type(a) is type(b) and a == b


def _assertion_public(spec: AssertionSpec) -> dict[str, Any]:
    return spec.model_dump(by_alias=True)


def _ok(spec: AssertionSpec, message: str, actual: Any = None) -> AssertionResult:
    return AssertionResult(
        assertion=_assertion_public(spec), passed=True, message=message, actual=actual
    )


def _fail(spec: AssertionSpec, message: str, actual: Any = None) -> AssertionResult:
    return AssertionResult(
        assertion=_assertion_public(spec), passed=False, message=message, actual=actual
    )


def _json_path_failure(spec: AssertionSpec, obs: HttpObservation) -> AssertionResult | None:
    ok, _, error = obs.json_body()
    if not ok:
        return _fail(spec, error or "Response body is not valid JSON")
    return None


def _evaluate_one(spec: AssertionSpec, obs: HttpObservation) -> AssertionResult:
    kind = spec.type
    target = spec.target
    expected = spec.expected

    if kind not in SUPPORTED_ASSERTION_TYPES:
        return _fail(spec, f"Unknown assertion type: {kind}")

    if obs.status_code is None:
        return _fail(spec, "No HTTP response was received")

    if kind == "status_in":
        if not isinstance(expected, list) or not all(
            isinstance(item, int) and not isinstance(item, bool) for item in expected
        ):
            return _fail(spec, "status_in expects a list of integers", obs.status_code)
        passed = obs.status_code in expected
        message = (
            f"Status {obs.status_code} is in {expected}"
            if passed
            else f"Expected status in {expected} but received {obs.status_code}"
        )
        return AssertionResult(
            assertion=_assertion_public(spec),
            passed=passed,
            message=message,
            actual=obs.status_code,
        )

    if kind == "status_class":
        klass: int | None = None
        if isinstance(target, str) and target.strip():
            raw = target.strip().lower()
            if len(raw) in (1, 3) and raw[0] in "12345" and (len(raw) == 1 or raw[1:] == "xx"):
                klass = int(raw[0])
        if klass is None and isinstance(expected, int) and not isinstance(expected, bool):
            klass = expected
        if klass is None or klass not in (1, 2, 3, 4, 5):
            return _fail(spec, "status_class expects a class 1..5 or target like '2xx'")
        actual_class = obs.status_code // 100
        passed = actual_class == klass
        return AssertionResult(
            assertion=_assertion_public(spec),
            passed=passed,
            message=(
                f"Status {obs.status_code} is in class {klass}xx"
                if passed
                else f"Expected status class {klass}xx but received {obs.status_code}"
            ),
            actual=obs.status_code,
        )

    if kind == "response_time_under":
        if not isinstance(expected, (int, float)) or isinstance(expected, bool):
            return _fail(spec, "response_time_under expects a numeric millisecond value")
        if obs.response_time_ms is None:
            return _fail(spec, "Response time is unknown")
        passed = obs.response_time_ms <= float(expected)
        return AssertionResult(
            assertion=_assertion_public(spec),
            passed=passed,
            message=(
                f"Response time {obs.response_time_ms}ms <= {expected}ms"
                if passed
                else f"Response time {obs.response_time_ms}ms exceeds {expected}ms"
            ),
            actual=obs.response_time_ms,
        )

    if kind in ("json_path_exists", "json_path_not_exists"):
        if not target:
            return _fail(spec, f"{kind} requires a target path")
        failed = _json_path_failure(spec, obs)
        if failed is not None:
            return failed
        _, parsed, _ = obs.json_body()
        found, value = resolve_path(parsed, target)
        want_exists = kind == "json_path_exists"
        passed = found if want_exists else not found
        if want_exists:
            message = (
                f"JSON path '{target}' exists" if passed else f"JSON path '{target}' was not found"
            )
        else:
            message = (
                f"JSON path '{target}' does not exist"
                if passed
                else f"JSON path '{target}' unexpectedly exists"
            )
        return AssertionResult(
            assertion=_assertion_public(spec),
            passed=passed,
            message=message,
            actual=value if found else None,
        )

    if kind == "json_path_equals":
        if not target:
            return _fail(spec, "json_path_equals requires a target path")
        failed = _json_path_failure(spec, obs)
        if failed is not None:
            return failed
        _, parsed, _ = obs.json_body()
        found, value = resolve_path(parsed, target)
        if not found:
            return _fail(spec, f"JSON path '{target}' was not found", None)
        passed = _deep_equal(value, expected)
        return AssertionResult(
            assertion=_assertion_public(spec),
            passed=passed,
            message=(
                f"JSON path '{target}' equals {expected!r}"
                if passed
                else f"JSON path '{target}' expected {expected!r} but got {value!r}"
            ),
            actual=value,
        )

    if kind == "json_path_contains":
        if not target:
            return _fail(spec, "json_path_contains requires a target path")
        failed = _json_path_failure(spec, obs)
        if failed is not None:
            return failed
        _, parsed, _ = obs.json_body()
        found, value = resolve_path(parsed, target)
        if not found:
            return _fail(spec, f"JSON path '{target}' was not found", None)
        if isinstance(value, str):
            if not isinstance(expected, str):
                return _fail(
                    spec,
                    "json_path_contains expects a string when the target value is a string",
                    value,
                )
            passed = expected in value
            message = (
                f"'{target}' contains {expected!r}"
                if passed
                else f"'{target}' does not contain {expected!r} (got {value!r})"
            )
        elif isinstance(value, list):
            passed = any(_deep_equal(item, expected) for item in value)
            message = (
                f"'{target}' list contains {expected!r}"
                if passed
                else f"'{target}' list does not contain {expected!r}"
            )
        elif isinstance(value, dict):
            if not isinstance(expected, dict):
                return _fail(spec, "json_path_contains expects an object when the target is an object", value)
            passed = all(
                key in value and _deep_equal(value[key], item)
                for key, item in expected.items()
            )
            message = (
                f"'{target}' object contains {expected!r}"
                if passed
                else f"'{target}' object does not contain {expected!r}"
            )
        else:
            return _fail(
                spec,
                "json_path_contains target must be a string, list or object, "
                f"got {type(value).__name__}",
                value,
            )
        return AssertionResult(
            assertion=_assertion_public(spec), passed=passed, message=message, actual=value
        )

    if kind == "body_contains":
        if not isinstance(expected, str):
            return _fail(spec, "body_contains expects a string")
        passed = expected in obs.body_text
        return AssertionResult(
            assertion=_assertion_public(spec),
            passed=passed,
            message=(
                f"Body contains {expected!r}"
                if passed
                else f"Body does not contain {expected!r}"
            ),
            actual=None,
        )

    if kind in ("header_exists", "header_equals"):
        if not target:
            return _fail(spec, f"{kind} requires a header name in target")
        header_name = target.lower()
        value = obs.headers.get(header_name)
        exists = header_name in obs.headers
        if kind == "header_exists":
            return AssertionResult(
                assertion=_assertion_public(spec),
                passed=exists,
                message=(
                    f"Header '{target}' exists"
                    if exists
                    else f"Header '{target}' is missing"
                ),
                actual=value,
            )
        passed = exists and value == expected
        return AssertionResult(
            assertion=_assertion_public(spec),
            passed=passed,
            message=(
                f"Header '{target}' equals {expected!r}"
                if passed
                else (
                    f"Header '{target}' is missing"
                    if not exists
                    else f"Header '{target}' expected {expected!r} but got {value!r}"
                )
            ),
            actual=value,
        )

    if kind == "json_schema":
        if not isinstance(expected, dict):
            return _fail(spec, "json_schema expects a JSON Schema object as expected")
        failed = _json_path_failure(spec, obs)
        if failed is not None:
            return failed
        _, parsed, _ = obs.json_body()
        try:
            validator_cls = jsonschema.validators.validator_for(expected)
            validator_cls.check_schema(expected)
            validator = validator_cls(expected)
            errors = sorted(validator.iter_errors(parsed), key=lambda e: list(e.absolute_path))
        except SchemaError as exc:
            return _fail(spec, f"Invalid JSON Schema: {exc.message}")
        except Exception as exc:  # pragma: no cover - defensive
            return _fail(spec, f"JSON Schema validation error: {exc}")
        if not errors:
            return _ok(spec, "JSON body matches schema", None)
        messages: list[str] = []
        for err in errors[:5]:
            location = ".".join(str(p) for p in err.absolute_path) or "$"
            messages.append(f"{location}: {err.message}")
        return AssertionResult(
            assertion=_assertion_public(spec),
            passed=False,
            message="JSON body does not match schema — " + "; ".join(messages),
            actual=messages,
        )

    if kind == "content_type":
        if not isinstance(expected, str):
            return _fail(spec, "content_type expects a string")
        value = obs.headers.get("content-type")
        passed = value is not None and expected.lower() in value.lower()
        return AssertionResult(
            assertion=_assertion_public(spec),
            passed=passed,
            message=(
                f"Content-Type {value!r} contains {expected!r}"
                if passed
                else (
                    "Content-Type header is missing"
                    if value is None
                    else f"Content-Type {value!r} does not contain {expected!r}"
                )
            ),
            actual=value,
        )

    return _fail(spec, f"Unsupported assertion type: {kind}")  # pragma: no cover


def evaluate_assertions(
    specs: Sequence[AssertionSpec], obs: HttpObservation
) -> list[AssertionResult]:
    """Evaluate every enabled assertion, preserving order."""
    results: list[AssertionResult] = []
    for spec in specs:
        if not spec.enabled:
            continue
        try:
            results.append(_evaluate_one(spec, obs))
        except Exception as exc:  # pragma: no cover - defensive
            results.append(_fail(spec, f"Assertion raised an error: {exc}"))
    return results
