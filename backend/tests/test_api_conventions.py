"""Enforce the API conventions from CLAUDE.md on every registered route.

- every route declares ``response_model=`` (routes without a body are exempt)
- every string field a client can send has a length bound (``max_length``,
  or an anchored pattern without unbounded repetition)
"""

import re
import types
import typing

import annotated_types
from fastapi.routing import APIRoute, iter_route_contexts
from pydantic import BaseModel

from app.main import app

# Routes that legitimately return no JSON schema: a raw image file, and the
# inbound bot webhooks whose body only acknowledges receipt to the bridge.
NO_RESPONSE_MODEL_OK = {
    ("GET", "/resources/{resource_id}/image"),
    ("POST", "/telegram/webhook"),
    ("POST", "/whatsapp/webhook"),
}

_UNBOUNDED = re.compile(r"(?<!\\)[*+]|\{\d+,\}")


def _api_routes():
    # Newer FastAPI keeps included routers lazy; iter_route_contexts resolves
    # prefixes and the effective route settings.
    return [r for r in iter_route_contexts(app.routes) if isinstance(r.original_route, APIRoute)]


def _is_str(annotation) -> bool:
    if annotation is str:
        return True
    if typing.get_origin(annotation) in (typing.Union, types.UnionType):
        return any(_is_str(a) for a in typing.get_args(annotation))
    return False


def _is_bounded(field) -> bool:
    for meta in field.metadata:
        if isinstance(meta, annotated_types.MaxLen) or getattr(meta, "max_length", None):
            return True
        pattern = getattr(meta, "pattern", None)
        if pattern and pattern.startswith("^") and pattern.endswith("$") and not _UNBOUNDED.search(pattern):
            return True
    return False


def _models(annotation, seen):
    if isinstance(annotation, type) and issubclass(annotation, BaseModel):
        if annotation in seen:
            return
        seen.add(annotation)
        yield annotation
        for field in annotation.model_fields.values():
            yield from _models(field.annotation, seen)
    for arg in typing.get_args(annotation):
        yield from _models(arg, seen)


def test_every_route_declares_response_model():
    missing = []
    for route in _api_routes():
        if route.response_model is not None or route.status_code == 204:
            continue
        for method in route.methods:
            if (method, route.path) not in NO_RESPONSE_MODEL_OK:
                missing.append(f"{method} {route.path} ({route.endpoint.__module__})")
    assert not missing, "Routes without response_model=:\n" + "\n".join(sorted(missing))


def test_request_string_fields_have_max_length():
    seen: set = set()
    unbounded = set()
    for route in _api_routes():
        if route.body_field is None:
            continue
        for model in _models(route.body_field.field_info.annotation, seen):
            for name, field in model.model_fields.items():
                if _is_str(field.annotation) and not _is_bounded(field):
                    unbounded.add(f"{model.__module__}.{model.__name__}.{name}")
    assert not unbounded, "String request fields without max_length:\n" + "\n".join(sorted(unbounded))


def test_conventions_check_sees_routes():
    # Guard against the checks above passing vacuously.
    assert len(_api_routes()) > 100
