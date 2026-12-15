"""X-Forwarded-For is honoured only from loopback and NG_TRUSTED_PROXIES peers."""

from types import SimpleNamespace

from app.config import settings
from app.middleware import rate_limit
from app.middleware.rate_limit import _client_ip


def _req(peer, xff=None):
    headers = {"x-forwarded-for": xff} if xff else {}
    return SimpleNamespace(client=SimpleNamespace(host=peer), headers=headers)


def test_spoofed_header_from_untrusted_peer_is_ignored(monkeypatch):
    monkeypatch.setattr(settings, "trusted_proxies", [])
    assert _client_ip(_req("203.0.113.9", "1.2.3.4")) == "203.0.113.9"
    # A private address is no longer trusted just for being private
    assert _client_ip(_req("172.18.0.5", "1.2.3.4")) == "172.18.0.5"


def test_header_from_loopback_is_used(monkeypatch):
    monkeypatch.setattr(settings, "trusted_proxies", [])
    assert _client_ip(_req("127.0.0.1", "1.2.3.4, 10.0.0.1")) == "1.2.3.4"


def test_header_from_listed_ip_or_cidr_is_used(monkeypatch):
    monkeypatch.setattr(settings, "trusted_proxies", ["198.51.100.7", "172.18.0.0/16"])
    assert _client_ip(_req("198.51.100.7", "1.2.3.4")) == "1.2.3.4"
    assert _client_ip(_req("172.18.4.2", "5.6.7.8")) == "5.6.7.8"
    assert _client_ip(_req("198.51.100.8", "1.2.3.4")) == "198.51.100.8"


def test_hostname_entry_resolved_and_unresolvable_ignored(monkeypatch):
    monkeypatch.setattr(settings, "trusted_proxies", ["frontend", "nope.invalid"])
    monkeypatch.setattr(rate_limit, "_resolved", {})

    def fake(name, port):
        if name == "frontend":
            return [(0, 0, 0, "", ("172.18.0.3", 0))]
        raise OSError("no such host")

    monkeypatch.setattr(rate_limit.socket, "getaddrinfo", fake)
    assert _client_ip(_req("172.18.0.3", "1.2.3.4")) == "1.2.3.4"
    assert _client_ip(_req("172.18.0.4", "1.2.3.4")) == "172.18.0.4"


def test_no_forwarded_header_returns_peer(monkeypatch):
    monkeypatch.setattr(settings, "trusted_proxies", [])
    assert _client_ip(_req("127.0.0.1")) == "127.0.0.1"
