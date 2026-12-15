"""Regression tests for the Blue Sky sharing flows (calendar privacy, event RSVPs, message links)."""

import datetime


def _register(client, email, name="User", community_id=None):
    res = client.post(
        "/auth/register",
        json={"email": email, "password": "Password123", "display_name": name},
    )
    headers = {"Authorization": f"Bearer {res.json()['access_token']}"}
    if community_id is not None:
        assert client.post(f"/communities/{community_id}/join", headers=headers).status_code == 200
    return headers


def _community(client, headers, name="Lindenstrasse"):
    res = client.post(
        "/communities",
        headers=headers,
        json={"name": name, "postal_code": "12345", "city": "Teststadt"},
    )
    assert res.status_code == 201, res.text
    return res.json()["id"]


def _resource(client, headers, community_id):
    res = client.post(
        "/resources",
        headers=headers,
        json={"title": "Ladder", "category": "tool", "community_id": community_id},
    )
    assert res.status_code == 201, res.text
    return res.json()["id"]


def _event(client, headers, community_id, start: datetime.datetime, end: datetime.datetime | None = None):
    body = {
        "title": "Street party",
        "category": "meetup",
        "start_at": start.isoformat(),
        "community_id": community_id,
    }
    if end is not None:
        body["end_at"] = end.isoformat()
    res = client.post("/events", headers=headers, json=body)
    assert res.status_code == 201, res.text
    return res.json()["id"]


# ── Resource calendar ──────────────────────────────────────────────


def _booked_resource(client, owner_headers):
    cid = _community(client, owner_headers)
    borrower = _register(client, "borrower@example.com", "Borrower", cid)
    rid = _resource(client, owner_headers, cid)
    res = client.post(
        "/bookings",
        headers=borrower,
        json={
            "resource_id": rid,
            "start_date": "2099-03-10",
            "end_date": "2099-03-12",
            "message": "For my mum's gutter, she lives at Elm Road 4",
        },
    )
    assert res.status_code == 201, res.text
    return cid, rid, borrower


def test_calendar_hides_borrower_and_message_from_guests(client, auth_headers):
    _, rid, _ = _booked_resource(client, auth_headers)
    res = client.get(f"/bookings/resource/{rid}/calendar?month=3&year=2099")
    assert res.status_code == 200
    [entry] = res.json()
    assert entry["start_date"] == "2099-03-10"
    assert entry["status"] == "pending"
    assert entry["message"] is None
    assert entry["borrower"] is None
    assert entry["borrower_id"] is None


def test_calendar_hides_borrower_and_message_from_other_members(client, auth_headers):
    cid, rid, _ = _booked_resource(client, auth_headers)
    neighbour = _register(client, "neighbour@example.com", "Neighbour", cid)
    [entry] = client.get(f"/bookings/resource/{rid}/calendar?month=3&year=2099", headers=neighbour).json()
    assert entry["message"] is None
    assert entry["borrower"] is None


def test_calendar_shows_details_to_owner_and_borrower(client, auth_headers):
    _, rid, borrower = _booked_resource(client, auth_headers)
    for headers in (auth_headers, borrower):
        [entry] = client.get(f"/bookings/resource/{rid}/calendar?month=3&year=2099", headers=headers).json()
        assert entry["borrower"]["display_name"] == "Borrower"
        assert entry["message"].startswith("For my mum")


# ── Event attendees and RSVPs ──────────────────────────────────────


def _event_with_attendee(client, organizer_headers):
    cid = _community(client, organizer_headers)
    member = _register(client, "member@example.com", "Member", cid)
    eid = _event(client, organizer_headers, cid, datetime.datetime.utcnow() + datetime.timedelta(days=3))
    assert client.post(f"/events/{eid}/attend", headers=member).status_code == 201
    return cid, eid


def test_event_attendee_names_visible_to_members(client, auth_headers):
    _, eid = _event_with_attendee(client, auth_headers)
    data = client.get(f"/events/{eid}", headers=auth_headers).json()
    assert [a["display_name"] for a in data["attendees"]] == ["Member"]


def test_event_attendee_names_hidden_from_guests_and_outsiders(client, auth_headers):
    _, eid = _event_with_attendee(client, auth_headers)
    outsider = _register(client, "outsider@example.com", "Outsider")
    for headers in ({}, outsider):
        data = client.get(f"/events/{eid}", headers=headers).json()
        assert data["attendee_count"] == 1
        assert data["attendees"] is None


def test_cannot_rsvp_to_past_event(client, auth_headers):
    cid = _community(client, auth_headers)
    member = _register(client, "member@example.com", "Member", cid)
    now = datetime.datetime.utcnow()
    eid = _event(client, auth_headers, cid, now - datetime.timedelta(days=2))
    res = client.post(f"/events/{eid}/attend", headers=member)
    assert res.status_code == 409
    assert "over" in res.json()["detail"]


def test_can_rsvp_to_event_still_running(client, auth_headers):
    cid = _community(client, auth_headers)
    member = _register(client, "member@example.com", "Member", cid)
    now = datetime.datetime.utcnow()
    eid = _event(client, auth_headers, cid, now - datetime.timedelta(hours=1), now + datetime.timedelta(hours=3))
    assert client.post(f"/events/{eid}/attend", headers=member).status_code == 201


# ── Message links to bookings and skills ───────────────────────────


def test_message_with_unknown_booking_or_skill_is_rejected(client, auth_headers):
    cid = _community(client, auth_headers)
    neighbour_headers = _register(client, "neighbour@example.com", "Neighbour", cid)
    neighbour_id = client.get("/users/me", headers=neighbour_headers).json()["id"]
    for extra in ({"booking_id": 99999}, {"skill_id": 99999}):
        res = client.post(
            "/messages",
            headers=auth_headers,
            json={"recipient_id": neighbour_id, "body": "Hi", **extra},
        )
        assert res.status_code == 404, (extra, res.text)


def test_message_cannot_attach_someone_elses_booking(client, auth_headers):
    cid, rid, borrower = _booked_resource(client, auth_headers)
    booking_id = client.get("/bookings", headers=borrower).json()["items"][0]["id"]
    third = _register(client, "third@example.com", "Third", cid)
    owner_id = client.get("/users/me", headers=auth_headers).json()["id"]
    res = client.post(
        "/messages",
        headers=third,
        json={"recipient_id": owner_id, "body": "About that booking", "booking_id": booking_id},
    )
    assert res.status_code == 403
    # The borrower may reference their own booking when writing to the owner
    res = client.post(
        "/messages",
        headers=borrower,
        json={"recipient_id": owner_id, "body": "Picking it up at 6", "booking_id": booking_id},
    )
    assert res.status_code == 201
    assert res.json()["booking_id"] == booking_id
