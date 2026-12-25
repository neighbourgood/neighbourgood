"""Red Sky reliability: mesh fan-out, triage paging, tickets surviving a merge."""

import datetime
import time
import uuid

import app.routers.mesh_sync as mesh_sync


def _mesh_msg(msg_type, community_id, data):
    return {
        "ng": 1,
        "type": msg_type,
        "community_id": community_id,
        "sender_name": "Test User",
        "ts": int(time.time() * 1000),
        "id": str(uuid.uuid4()),
        "data": data,
    }


def _capture_dispatch(monkeypatch):
    calls = []
    monkeypatch.setattr(
        mesh_sync, "dispatch_event", lambda db, event_type, payload, *rest: calls.append((event_type, payload, rest))
    )
    return calls


# ── Mesh-synced pings notify like REST-created ones ───────────────


def test_mesh_ticket_sync_fans_out(client, auth_headers, community_id, monkeypatch):
    calls = _capture_dispatch(monkeypatch)
    msg = _mesh_msg(
        "emergency_ticket",
        community_id,
        {"title": "Trapped on roof", "ticket_type": "request", "urgency": "critical"},
    )
    res = client.post("/mesh/sync", json={"messages": [msg]}, headers=auth_headers)
    assert res.json()["synced"] == 1

    assert len(calls) == 1
    event_type, payload, rest = calls[0]
    assert event_type == "ticket.created"
    assert payload["title"] == "Trapped on roof"
    assert payload["urgency"] == "critical"
    assert rest == ([], community_id)

    # A replay of the same mesh message notifies nobody again
    res = client.post("/mesh/sync", json={"messages": [msg]}, headers=auth_headers)
    assert res.json()["duplicates"] == 1
    assert len(calls) == 1


def test_mesh_ticket_matching_rest_ticket_does_not_notify_twice(client, auth_headers, community_id, monkeypatch):
    client_id = uuid.uuid4().hex
    res = client.post(
        f"/communities/{community_id}/tickets",
        json={"ticket_type": "request", "title": "Need insulin", "urgency": "high", "client_id": client_id},
        headers=auth_headers,
    )
    assert res.status_code == 201

    calls = _capture_dispatch(monkeypatch)
    msg = _mesh_msg(
        "emergency_ticket",
        community_id,
        {"title": "Need insulin", "urgency": "high", "client_id": client_id},
    )
    res = client.post("/mesh/sync", json={"messages": [msg]}, headers=auth_headers)
    assert res.json()["duplicates"] == 1
    assert calls == []


def test_mesh_ticket_keeps_the_time_it_was_written(client, auth_headers, community_id):
    """Hours can pass between writing a ticket and somebody uploading it."""

    def age_in_minutes(title):
        items = client.get(f"/communities/{community_id}/tickets", headers=auth_headers).json()["items"]
        created = next(t["created_at"] for t in items if t["title"] == title)
        return (time.time() - datetime.datetime.fromisoformat(created).timestamp()) / 60

    client_id = uuid.uuid4().hex
    client.post(
        f"/communities/{community_id}/tickets",
        json={"ticket_type": "request", "title": "Queued", "client_id": client_id},
        headers=auth_headers,
    )
    relayed = _mesh_msg("emergency_ticket", community_id, {"title": "Relayed"})
    queued = _mesh_msg("emergency_ticket", community_id, {"title": "Queued", "client_id": client_id})
    ahead = _mesh_msg("emergency_ticket", community_id, {"title": "Fast clock"})
    relayed["ts"] -= 3 * 3600 * 1000
    queued["ts"] -= 2 * 3600 * 1000
    ahead["ts"] += 60 * 1000
    res = client.post("/mesh/sync", json={"messages": [relayed, queued, ahead]}, headers=auth_headers)
    assert res.json()["errors"] == 0

    assert 179 < age_in_minutes("Relayed") < 182
    assert 119 < age_in_minutes("Queued") < 122
    assert 0 <= age_in_minutes("Fast clock") < 1


def test_failed_mesh_message_does_not_notify(client, auth_headers, community_id, monkeypatch):
    calls = _capture_dispatch(monkeypatch)
    msg = _mesh_msg("emergency_ticket", community_id, {"title": "", "urgency": "critical"})
    res = client.post("/mesh/sync", json={"messages": [msg]}, headers=auth_headers)
    assert res.json()["errors"] == 1
    assert calls == []


def test_mesh_vote_switching_to_red_notifies_members(client, auth_headers, community_id, monkeypatch):
    calls = _capture_dispatch(monkeypatch)
    # The creator is the only member: one vote reaches the 60% threshold
    msg = _mesh_msg("crisis_vote", community_id, {"vote_type": "activate"})
    res = client.post("/mesh/sync", json={"messages": [msg]}, headers=auth_headers)
    assert res.json()["synced"] == 1

    status_res = client.get(f"/communities/{community_id}/crisis/status")
    assert status_res.json()["mode"] == "red"

    assert [c[0] for c in calls] == ["crisis.mode_changed"]
    event_type, payload, (member_ids, cid) = calls[0]
    assert payload["new_mode"] == "red"
    assert cid == community_id
    assert len(member_ids) == 1


def test_mesh_vote_below_threshold_does_not_notify(client, auth_headers, community_id, register_user, monkeypatch):
    other = register_user(2)
    client.post(f"/communities/{community_id}/join", headers=other)
    calls = _capture_dispatch(monkeypatch)
    msg = _mesh_msg("crisis_vote", community_id, {"vote_type": "activate"})
    client.post("/mesh/sync", json={"messages": [msg]}, headers=auth_headers)
    assert calls == []


# ── Triage order: open tickets are never paged out by resolved ones ──


def test_priority_sort_lists_unresolved_before_resolved(client, auth_headers, community_id):
    resolved_ids = []
    for i in range(3):
        res = client.post(
            f"/communities/{community_id}/tickets",
            json={"ticket_type": "request", "title": f"Done {i}", "urgency": "critical"},
            headers=auth_headers,
        )
        resolved_ids.append(res.json()["id"])
        client.patch(
            f"/communities/{community_id}/tickets/{res.json()['id']}",
            json={"status": "resolved"},
            headers=auth_headers,
        )
    open_res = client.post(
        f"/communities/{community_id}/tickets",
        json={"ticket_type": "request", "title": "Still open", "urgency": "low"},
        headers=auth_headers,
    )

    res = client.get(
        f"/communities/{community_id}/tickets?sort=priority_desc&limit=2", headers=auth_headers
    )
    items = res.json()["items"]
    assert res.json()["total"] == 4
    assert items[0]["id"] == open_res.json()["id"]
    assert items[1]["status"] == "resolved"


# ── Merging communities keeps their emergency tickets reachable ──


def test_merge_moves_emergency_tickets(client, auth_headers, admin_headers, register_user):
    source = client.post(
        "/communities",
        headers=auth_headers,
        json={"name": "Small Group", "postal_code": "10115", "city": "Berlin"},
    ).json()
    other = register_user(2)
    target = client.post(
        "/communities",
        headers=other,
        json={"name": "Big Group", "postal_code": "10115", "city": "Berlin"},
    ).json()
    ticket = client.post(
        f"/communities/{source['id']}/tickets",
        json={"ticket_type": "request", "title": "Need a generator", "urgency": "high"},
        headers=auth_headers,
    ).json()

    res = client.post(
        "/communities/merge",
        headers=admin_headers,
        json={"source_id": source["id"], "target_id": target["id"]},
    )
    assert res.status_code == 200

    # The target's members (here its creator) now see the ticket
    res = client.get(f"/communities/{target['id']}/tickets/{ticket['id']}", headers=other)
    assert res.status_code == 200
    assert res.json()["community_id"] == target["id"]
