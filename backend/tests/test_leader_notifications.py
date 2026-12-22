"""Leaders and admins are told personally about pings and high/critical tickets."""

import time
import uuid

import pytest

from app.models.user import User
from app.services import notifications


def _register(client, email, name):
    res = client.post(
        "/auth/register",
        json={"email": email, "password": "Password123", "display_name": name},
    )
    return {"Authorization": f"Bearer {res.json()['access_token']}"}


@pytest.fixture()
def mails(monkeypatch):
    out: list[tuple[str, str, str]] = []
    monkeypatch.setattr(
        notifications, "send_email", lambda to, subject, body_text, body_html=None: out.append((to, subject, body_text)) or True
    )
    return out


@pytest.fixture()
def red(client, auth_headers):
    """Red Sky community: test user = admin, leader@, member@, author@ (author is also a leader)."""
    cid = client.post(
        "/communities", headers=auth_headers, json={"name": "Elm Street", "postal_code": "10115", "city": "Berlin"}
    ).json()["id"]
    client.post(f"/communities/{cid}/crisis/toggle", headers=auth_headers, json={"mode": "red"})
    heads = {}
    for name in ("leader", "member", "author"):
        heads[name] = _register(client, f"{name}@test.com", name.title())
        assert client.post(f"/communities/{cid}/join", headers=heads[name]).status_code in (200, 201)
    members = client.get(f"/communities/{cid}/members", headers=auth_headers).json()
    for m in members:
        if m["user"]["display_name"] in ("Leader", "Author"):
            r = client.post(f"/communities/{cid}/leaders/{m['user']['id']}", headers=auth_headers)
            assert r.status_code == 200
    return cid, heads


def _create(client, cid, headers, ticket_type="request", urgency="medium"):
    res = client.post(
        f"/communities/{cid}/tickets",
        headers=headers,
        json={"ticket_type": ticket_type, "title": "Water needed", "urgency": urgency},
    )
    assert res.status_code == 201, res.text
    return res.json()


def _recipients(mails):
    return sorted(m[0] for m in mails)


def test_ping_notifies_leaders_and_admins_not_author_or_members(client, red, mails):
    cid, heads = red
    ticket = _create(client, cid, heads["author"], "emergency_ping", "high")
    assert _recipients(mails) == ["leader@test.com", "test@example.com"]
    assert all(f"/triage/{ticket['id']}" in m[2] for m in mails)


@pytest.mark.parametrize("urgency", ["high", "critical"])
def test_urgent_request_notifies(client, red, mails, urgency):
    cid, heads = red
    _create(client, cid, heads["member"], "request", urgency)
    assert _recipients(mails) == ["author@test.com", "leader@test.com", "test@example.com"]


@pytest.mark.parametrize("urgency", ["low", "medium"])
def test_lower_priority_notifies_nobody(client, red, mails, urgency):
    cid, heads = red
    _create(client, cid, heads["member"], "request", urgency)
    assert mails == []


def test_telegram_and_whatsapp_private_messages(client, red, mails, db, monkeypatch):
    from app.config import settings
    from app.services import telegram as tg
    from app.services import whatsapp as wa

    cid, heads = red
    tgs, was = [], []
    monkeypatch.setattr(tg, "is_configured", lambda: True)
    monkeypatch.setattr(tg, "send_message", lambda chat, text, *a, **k: tgs.append((chat, text)))
    monkeypatch.setattr(settings, "whatsapp_bridge_url", "http://waha:3000")
    monkeypatch.setattr(wa, "send_text", lambda chat, text: was.append((chat, text)))
    leader = db.query(User).filter(User.email == "leader@test.com").one()
    admin = db.query(User).filter(User.email == "test@example.com").one()
    leader.telegram_chat_id = "tg-leader"
    leader.language_code = "de"
    from datetime import datetime, timezone

    leader.whatsapp_id, leader.whatsapp_dm_at, leader.whatsapp_notify = "wa-leader", datetime.now(timezone.utc), True
    # Admin never wrote to the bot: no WhatsApp message
    admin.whatsapp_id, admin.whatsapp_dm_at = "wa-admin", None
    db.commit()
    _create(client, cid, heads["author"], "emergency_ping", "high")
    assert [c for c, _ in tgs] == ["tg-leader"]
    assert [c for c, _ in was] == ["wa-leader"]
    assert "Water needed" in was[0][1] and "HOCH" in was[0][1]
    # Telegram and email use the recipient's language too
    assert "Notfall-Anfrage" in tgs[0][1] and "<b>Water needed</b>" in tgs[0][1] and "HOCH" in tgs[0][1]
    by_recipient = {to: (subject, body) for to, subject, body in mails}
    subject, body = by_recipient["leader@test.com"]
    assert subject.startswith("HOCH: Water needed") and "Notfall-Anfrage" in body and "*" not in body
    assert "emergency request" in by_recipient["test@example.com"][1]


def test_failing_channel_does_not_fail_creation(client, red, monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("smtp down")

    monkeypatch.setattr(notifications, "send_email", boom)
    ticket = _create(client, red[0], red[1]["author"], "emergency_ping", "critical")
    assert ticket["id"]


def test_mesh_synced_ping_notifies(client, red, mails):
    cid, heads = red
    msg = {
        "ng": 1,
        "type": "emergency_ticket",
        "community_id": cid,
        "sender_name": "Author",
        "ts": int(time.time() * 1000),
        "id": str(uuid.uuid4()),
        "data": {"title": "Mesh SOS", "ticket_type": "emergency_ping", "urgency": "critical"},
    }
    res = client.post("/mesh/sync", json={"messages": [msg]}, headers=heads["author"])
    assert res.json()["synced"] == 1
    assert _recipients(mails) == ["leader@test.com", "test@example.com"]
