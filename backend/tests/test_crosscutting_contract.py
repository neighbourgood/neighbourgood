"""Documented test pattern (unauthenticated / 404 / 422) for the cross-cutting
routers: auth, users, communities, invites, activity, status, instance.
"""

import pytest

PROTECTED = [
    ("GET", "/users/me"),
    ("PATCH", "/users/me"),
    ("DELETE", "/users/me"),
    ("GET", "/users/me/reputation"),
    ("GET", "/users/me/dashboard"),
    ("GET", "/users/me/trust"),
    ("POST", "/users/me/change-password"),
    ("POST", "/users/me/change-email"),
    ("POST", "/communities"),
    ("PATCH", "/communities/1"),
    ("GET", "/communities/my/memberships"),
    ("GET", "/communities/merge/suggestions"),
    ("POST", "/communities/merge"),
    ("POST", "/communities/1/join"),
    ("DELETE", "/communities/1/leave"),
    ("POST", "/communities/1/members/1/promote"),
    ("GET", "/activity/my"),
    ("GET", "/activity"),
    ("GET", "/communities/1/members"),
    ("POST", "/invites"),
    ("GET", "/invites"),
    ("POST", "/invites/somecode/redeem"),
    ("DELETE", "/invites/1"),
]

PUBLIC = ["/status", "/instance/info", "/auth/csrf-token", "/communities/map"]


@pytest.mark.parametrize("method,path", PROTECTED)
def test_protected_endpoint_requires_token(client, method, path):
    res = client.request(method, path, json={} if method in ("POST", "PATCH") else None)
    assert res.status_code == 403, f"{method} {path} -> {res.status_code}"


@pytest.mark.parametrize("method,path", PROTECTED)
def test_protected_endpoint_rejects_bad_token(client, method, path):
    headers = {"Authorization": "Bearer not.a.jwt"}
    res = client.request(method, path, headers=headers, json={} if method in ("POST", "PATCH") else None)
    assert res.status_code == 401, f"{method} {path} -> {res.status_code}"


@pytest.mark.parametrize("path", PUBLIC)
def test_public_endpoint_works_without_token(client, path):
    assert client.get(path).status_code == 200


@pytest.mark.parametrize(
    "method,path",
    [
        ("GET", "/users/99999/reputation"),
        ("GET", "/users/99999/trust"),
        ("GET", "/communities/99999"),
        ("PATCH", "/communities/99999"),
        ("GET", "/communities/99999/members"),
        ("POST", "/communities/99999/join"),
        ("POST", "/invites/no-such-code/redeem"),
        ("DELETE", "/invites/99999"),
    ],
)
def test_missing_object_returns_404(client, auth_headers, method, path):
    res = client.request(method, path, headers=auth_headers, json={} if method == "PATCH" else None)
    assert res.status_code == 404, f"{method} {path} -> {res.status_code}"


@pytest.mark.parametrize(
    "method,path,body",
    [
        ("POST", "/auth/register", {"email": "not-an-email", "password": "Testpass123", "display_name": "X"}),
        ("POST", "/auth/register", {"email": "weak@example.com", "password": "short", "display_name": "X"}),
        ("POST", "/auth/login", {"email": "test@example.com"}),
        ("PATCH", "/users/me", {"display_name": "x" * 101}),
        ("POST", "/users/me/change-password", {"current_password": "x" * 129, "new_password": "Newpass1234"}),
        ("POST", "/communities", {"name": "", "postal_code": "1", "city": "C"}),
        ("POST", "/communities", {"name": "N", "postal_code": "1", "city": "C", "description": "x" * 5001}),
        ("POST", "/communities/merge", {"source_id": "a"}),
        ("POST", "/invites", {"community_id": 1, "max_uses": 0}),
        ("GET", "/activity?limit=0", None),
    ],
)
def test_invalid_input_returns_422(client, auth_headers, method, path, body):
    res = client.request(method, path, headers=auth_headers, json=body)
    assert res.status_code == 422, f"{method} {path} -> {res.status_code}: {res.text[:200]}"
