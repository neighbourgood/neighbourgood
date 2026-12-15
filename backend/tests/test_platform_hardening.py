"""Regression tests for platform-level fixes: token parsing, request buffering,
Telegram webhook handling, federation sync and notification emails."""

import asyncio
import base64
import datetime
import json
from unittest.mock import MagicMock, patch

import pytest

from app.models.community import Community, CommunityMember
from app.models.federation import KnownInstance
from app.models.resource import Resource
from app.models.skill import Skill
from app.models.sync import FederatedResource, FederatedSkill, InstanceSyncLog
from app.models.user import User
from app.models.webhook import TelegramLinkToken


def _b64(value) -> str:
    return base64.urlsafe_b64encode(json.dumps(value).encode()).rstrip(b"=").decode()


def _admin(client, db) -> dict:
    res = client.post(
        "/auth/register",
        json={"email": "admin@example.com", "password": "Adminpass1", "display_name": "Admin"},
    )
    user = db.query(User).filter(User.email == "admin@example.com").first()
    user.role = "admin"
    db.commit()
    return {"Authorization": f"Bearer {res.json()['access_token']}"}


def _instance(db, url="https://remote.example.com") -> KnownInstance:
    inst = KnownInstance(
        url=url,
        name="Remote",
        description="",
        region="",
        version="1",
        platform_mode="blue",
        admin_contact="",
        is_reachable=True,
        last_seen_at=datetime.datetime.utcnow(),
    )
    db.add(inst)
    db.commit()
    db.refresh(inst)
    return inst


def _snapshot_response(payload) -> MagicMock:
    resp = MagicMock()
    resp.status_code = 200
    resp.raise_for_status = MagicMock()
    resp.json.return_value = payload
    return resp


# ── JWT parsing ───────────────────────────────────────────────────


@pytest.mark.parametrize("header", [[], "HS256", 7, None])
def test_token_with_non_object_header_is_401_not_500(client, header):
    """A token whose header decodes to JSON that is not an object used to raise
    AttributeError (500) before the signature was even looked at."""
    token = f"{_b64(header)}.{_b64({'sub': '1'})}.sig"
    res = client.get("/users/me", headers={"Authorization": f"Bearer {token}"})
    assert res.status_code == 401


def test_decode_rejects_non_object_claims():
    import hashlib
    import hmac

    from app.config import settings
    from app.services.auth import _b64url_encode, decode_access_token_claims

    header = _b64({"alg": "HS256", "typ": "JWT"})
    payload = _b64([1, 2, 3])
    signature = _b64url_encode(
        hmac.new(settings.secret_key.encode(), f"{header}.{payload}".encode(), hashlib.sha256).digest()
    )
    assert decode_access_token_claims(f"{header}.{payload}.{signature}") is None


# ── NUL-byte middleware buffering ─────────────────────────────────


def test_nul_middleware_stops_buffering_at_the_body_limit():
    """A chunked JSON body has no Content-Length; the middleware must not read
    it into memory without bound before the size limit applies."""
    from app.config import settings
    from app.middleware.nul_bytes import NulByteMiddleware

    chunk = b"x" * 65536
    calls = 0

    async def receive():
        nonlocal calls
        calls += 1
        return {"type": "http.request", "body": chunk, "more_body": True}  # never ends

    sent = []

    async def send(message):
        sent.append(message)

    async def inner_app(scope, receive, send):  # pragma: no cover - must not be reached
        raise AssertionError("oversized body reached the application")

    scope = {
        "type": "http",
        "method": "POST",
        "path": "/resources",
        "query_string": b"",
        "headers": [(b"content-type", b"application/json")],
    }
    asyncio.run(NulByteMiddleware(inner_app)(scope, receive, send))

    # Stops with the first chunk that crosses the limit
    assert calls == settings.max_request_body_bytes // len(chunk) + 1
    assert sent[0]["status"] == 413


def test_json_body_within_limit_still_reaches_handler(client, auth_headers):
    res = client.patch("/users/me", json={"neighbourhood": "x" * 100}, headers=auth_headers)
    assert res.status_code == 200
    res = client.patch("/users/me", json={"neighbourhood": "a\u0000b"}, headers=auth_headers)
    assert res.status_code == 422


# ── Telegram webhook ──────────────────────────────────────────────


@pytest.mark.usefixtures("telegram_bot")
class TestTelegramWebhook:
    def test_update_is_handled_off_the_event_loop(self, client, auth_headers, db):
        """The handler does blocking I/O (database, Bot API, LLM); inside the
        event loop it would stall every other request."""
        user = db.query(User).filter(User.email == "test@example.com").first()
        user.telegram_chat_id = "555"
        db.commit()
        seen = {}

        def fake_nl(text, user, community, db):
            try:
                asyncio.get_running_loop()
                seen["in_event_loop"] = True
            except RuntimeError:
                seen["in_event_loop"] = False
            return "ok"

        with patch("app.routers.telegram.handle_nl_message", side_effect=fake_nl):
            res = client.post(
                "/telegram/webhook",
                json={"message": {"chat": {"id": 555, "type": "private"}, "text": "anyone have a drill?"}},
            )
        assert res.status_code == 200
        assert seen == {"in_event_loop": False}

    def test_user_text_is_escaped_in_html_replies(self, client, auth_headers, db):
        """Replies use parse_mode=HTML: an unescaped '<' or '&' in a name makes
        Telegram reject the message, and markup in a name would be rendered."""
        user = db.query(User).filter(User.email == "test@example.com").first()
        user.display_name = 'Tom <a href="https://evil.example">x</a> & Co'
        db.add(
            TelegramLinkToken(
                token="tok-escape-1",
                token_type="user",
                owner_id=user.id,
                expires_at=datetime.datetime.utcnow() + datetime.timedelta(minutes=10),
            )
        )
        db.commit()
        with patch("app.services.telegram.send_message") as send:
            res = client.post(
                "/telegram/webhook",
                json={"message": {"chat": {"id": 42, "type": "private"}, "text": "/start tok-escape-1"}},
            )
        assert res.status_code == 200
        text = send.call_args.args[1]
        assert "<a href" not in text
        assert "&lt;a href" in text and "&amp; Co" in text

    def test_profile_command_escapes_query_and_titles(self, client, auth_headers, community_id, db):
        community = db.query(Community).filter(Community.id == community_id).first()
        community.telegram_group_id = "-100"
        db.add(
            Resource(
                title="Saw <b>& blade", category="tool", owner_id=1, community_id=community_id, is_available=True
            )
        )
        db.commit()
        with patch("app.services.telegram.send_message") as send:
            client.post(
                "/telegram/webhook",
                json={"message": {"chat": {"id": -100, "type": "group"}, "text": "/lending Test"}},
            )
            client.post(
                "/telegram/webhook",
                json={"message": {"chat": {"id": -100, "type": "group"}, "text": "/lending <i>nobody"}},
            )
        found, missing = (call.args[1] for call in send.call_args_list)
        assert "Saw &lt;b&gt;&amp; blade" in found
        assert "&lt;i&gt;nobody" in missing and "<i>" not in missing

    @pytest.mark.parametrize(
        "body",
        [
            [],
            {"message": "text"},
            {"message": {"chat": "x", "text": "/start a"}},
            {"message": {"chat": {"id": 1, "type": "private"}}},
            {"message": {"chat": {"id": 1, "type": "private"}, "text": None}},
        ],
    )
    def test_unexpected_update_shapes_are_ignored(self, client, body):
        res = client.post("/telegram/webhook", json=body)
        assert res.status_code == 200

    def test_invalid_json_is_ignored(self, client):
        res = client.post(
            "/telegram/webhook", content=b"{not json", headers={"Content-Type": "application/json"}
        )
        assert res.status_code == 200


# ── Primary community after a merge ───────────────────────────────


def test_primary_community_skips_stale_merged_membership(client, auth_headers, db):
    """A merge leaves the member's row in the old community. The bots picked
    that row first and then treated the member as having no community."""
    from app.services.chat_commands import _primary_community
    from app.services.telegram_ai import get_primary_community

    user = db.query(User).filter(User.email == "test@example.com").first()
    old = Community(name="Old", postal_code="1", city="A", created_by_id=user.id)
    new = Community(name="New", postal_code="1", city="A", created_by_id=user.id)
    db.add_all([old, new])
    db.flush()
    db.add(CommunityMember(community_id=old.id, user_id=user.id, role="admin"))
    db.add(CommunityMember(community_id=new.id, user_id=user.id, role="member"))
    old.is_active = False
    old.merged_into_id = new.id
    db.commit()

    assert _primary_community(db, user).id == new.id
    assert get_primary_community(user, db).id == new.id


# ── Federation sync ───────────────────────────────────────────────


class TestSnapshotSurface:
    def test_personal_listings_are_not_in_the_snapshot(self, client, auth_headers, community_id, db):
        """Items without a community are hidden from every listing in the app
        (GET /resources, GET /skills), so peers must not receive them either."""
        user = db.query(User).filter(User.email == "test@example.com").first()
        db.add_all(
            [
                Resource(title="Shared drill", category="tool", owner_id=user.id, community_id=community_id),
                Resource(title="Private safe", category="tool", owner_id=user.id, community_id=None),
                Skill(title="Shared help", category="other", skill_type="offer", owner_id=user.id, community_id=community_id),
                Skill(title="Private need", category="other", skill_type="request", owner_id=user.id, community_id=None),
            ]
        )
        db.commit()

        data = client.get("/federation/sync/snapshot").json()
        assert [r["title"] for r in data["resources"]] == ["Shared drill"]
        assert [s["title"] for s in data["skills"]] == ["Shared help"]

    def test_incremental_snapshot_reports_items_that_became_unavailable(
        self, client, auth_headers, community_id, db
    ):
        """Without this a peer that synced an item while it was available keeps
        listing it as available forever."""
        user = db.query(User).filter(User.email == "test@example.com").first()
        db.add(
            Resource(
                title="Lent out", category="tool", owner_id=user.id, community_id=community_id, is_available=False
            )
        )
        db.commit()

        assert client.get("/federation/sync/snapshot").json()["resources"] == []
        since = (datetime.datetime.utcnow() - datetime.timedelta(hours=1)).isoformat()
        items = client.get("/federation/sync/snapshot", params={"since": since}).json()["resources"]
        assert [(r["title"], r["is_available"]) for r in items] == [("Lent out", False)]


class TestSyncPull:
    def test_pull_marks_resource_unavailable(self, client, db):
        headers = _admin(client, db)
        inst = _instance(db)
        db.add(FederatedResource(source_instance_id=inst.id, remote_id=5, title="Ladder", is_available=True))
        db.commit()
        payload = {"resources": [{"remote_id": 5, "title": "Ladder", "is_available": False}], "skills": []}
        with patch("app.routers.federation_sync.httpx.get", return_value=_snapshot_response(payload)):
            assert client.post("/federation/sync/pull", headers=headers).status_code == 200
        row = db.query(FederatedResource).filter(FederatedResource.remote_id == 5).one()
        db.refresh(row)
        assert row.is_available is False

    def test_pull_refuses_instance_that_now_resolves_to_private_address(self, client, db):
        """The URL is checked when an instance is added; the name can be pointed
        at an internal address afterwards."""
        headers = _admin(client, db)
        _instance(db, url="https://internal.rebound.example.com")
        with patch("app.routers.federation_sync.httpx.get") as get:
            res = client.post("/federation/sync/pull", headers=headers)
        assert res.status_code == 200
        assert res.json()["instances_failed"] == 1
        get.assert_not_called()

    def test_pull_does_not_follow_redirects(self, client, db):
        headers = _admin(client, db)
        _instance(db)
        with patch(
            "app.routers.federation_sync.httpx.get", return_value=_snapshot_response({"resources": [], "skills": []})
        ) as get:
            client.post("/federation/sync/pull", headers=headers)
        assert get.call_args.kwargs["follow_redirects"] is False

    @pytest.mark.parametrize("payload", [[], "nope", None, {"resources": "x", "skills": {"a": 1}}])
    def test_pull_survives_malformed_snapshot(self, client, db, payload):
        headers = _admin(client, db)
        _instance(db)
        with patch("app.routers.federation_sync.httpx.get", return_value=_snapshot_response(payload)):
            res = client.post("/federation/sync/pull", headers=headers)
        assert res.status_code == 200
        assert res.json()["total_resources_synced"] == 0

    def test_one_bad_peer_does_not_break_the_others(self, client, db):
        """Malformed items are skipped or coerced; valid ones from the same and
        from other peers are still stored."""
        headers = _admin(client, db)
        _instance(db, url="https://bad.example.com")
        _instance(db, url="https://good.example.com")
        bad = {
            "resources": [
                "not an object",
                {"remote_id": "7", "title": "string id"},
                {"remote_id": True, "title": "bool id"},
                {"remote_id": 2**40, "title": "id out of range"},
                {
                    "remote_id": 1,
                    "title": {"nested": "object"},
                    "description": ["list"],
                    "category": "c" * 500,
                    "owner_display_name": "n" * 500,
                    "is_available": "yes",
                    "created_at": 12345,
                },
            ],
            "skills": [{"remote_id": 1, "title": "t" * 1000, "skill_type": 5, "created_at": "garbage"}],
        }
        good = {
            "resources": [{"remote_id": 1, "title": "Ladder", "created_at": "2026-01-02T03:04:05+02:00"}],
            "skills": [],
        }

        def fake_get(url, **kwargs):
            return _snapshot_response(bad if "bad.example.com" in url else good)

        with patch("app.routers.federation_sync.httpx.get", side_effect=fake_get):
            res = client.post("/federation/sync/pull", headers=headers)
        assert res.status_code == 200
        assert res.json()["instances_ok"] == 2

        rows = {r.title: r for r in db.query(FederatedResource).all()}
        assert set(rows) == {"", "Ladder"}
        coerced = rows[""]
        assert coerced.description == "" and len(coerced.category) == 100
        assert len(coerced.owner_display_name) == 100 and coerced.is_available is True
        # Offsets are converted to the naive UTC the database stores
        assert rows["Ladder"].remote_created_at == datetime.datetime(2026, 1, 2, 1, 4, 5)
        skill = db.query(FederatedSkill).one()
        assert len(skill.title) == 200 and skill.skill_type == "offer" and skill.remote_created_at is None


def test_removing_an_instance_removes_its_synced_data(client, db):
    """SQLite does not enforce the ON DELETE CASCADE, so the listings stayed
    in the federated browse pages with an empty source."""
    headers = _admin(client, db)
    inst = _instance(db)
    other = _instance(db, url="https://other.example.com")
    db.add_all(
        [
            FederatedResource(source_instance_id=inst.id, remote_id=1, title="Gone"),
            FederatedSkill(source_instance_id=inst.id, remote_id=1, title="Gone"),
            InstanceSyncLog(instance_id=inst.id, synced_at=datetime.datetime.utcnow()),
            FederatedResource(source_instance_id=other.id, remote_id=1, title="Stays"),
        ]
    )
    db.commit()

    assert client.delete(f"/federation/directory/{inst.id}", headers=headers).status_code == 204
    assert [r.title for r in db.query(FederatedResource).all()] == ["Stays"]
    assert db.query(FederatedSkill).count() == 0
    assert db.query(InstanceSyncLog).count() == 0


# ── Notification emails ───────────────────────────────────────────


def test_smtp_connection_is_closed_when_login_fails(monkeypatch):
    from app.config import settings
    from app.services import notifications

    connection = MagicMock()
    connection.starttls.side_effect = OSError("TLS failed")
    monkeypatch.setattr(settings, "smtp_host", "smtp.example.com")
    with patch.object(notifications.smtplib, "SMTP", return_value=connection):
        assert notifications._get_smtp() is None
    connection.close.assert_called_once()


# ── Claiming a WhatsApp light account ─────────────────────────────


def test_claimed_account_email_is_stored_lowercase(client, db):
    """Every other path stores emails lowercased; a mixed-case one here would
    slip past exact-match lookups such as NG_ADMIN_EMAILS-style comparisons."""
    from app.services.auth import hash_password

    light = User(
        email="wa-abc@whatsapp.invalid",
        hashed_password=hash_password("unused"),
        display_name="Dana",
        account_type="whatsapp",
        whatsapp_id="4911@c.us",
    )
    db.add(light)
    db.flush()
    db.add(
        TelegramLinkToken(
            token="CLAIMTOK",
            token_type="wa_claim",
            owner_id=light.id,
            expires_at=datetime.datetime.utcnow() + datetime.timedelta(minutes=30),
        )
    )
    db.commit()

    res = client.post("/auth/claim/CLAIMTOK", json={"email": "Dana.Smith@Example.com", "password": "Strongpass1"})
    assert res.status_code == 200
    db.refresh(light)
    assert light.email == "dana.smith@example.com"
