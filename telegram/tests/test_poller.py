"""Tests for tbi.poller — the session-less t.me/s/ realtime poller.

No network is used by these tests (the channel reader is injected,
or ``scrape.walk`` is monkeypatched). The one live-network check is
the manual dry-run in REPORT.md (one public channel, no writes).
"""

import json
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from tbi import poller, scrape  # noqa: E402
from tbi.scrape import FileMeta, Post  # noqa: E402


def _post(channel, pid, files=()):
    return Post(
        channel=channel, post_id=pid,
        url=f"https://t.me/{channel}/{pid}",
        text="caption", files=list(files),
    )


def _book_file(name="Some Book - Some Author.pdf", size="1.2 MB", size_bytes=1258291):
    return FileMeta(filename=name, size_text=size, size_bytes=size_bytes, kind="document")


class FakeClock:
    def __init__(self, times):
        self._times = iter(times)

    def __call__(self):
        return next(self._times)


def _fake_fetch_factory(pages):
    """pages: {channel: [Post newest-first]}. Honours min_id + limit
    the way scrape.walk does (posts newer than min_id, newest first)."""

    def fetch(channel, min_id, *, limit=50, delay=1.5):
        posts = [p for p in pages.get(channel, []) if min_id is None or p.post_id > min_id]
        if min_id is None:
            # Seed probe: the caller only takes the newest post.
            posts = posts[:1]
            return [], (posts[0].post_id if posts else None)
        posts = posts[:limit]
        books = []
        for p in posts:
            books.extend(poller.live_books_from_post(p, "channel"))
        newest = max((p.post_id for p in posts), default=None)
        return books, newest

    return fetch


# --- 429 detection ---------------------------------------------------------


def test_is_rate_limited_error():
    assert poller.is_rate_limited_error(RuntimeError("HTTP 429 for https://t.me/s/x"))
    assert poller.is_rate_limited_error(
        RuntimeError("Failed to fetch https://t.me/s/x after 4 attempts: HTTP 429")
    )
    assert not poller.is_rate_limited_error(RuntimeError("HTTP 500 for https://t.me/s/x"))
    assert not poller.is_rate_limited_error(ValueError("Channel 'x' has no public preview (HTTP 404)"))
    assert not poller.is_rate_limited_error(RuntimeError("boom"))


# --- realtime-alive stand-down ----------------------------------------------


def _scan(finished_seconds_ago=60, total=215, deadline=False, flood=False):
    finished = (datetime.now(timezone.utc) - timedelta(seconds=finished_seconds_ago)).isoformat()
    return {
        "finished_at": finished, "total_sources": total,
        "deadline_hit": deadline, "resolve_flood": flood,
    }


def test_realtime_alive_fresh_full_clean():
    alive, reason = poller.realtime_alive(_scan())
    assert alive is True
    assert "alive" in reason


def test_realtime_alive_stale():
    alive, _ = poller.realtime_alive(_scan(finished_seconds_ago=3600))
    assert alive is False


def test_realtime_alive_partial_or_degraded():
    assert poller.realtime_alive(_scan(total=43))[0] is False
    assert poller.realtime_alive(_scan(deadline=True))[0] is False
    assert poller.realtime_alive(_scan(flood=True))[0] is False
    assert poller.realtime_alive({})[0] is False
    assert poller.realtime_alive({"finished_at": "not-a-date"})[0] is False


# --- run_poll: detection, cursor, seed --------------------------------------


def test_run_poll_detects_new_books_and_advances_cursor_past_non_books():
    pages = {
        "chanA": [
            _post("chanA", 105, [_book_file()]),
            _post("chanA", 104),  # non-book post: cursor must still pass it
            _post("chanA", 103, [_book_file("Other Book.pdf")]),
            _post("chanA", 102),
        ],
        "chanB": [_post("chanB", 50)],
    }
    result = poller.run_poll(
        ["chanA", "chanB"], {"chanA": 102, "chanB": 49},
        fetch=_fake_fetch_factory(pages), deadline_s=None,
    )
    assert [b["post_id"] for b in result.books] == [105, 103]
    assert result.cursor == {"chanA": 105, "chanB": 50}
    assert result.failed == [] and result.rate_limited == []
    assert result.sources_checked == 2


def test_run_poll_seeds_unknown_channel_without_indexing():
    pages = {"newchan": [_post("newchan", 77, [_book_file()]), _post("newchan", 76)]}
    result = poller.run_poll(
        ["newchan"], {}, fetch=_fake_fetch_factory(pages), deadline_s=None,
    )
    assert result.books == []  # seeded: indexed nothing
    assert result.cursor == {"newchan": 77}


def test_run_poll_failure_keeps_cursor_and_continues():
    def fetch(channel, min_id, *, limit=50, delay=1.5):
        if channel == "bad":
            raise ValueError("Channel 'bad' has no public preview (HTTP 404)")
        return _fake_fetch_factory({"good": [_post("good", 11, [_book_file()])]})(
            channel, min_id, limit=limit, delay=delay
        )

    result = poller.run_poll(
        ["bad", "good"], {"bad": 5, "good": 10},
        fetch=fetch, deadline_s=None,
    )
    assert result.failed == ["bad"]
    assert result.cursor == {"bad": 5, "good": 11}  # bad kept, good advanced
    assert len(result.books) == 1


def test_run_poll_three_consecutive_429s_abort_and_keep_cursors():
    def fetch(channel, min_id, *, limit=50, delay=1.5):
        raise RuntimeError(f"Failed to fetch https://t.me/s/{channel} after 4 attempts: HTTP 429")

    result = poller.run_poll(
        ["a", "b", "c", "d"], {"a": 1, "b": 2, "c": 3, "d": 4},
        fetch=fetch, deadline_s=None,
    )
    assert result.rate_limited == ["a", "b", "c"]  # d never attempted
    assert result.rate_limited_abort is True
    assert result.sources_checked == 3
    assert result.cursor == {"a": 1, "b": 2, "c": 3, "d": 4}
    assert result.books == []


def test_run_poll_single_429_does_not_abort():
    calls = []

    def fetch(channel, min_id, *, limit=50, delay=1.5):
        calls.append(channel)
        if channel == "flaky":
            raise RuntimeError("HTTP 429 for https://t.me/s/flaky")
        return [], 9

    result = poller.run_poll(
        ["flaky", "ok"], {"flaky": 1, "ok": 8},
        fetch=fetch, deadline_s=None,
    )
    assert result.rate_limited == ["flaky"]
    assert result.rate_limited_abort is False
    assert calls == ["flaky", "ok"]
    assert result.cursor["ok"] == 9


def test_run_poll_deadline_stops_and_returns_partials():
    pages = {"c1": [_post("c1", 5, [_book_file()])], "c2": [_post("c2", 6, [_book_file()])]}
    # clock: start=0, then 0 (before c1), then 999 (before c2) -> deadline 10 hit.
    clock = FakeClock([0, 0, 999])
    result = poller.run_poll(
        ["c1", "c2"], {"c1": 4, "c2": 5},
        fetch=_fake_fetch_factory(pages), deadline_s=10, clock=clock,
    )
    assert result.deadline_hit is True
    assert result.sources_checked == 1
    assert len(result.books) == 1  # c1's book kept
    assert result.cursor["c1"] == 5


def test_run_poll_limit_caps_posts_per_channel():
    pages = {"busy": [_post("busy", i, [_book_file(f"Book {i}.pdf")]) for i in range(110, 100, -1)]}
    result = poller.run_poll(
        ["busy"], {"busy": 100},
        fetch=_fake_fetch_factory(pages), limit=3, deadline_s=None,
    )
    assert [b["post_id"] for b in result.books] == [110, 109, 108]
    assert result.cursor["busy"] == 110


# --- fetch_channel (monkeypatched walk) -------------------------------------


def test_fetch_channel_newest_covers_non_book_posts(monkeypatch):
    posts = [_post("c", 30, [_book_file()]), _post("c", 29), _post("c", 28)]

    def fake_walk(channel, *, limit=None, min_id=None, start_before=None, delay=1.5):
        out = [p for p in posts if min_id is None or p.post_id > min_id]
        return iter(out[:limit] if limit else out)

    monkeypatch.setattr(scrape, "walk", fake_walk)
    books, newest = poller.fetch_channel("c", 28)
    assert [b["post_id"] for b in books] == [30]
    assert newest == 30  # newest over ALL posts, not just book posts


def test_fetch_channel_seed_returns_no_books(monkeypatch):
    posts = [_post("c", 30, [_book_file()])]

    def fake_walk(channel, *, limit=None, min_id=None, start_before=None, delay=1.5):
        return iter(posts[:limit] if limit else posts)

    monkeypatch.setattr(scrape, "walk", fake_walk)
    books, newest = poller.fetch_channel("c", None)
    assert books == [] and newest == 30


# --- seed_cursor_from_db ----------------------------------------------------


class _StubStore:
    def __init__(self, rows):
        self._rows = rows

    def get_source(self, name):
        return self._rows.get(name)


def test_seed_cursor_from_db():
    store = _StubStore({
        "a": {"newest_post_id": 42},
        "b": {"newest_post_id": 0},   # falsy -> omitted
        "c": None,                    # absent -> omitted
    })
    assert poller.seed_cursor_from_db(store, ["a", "b", "c", "d"]) == {"a": 42}


# --- push_batch (fake DO store) ---------------------------------------------


class FakeLiveStore:
    """Dict-backed LiveStateStore with put_batch recording."""

    def __init__(self):
        self.data = {}
        self.batches = []

    def get(self, key):
        return self.data.get(key)

    def put(self, key, value):
        self.data[key] = value

    def put_batch(self, batch):
        self.batches.append(batch)
        self.data["live:additions"] = json.dumps(batch["additions"], ensure_ascii=False)
        self.data["live:cursor"] = json.dumps(batch["cursor"], ensure_ascii=False)


def _live_book(source, pid, title="T"):
    return {
        "id": f"{source}:{pid}:pdf", "title": title, "author": "",
        "source": source, "kind": "channel", "format": "PDF",
        "filename": "T.pdf", "size_text": None, "size_bytes": None,
        "url": f"https://t.me/{source}/{pid}", "post_id": pid,
        "date": "2026-11-29T00:00:00+00:00", "added_at": "2026-11-29T00:00:00+00:00",
        "dedupe_key": f"t|{pid}",
    }


def test_push_batch_merges_and_writes_merged_cursor():
    store = FakeLiveStore()
    books = [_live_book("chanA", 105), _live_book("chanA", 104)]
    label, merged, dropped, pending = poller.push_batch(
        store, books, {"chanA": 105, "groupX": 77}, "run-1",
        stats={"books_added": 2}, pending_outbox=[],
    )
    assert label == "atomic"
    assert len(merged) == 2
    assert dropped == []
    assert pending == []
    batch = store.batches[0]
    assert batch["cursor"] == {"chanA": 105, "groupX": 77}  # group entry SURVIVES
    assert batch["scan_run_id"] == "run-1"


def test_push_batch_cap_dropped_old_books_are_not_re_enqueued():
    store = FakeLiveStore()
    # Pre-fill the live window to the 500 cap with old books.
    old = [_live_book("old", i) for i in range(500)]
    store.data["live:additions"] = json.dumps(
        {"since": "2026-11-29T00:00:00+00:00", "books": old}, ensure_ascii=False
    )
    new = [_live_book("chanA", 999)]
    _, merged, dropped, pending = poller.push_batch(
        store, new, {"chanA": 999}, "run-2", stats={}, pending_outbox=[],
    )
    assert len(merged) == 500
    # Fresh books prepend, so the cap drops the TAIL of the old
    # newest-first list (old:499), not its head.
    assert [d["id"] for d in dropped] == ["old:499:pdf"]  # tail pushed out
    # The dropped book is an OLD book (its post id is already <= the
    # cursor), so it is NOT re-enqueued: replay_outbox would drop it
    # as "covered" anyway. This mirrors live_sync._push_batch
    # exactly. The loss window is bounded by the importer cadence:
    # a book only vanishes from the live window if 500 newer books
    # arrive before the next incremental run reads it (>48k/day at
    # the 15-min cadence vs ~250/day actual) — see REPORT.md.
    assert pending == []


def test_push_batch_cap_dropped_new_books_go_to_outbox():
    store = FakeLiveStore()
    new = [_live_book("chanA", i) for i in range(501)]
    _, merged, dropped, pending = poller.push_batch(
        store, new, {"chanA": 500}, "run-3", stats={}, pending_outbox=[],
    )
    assert len(merged) == 500
    assert [d["id"] for d in dropped] == ["chanA:500:pdf"]
    assert len(pending) == 1 and pending[0]["book"]["id"] == "chanA:500:pdf"


# --- no Telethon in the import chain ----------------------------------------


def test_poller_imports_without_telethon(tmp_path):
    """The poller must stay importable with only bs4 + yaml: run a
    fresh interpreter, import tbi.poller, and assert Telethon was
    never loaded (live_sync pulls it in via api_history)."""
    code = (
        "import sys; sys.path.insert(0, %r); "
        "import tbi.poller; "
        "assert 'telethon' not in sys.modules, 'telethon loaded!'; "
        "print('no-telethon OK')" % str(Path(__file__).resolve().parent.parent)
    )
    out = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True, text=True, timeout=60,
    )
    assert out.returncode == 0, out.stderr[-2000:]
    assert "no-telethon OK" in out.stdout


# --- session-degraded marker + flow share (2026-12-15) --------------------

def test_degraded_stats_from_full_scan():
    prev = {"total_sources": 216, "finished_at": "2026-12-15T08:00:00+00:00"}
    s = poller.degraded_stats(prev, "stale")
    assert s["session_degraded"] is True
    assert s["last_full_scan_at"] == "2026-12-15T08:00:00+00:00"
    assert s["last_full_scan_sources"] == 216


def test_degraded_stats_carries_last_full_across_poller_runs():
    prev = {"total_sources": 44, "session_degraded": True,
            "last_full_scan_at": "2026-12-15T08:00:00+00:00",
            "last_full_scan_sources": 216}
    s = poller.degraded_stats(prev, "partial")
    assert s["session_degraded"] is True
    assert s["last_full_scan_at"] == "2026-12-15T08:00:00+00:00"


def test_degraded_stats_forced_run_is_not_an_outage():
    prev = {"total_sources": 216, "finished_at": "2026-12-15T08:00:00+00:00"}
    s = poller.degraded_stats(prev, "", forced=True)
    assert s["session_degraded"] is False
    assert s["realtime_stale_reason"] == ""


def test_books_by_kind():
    books = [{"kind": "group"}, {"kind": "group"}, {"kind": "channel"}, {}]
    assert poller.books_by_kind(books) == {"group": 2, "channel": 1, "unknown": 1}
