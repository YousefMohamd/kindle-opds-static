"""Live additions (real-time sync) — Durable Object layer.

A new book posted in any channel/group must be visible in the bot's
/resources counts and in search within ~1 minute. The durable catalog
(the static site) only changes when a sync publishes (daily 03:00 UTC),
so new books are ALSO written here, to the bot Worker's Durable
Object, the moment they are indexed — by the Telethon listener
(``tbi.listener``) or by the frequent new-only check
(``tbi.live_sync``).

KV key ``live:additions`` (JSON)::

    {
      "since": "<ISO UTC of the last daily publish>",
      "books": [ LiveBook, ... ]   # newest first, capped at 500
    }

A LiveBook is one book file (metadata only — never the file bytes)::

    {
      "id": "<source>:<post_id>:<ext>",   # unique per file
      "title": str, "author": str,        # "" when unknown
      "source": "<handle>", "kind": "channel" | "group",
      "format": "PDF",                    # ext, upper-case
      "filename": str,
      "size_text": "12.3 MB" | null, "size_bytes": 12345678 | null,
      "url": "https://t.me/<handle>/<post_id>",
      "post_id": 123, "date": "<ISO>" | null,
      "added_at": "<ISO UTC when indexed>",
      "dedupe_key": str
    }

Why the DO and not a git commit + Pages deploy: a Pages deploy takes
~1-2 minutes, which already breaks the 1-minute goal, and committing
every few minutes would flood the repo. A DO write is ~100 ms and the
bot reads its own DO on every /resources call, so a new book is
visible the moment it is written. The daily sync (03:00 UTC) merges
these books into the durable static catalog and then resets this key
(see ``reset_live``) — so the key always holds "books added since the
last daily publish" and the bot never double-counts them.

History: before v4.8.57 the two keys (``live:additions``,
``live:cursor``) lived in Cloudflare KV. KV's free tier allows only
1,000 writes/day/account, and the realtime runs exhausted it daily —
runs #382 and later all failed with KV HTTP 429 — so the keys moved
to the bot's Durable Object (100,000 rows written/day) through its
``/api/live-state`` endpoint (``LiveStateClient`` below). The website
reads the same keys through public GET ``/api/live-state``.

The bot (rlibook-bot-worker) reads this key from its Durable Object
with ``store.getLiveAdditions`` and adds ``totals`` to the published
manifest numbers in /resources; the Telegram search endpoint reads
``books`` to include them in search results. The exact contract is
documented in ``rlibook-realtime-sync/DESIGN.md``.
"""

from __future__ import annotations

import http.client
import json
import os
import random
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Any, Optional, Protocol

from .books import BOOK_EXTS, dedupe_key, parse_title_author
from .scrape import FileMeta, Post

LIVE_KEY = "live:additions"
LIVE_CURSOR_KEY = "live:cursor"
# Last-scan record (v4.8.63): written ONLY by the atomic batch PUT
# (PUT /api/live-state/batch), read by the bot's GET /health. It is
# never written through the single-key PUT — the endpoint rejects it
# there, so a scan record can only ever land next to the scan it
# describes.
LIVE_LAST_SCAN_KEY = "live:last_scan"
# Outbox + lease keys (sync-fix v2, 2026-11-24) — see tbi.outbox and
# tbi.session_guard. They need the companion Worker patch
# (bot-companion/) before the DO accepts them: until it is deployed
# the single-key PUT answers 400 for these keys (the client surfaces
# that, live_sync falls back to the repo-file outbox + workflow
# guards), and the batch PUT silently ignores the extra fields.
# The Python side is written against the NEW contract either way,
# so no second code change is needed when the Worker lands.
LIVE_OUTBOX_KEY = "live:outbox"
LIVE_LEASE_KEY = "live:lease"
# Batch payload ceiling (v4.8.63): the endpoint caps bodies at
# 2 MB; stay under it. A merged additions doc is capped at 500
# books (~300 KB worst case), so the batch fits with wide margin —
# the fallback below is purely defensive.
LIVE_BATCH_MAX_BYTES = 1_900_000
MAX_LIVE_BOOKS = 500


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def live_book_id(source: str, post_id: int, ext: str) -> str:
    """Unique id for one book file (source + post + format)."""
    return f"{source}:{post_id}:{ext.lower()}"


def live_book_from_file(
    post: Post, f: FileMeta, kind: str, *, added_at: Optional[str] = None
) -> Optional[dict[str, Any]]:
    """One FileMeta -> a LiveBook dict, or None when it is not a book.

    Uses the exact same title/author parsing as the durable indexer
    (``_book_file_dict`` in ``tbi.cli``), so a live book and a
    backfilled book for the same file are identical.
    """
    ext = (f.ext or "").lower()
    if ext not in BOOK_EXTS:
        return None
    title, author = parse_title_author(f.filename, post.text or "")
    return {
        "id": live_book_id(post.channel, post.post_id, ext),
        "title": title,
        "author": author,
        "source": post.channel,
        "kind": kind,
        "format": ext.upper(),
        "filename": f.filename,
        "size_text": f.size_text,
        "size_bytes": f.size_bytes,
        "url": post.url,
        "post_id": post.post_id,
        "date": post.date,
        "added_at": added_at or _now_iso(),
        "dedupe_key": dedupe_key(title, author, f.size_bytes),
    }


def live_books_from_post(post: Post, kind: str) -> list[dict[str, Any]]:
    """All book files in one Post -> LiveBook dicts (newest file first)."""
    out: list[dict[str, Any]] = []
    for f in post.files or []:
        book = live_book_from_file(post, f, kind)
        if book is not None:
            out.append(book)
    return out


def live_totals(books: list[dict[str, Any]]) -> dict[str, int]:
    """Counts for a list of LiveBooks: distinct posts, files, books."""
    posts = {b["post_id"] for b in books}
    # A "book" here is a distinct title+author+size (the catalog's
    # distinct-book definition); files are the individual book files.
    keys = {b.get("dedupe_key") or b["id"] for b in books}
    return {"posts": len(posts), "files": len(books), "books": len(keys)}


def empty_live() -> dict[str, Any]:
    return {"since": _now_iso(), "books": []}


def merge_live_books(
    existing: list[dict[str, Any]],
    new: list[dict[str, Any]],
    *,
    max_books: int = MAX_LIVE_BOOKS,
) -> list[dict[str, Any]]:
    """Merge new LiveBooks into the existing list.

    Pure function (no network) so it is unit-testable. New books go
    first (newest first); a book already present (same ``id``) is NOT
    duplicated — the existing entry is kept. The list is capped at
    ``max_books`` (oldest dropped). Returns the merged list.

    NOTE (sync-fix v2): the cap is a LOSSY window — books dropped
    here vanish from the bot's live view until the daily sync
    publishes them (up to 24 h later). The cap stays for the
    bot-facing window (the bot reads this one key), but the LOSS is
    now closed by the outbox (tbi.outbox): every book is ALSO
    enqueued with a sequence number, and the cursor-based
    pagination in tbi.outbox.paginate_books walks the outbox
    gap-free. Use merge_live_books_with_dropped when you need to
    know what the cap dropped, so the caller can enqueue exactly
    those books.
    """
    merged, _ = merge_live_books_with_dropped(existing, new, max_books=max_books)
    return merged


def merge_live_books_with_dropped(
    existing: list[dict[str, Any]],
    new: list[dict[str, Any]],
    *,
    max_books: int = MAX_LIVE_BOOKS,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Like merge_live_books, but also returns the books the cap
    dropped (oldest first out). The caller enqueues the dropped
    books into the outbox — that is what turns the lossy 500-window
    into a lossless pipeline."""
    seen = {b["id"] for b in existing}
    merged = list(existing)
    fresh: list[dict[str, Any]] = []
    for b in new:
        if b["id"] not in seen:
            seen.add(b["id"])
            fresh.append(b)
    # Newest first: fresh books first, then the existing list.
    merged = fresh + merged
    return merged[:max_books], merged[max_books:]


def assign_seq(books: list[dict[str, Any]], start: int) -> list[dict[str, Any]]:
    """Assign monotonic sequence numbers to ``books`` (in list
    order), starting at ``start``. The caller derives ``start``
    from the outbox's highest seq + 1 (tbi.outbox.next_seq), so
    numbers never repeat across runs. Returns new dicts (the
    inputs are not mutated). A book that already carries a seq
    keeps it — replayed outbox books are never re-numbered."""
    out: list[dict[str, Any]] = []
    seq = int(start)
    for book in books:
        copy = dict(book)
        if not copy.get("seq"):
            copy["seq"] = seq
            seq += 1
        out.append(copy)
    return out


def parse_live(data: Any) -> dict[str, Any]:
    """Parse a stored live-additions value; returns ``empty_live()`` when
    the value is missing, malformed, or has the wrong shape."""
    if not isinstance(data, dict):
        return empty_live()
    books = data.get("books")
    if not isinstance(books, list):
        return empty_live()
    clean = [b for b in books if isinstance(b, dict) and b.get("id")]
    since = data.get("since")
    return {
        "since": since if isinstance(since, str) else _now_iso(),
        "books": clean[:MAX_LIVE_BOOKS],
    }


class LiveStateStore(Protocol):
    """Anything ``read_live`` / ``append_live_books`` / ``read_cursor``
    / ``write_cursor`` / ``reset_live`` can read from and write to:
    the real ``LiveStateClient`` (bot Worker -> Durable Object) or a
    test double with the same two methods."""

    def get(self, key: str) -> Optional[str]: ...
    def put(self, key: str, value: str) -> None: ...


class SessionLeaseEndpointMissing(Exception):
    """POST /api/session-lease answered 404: the bot Worker
    predates the atomic-lease endpoint (radical fix,
    2026-11-28). The session guard falls back to the legacy
    GET+PUT lease with a loud warning — an older Worker must
    never fail a run."""


class LiveStateClient:
    """Client for the bot Worker's live-state endpoint (v4.8.57).

    The two live keys (``live:additions``, ``live:cursor``) live in
    the bot's Durable Object, reached through GET/PUT
    ``/api/live-state?key=<key>`` on the bot Worker. GET is public
    read-only; PUT needs ``Authorization: Bearer <LIVE_SYNC_TOKEN>``
    (the Worker secret — the same value as the GitHub Actions
    secret ``LIVE_SYNC_TOKEN`` on kindle-opds-static).

    Configuration comes from the environment (never in the repo):
    ``LIVE_SYNC_TOKEN`` and optionally ``RLIBOOK_BOT_URL``
    (default https://rlibook-bot.mohamedyou1357.workers.dev).
    Raises ``RuntimeError`` when the token is missing; a missing key
    reads as ``None`` (not an error).
    """

    DEFAULT_BOT_URL = "https://rlibook-bot.mohamedyou1357.workers.dev"

    def __init__(
        self,
        token: Optional[str] = None,
        bot_url: Optional[str] = None,
    ) -> None:
        self.token = token or os.environ.get("LIVE_SYNC_TOKEN", "")
        self.bot_url = (
            bot_url
            or os.environ.get("RLIBOOK_BOT_URL", "")
            or self.DEFAULT_BOT_URL
        ).rstrip("/")
        if not self.token:
            raise RuntimeError(
                "Live-state token missing: set LIVE_SYNC_TOKEN "
                "(GitHub Actions secret / host env var — the same "
                "value as the bot Worker's LIVE_SYNC_TOKEN secret)."
            )
        # Circuit breaker (v4.8.63): consecutive failed requests.
        # At _BREAKER_TRIP the client fails fast instead of
        # hammering a dead endpoint; any success resets it.
        self._failures = 0

    def _url(self, key: str) -> str:
        from urllib.parse import urlencode

        return f"{self.bot_url}/api/live-state?{urlencode({'key': key})}"

    def _batch_url(self) -> str:
        return f"{self.bot_url}/api/live-state/batch"

    # Cloudflare intermittently drops python-urllib connections to the
    # Worker route (RemoteDisconnected / IncompleteRead — measured 3/10
    # ok from one host even with the right UA, while curl is 10/10).
    # Retry transient failures; PUT is idempotent (same key + value).
    _RETRYABLE_STATUS = (429, 500, 502, 503, 504)
    # Per-operation profiles (v4.8.63, #632 fix): the fatal error
    # was the final cursor PUT timing out on READ (a bare
    # TimeoutError after 30 s) — the old code caught only
    # HTTPError/URLError, so the retry never fired and the run
    # died on its last write, after a ~50-minute flood. Cursor
    # writes are small and cheap: short timeout, more tries. Bulk
    # writes are large: long timeout, fewer tries. Reads keep the
    # old 30 s / 4 tries.
    _GET_PROFILE = (30, 4)
    _BULK_PUT_PROFILE = (30, 3)
    _CURSOR_PUT_PROFILE = (15, 5)
    # Full jitter (v4.8.63): sleep uniform(0, base * 2**attempt),
    # capped — desynchronises retries after a shared outage.
    _BACKOFF_BASE_S = 1.0
    _BACKOFF_CAP_S = 30.0
    # Circuit breaker: fail fast after this many consecutive
    # failed requests (v4.8.63).
    _BREAKER_TRIP = 3

    def _profile(self, method: str, key: str) -> tuple[int, int]:
        if method == "GET":
            return self._GET_PROFILE
        if key == LIVE_CURSOR_KEY:
            return self._CURSOR_PUT_PROFILE
        return self._BULK_PUT_PROFILE

    def _sleep_jitter(self, attempt: int) -> None:
        cap = min(self._BACKOFF_CAP_S, self._BACKOFF_BASE_S * (2**attempt))
        time.sleep(random.uniform(0, cap))

    def _request(self, method: str, key: str, body: Optional[bytes] = None):
        timeout, max_attempts = self._profile(method, key)
        return self._request_url(
            method,
            self._url(key),
            body,
            timeout,
            max_attempts,
            label=f"{method} {key}",
        )

    def _request_batch(self, body: bytes):
        timeout, max_attempts = self._BULK_PUT_PROFILE
        return self._request_url(
            "PUT",
            self._batch_url(),
            body,
            timeout,
            max_attempts,
            label="PUT live:batch",
        )

    def _request_url(
        self,
        method: str,
        url: str,
        body: Optional[bytes],
        timeout: int,
        max_attempts: int,
        *,
        label: str,
    ):
        if self._failures >= self._BREAKER_TRIP:
            raise RuntimeError(
                f"live-state {label}: circuit breaker open "
                f"({self._failures} consecutive failures) — refusing "
                "to call a dead endpoint"
            )
        req = urllib.request.Request(
            url,
            data=body,
            method=method,
            headers={
                # Cloudflare 1010 blocks python-urllib's default
                # User-Agent on the Worker route (run #491 proved it);
                # same UA the bot already uses everywhere else.
                "User-Agent": "RliBook/1.0 (+https://rlibook.tech)",
                "Accept": "*/*",
                "Authorization": f"Bearer {self.token}",
                "Content-Type": "application/json",
            },
        )
        for attempt in range(max_attempts):
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    self._failures = 0
                    return resp.status, resp.read()
            except urllib.error.HTTPError as exc:
                status, payload = exc.code, exc.read()
                retryable = (
                    status in self._RETRYABLE_STATUS
                    or (status == 403 and b"1010" in payload)
                )
                if not retryable:
                    # Never retry a 4xx (401 wrong token, 400 bad
                    # body, 413 too large): retrying cannot fix it.
                    return status, payload
                if attempt == max_attempts - 1:
                    self._failures += 1
                    return status, payload
            except (
                TimeoutError,
                OSError,
                urllib.error.URLError,
                http.client.HTTPException,
            ) as exc:
                # #632: a read timeout raises a BARE TimeoutError
                # (socket.timeout), NOT URLError — the old code
                # caught only HTTPError/URLError, so the retry
                # never fired. OSError covers RemoteDisconnected /
                # reset connections; HTTPException covers
                # IncompleteRead during resp.read(). (URLError is
                # itself an OSError subclass — listed explicitly so
                # the intent survives a reader's skim.)
                if attempt == max_attempts - 1:
                    self._failures += 1
                    raise RuntimeError(
                        f"live-state {label}: {exc!r} "
                        f"after {max_attempts} attempts"
                    ) from exc
            if attempt < max_attempts - 1:
                self._sleep_jitter(attempt)
        raise RuntimeError(f"live-state {label}: unreachable")

    def get(self, key: str) -> Optional[str]:
        """Read a key; None when the key does not exist (404)."""
        status, body = self._request("GET", key)
        if status == 404:
            return None
        if status != 200:
            raise RuntimeError(
                f"live-state GET {key}: HTTP {status}: {body[:200]!r}"
            )
        return body.decode("utf-8")

    def put(self, key: str, value: str) -> None:
        """Write a key (overwrites). Raises on failure."""
        status, body = self._request("PUT", key, body=value.encode("utf-8"))
        if status != 200:
            raise RuntimeError(
                f"live-state PUT {key}: HTTP {status}: {body[:200]!r}"
            )

    def put_batch(self, batch: dict[str, Any]) -> None:
        """Atomic batch PUT (v4.8.63): additions + cursor (+ scan
        record) in ONE DO transaction. Raises on failure."""
        body = json.dumps(batch, ensure_ascii=False).encode("utf-8")
        status, payload = self._request_batch(body)
        if status != 200:
            raise RuntimeError(
                f"live-state PUT live:batch: HTTP {status}: {payload[:200]!r}"
            )

    def get_lease(self) -> Optional[str]:
        """Read the live:lease key (sync-fix v2, session guard).

        Returns the raw JSON (or None when absent). Raises
        RuntimeError on a 400 — the Worker answers 400 for this
        key until the companion patch lands — so the caller can
        tell "lease unavailable" apart from "no lease held"."""
        return self.get(LIVE_LEASE_KEY)

    def put_lease(self, value: str) -> None:
        """Write the live:lease key (sync-fix v2). Raises on
        failure, including the Worker's 400 while the companion
        patch is not deployed yet."""
        self.put(LIVE_LEASE_KEY, value)

    # --- Atomic session lease (radical fix, 2026-11-28) ----------
    # POST /api/session-lease: acquire / renew / release in ONE
    # Durable Object transaction each. The old GET-then-PUT
    # lease had a TOCTOU hole — two runners reading an empty
    # lease at the same instant both wrote, Telegram saw two
    # live sessions on one auth key and revoked it
    # (AuthKeyDuplicatedError, third death 2026-11-27). The
    # atomic endpoint closes that hole; when it answers 404
    # (an older Worker) the guard falls back to the legacy
    # lease with a loud warning — deploy order is safe either
    # way.
    _LEASE_PROFILE = (15, 3)

    def _lease_url(self) -> str:
        return f"{self.bot_url}/api/session-lease"

    def _lease_request(self, action: str, run_id: str,
                       holder: Optional[str] = None,
                       ttl_seconds: int = 900) -> tuple[int, bytes]:
        payload = {"action": action, "run_id": run_id}
        if holder is not None:
            payload["holder"] = holder
        if ttl_seconds is not None:
            payload["ttl_seconds"] = ttl_seconds
        timeout, max_attempts = self._LEASE_PROFILE
        status, body = self._request_url(
            "POST",
            self._lease_url(),
            json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            timeout,
            max_attempts,
            label=f"POST session-lease {action}",
        )
        if status == 404:
            raise SessionLeaseEndpointMissing(
                "POST /api/session-lease answered 404 — the bot "
                "Worker predates the atomic-lease endpoint "
                "(radical fix, 2026-11-28). Falling back to the "
                "legacy GET+PUT lease."
            )
        return status, body

    def acquire_session_lease(self, holder: str, run_id: str,
                              ttl_seconds: int = 900) -> dict[str, Any]:
        """Atomically acquire the session lease. Returns the
        endpoint's JSON: {ok, acquired, lease, atomic} — acquired
        False (HTTP 409) when a live lease is held by another
        run, with the current lease in the payload. Raises
        SessionLeaseEndpointMissing on 404, RuntimeError on any
        other non-200."""
        status, body = self._lease_request(
            "acquire", run_id, holder=holder, ttl_seconds=ttl_seconds
        )
        if status in (200, 409):
            try:
                data = json.loads(body.decode("utf-8"))
            except ValueError:
                raise RuntimeError(
                    "session-lease acquire: unparsable response: "
                    f"{body[:200]!r}"
                ) from None
            if not isinstance(data, dict):
                raise RuntimeError(
                    "session-lease acquire: unexpected response: "
                    f"{body[:200]!r}"
                )
            return data
        raise RuntimeError(
            f"session-lease acquire: HTTP {status}: {body[:200]!r}"
        )

    def renew_session_lease(self, run_id: str,
                            ttl_seconds: int = 900) -> dict[str, Any]:
        """Atomically extend the lease (heartbeat), only when it
        is held by this run_id. Returns {ok, renewed, lease,
        atomic} — renewed False when the lease is held by
        another run (or absent). Raises
        SessionLeaseEndpointMissing on 404, RuntimeError on any
        other non-200."""
        status, body = self._lease_request(
            "renew", run_id, ttl_seconds=ttl_seconds
        )
        if status == 200:
            try:
                data = json.loads(body.decode("utf-8"))
            except ValueError:
                raise RuntimeError(
                    "session-lease renew: unparsable response: "
                    f"{body[:200]!r}"
                ) from None
            if not isinstance(data, dict):
                raise RuntimeError(
                    "session-lease renew: unexpected response: "
                    f"{body[:200]!r}"
                )
            return data
        raise RuntimeError(
            f"session-lease renew: HTTP {status}: {body[:200]!r}"
        )

    def release_session_lease(self, run_id: str) -> dict[str, Any]:
        """Atomically release the lease, only when it is held by
        this run_id. Returns {ok, released, atomic} — released
        False when the lease is held by another run (or absent).
        Raises SessionLeaseEndpointMissing on 404, RuntimeError
        on any other non-200."""
        status, body = self._lease_request("release", run_id)
        if status == 200:
            try:
                data = json.loads(body.decode("utf-8"))
            except ValueError:
                raise RuntimeError(
                    "session-lease release: unparsable response: "
                    f"{body[:200]!r}"
                ) from None
            if not isinstance(data, dict):
                raise RuntimeError(
                    "session-lease release: unexpected response: "
                    f"{body[:200]!r}"
                )
            return data
        raise RuntimeError(
            f"session-lease release: HTTP {status}: {body[:200]!r}"
        )

    def get_outbox(self) -> Optional[str]:
        """Read the live:outbox key (sync-fix v2). Same 400
        semantics as get_lease before the companion patch."""
        return self.get(LIVE_OUTBOX_KEY)


def read_live(store: LiveStateStore) -> dict[str, Any]:
    """Read the live-additions value (empty when the key is absent)."""
    raw = store.get(LIVE_KEY)
    if raw is None:
        return empty_live()
    try:
        return parse_live(json.loads(raw))
    except ValueError:
        return empty_live()


def append_live_books(store: LiveStateStore, books: list[dict[str, Any]]) -> dict[str, Any]:
    """Append books to the live-additions key (dedupe + cap).

    Returns the stored value (with ``totals``). A no-op when ``books``
    is empty (no DO write). Raises on write failure so the caller can
    retry or log it — the durable daily sync is the fallback.
    """
    if not books:
        return read_live(store)
    current = read_live(store)
    merged = merge_live_books(current["books"], books)
    value = {
        "since": current.get("since") or _now_iso(),
        "books": merged,
        "totals": live_totals(merged),
    }
    store.put(LIVE_KEY, json.dumps(value, ensure_ascii=False))
    return value


def reset_live(store: LiveStateStore) -> None:
    """Clear the live-additions key (called by the daily sync AFTER it
    has published the durable catalog — the books are then in the
    static site, so the live window starts fresh and the bot never
    double-counts them)."""
    store.put(LIVE_KEY, json.dumps(empty_live(), ensure_ascii=False))


def read_cursor(store: LiveStateStore) -> dict[str, int]:
    """Read the live-sync cursor: {handle: newest post_id checked}."""
    raw = store.get(LIVE_CURSOR_KEY)
    if raw is None:
        return {}
    try:
        data = json.loads(raw)
    except ValueError:
        return {}
    if not isinstance(data, dict):
        return {}
    return {k: int(v) for k, v in data.items() if isinstance(v, int)}


def write_cursor(store: LiveStateStore, cursor: dict[str, int]) -> None:
    store.put(LIVE_CURSOR_KEY, json.dumps(cursor, ensure_ascii=False))


def read_outbox(store: LiveStateStore) -> list[dict[str, Any]]:
    """Read the live:outbox value (empty when the key is absent or
    malformed). The companion Worker patch is needed for the DO
    copy; before it lands this returns [] and the repo-file copy
    (tbi.outbox.load_outbox_file) is the outbox."""
    from .outbox import parse_outbox

    raw = store.get(LIVE_OUTBOX_KEY)
    if raw is None:
        return []
    try:
        return parse_outbox(json.loads(raw))
    except ValueError:
        return []


def put_live_batch(
    store: LiveStateStore,
    additions_value: dict[str, Any],
    cursor: dict[str, int],
    scan_run_id: str,
    stats: Optional[dict[str, Any]] = None,
    outbox: Optional[dict[str, Any]] = None,
) -> bool:
    """Write the merged additions + cursor (+ scan record) in ONE
    atomic batch PUT (v4.8.63) — the DO writes all three keys in
    one transaction, so a crash or timeout can never leave a new
    book list with an old cursor (the #632 mode: the additions
    PUT landed and the cursor PUT timed out).

    ``outbox`` (sync-fix v2): the outbox document
    (tbi.outbox.outbox_document) to write as ``live:outbox`` in
    the SAME transaction — the batch is the outbox's durable
    commit. The current Worker IGNORES unknown batch fields, so
    until the companion patch (bot-companion/) deploys, the
    outbox field is inert in the DO and the repo-file copy is the
    backstop; the Python side needs no change when the Worker
    lands.

    Returns True when the atomic batch landed, False when the
    fallback ran: an oversize payload (over LIVE_BATCH_MAX_BYTES)
    or a store without ``put_batch`` falls back to sequential
    PUTs, cursor last — the pre-4.8.63 behaviour. The last-scan
    record is NOT written on the fallback path (the single-key
    PUT rejects live:last_scan), so /health keeps reporting the
    previous scan's age until a batch lands. Raises on write
    failure, like the other writers — the caller retries next
    run from the old cursor (safe: whole-value upserts + dedupe).
    """
    batch = {
        "additions": additions_value,
        "cursor": cursor,
        "scan_run_id": scan_run_id,
        "stats": dict(stats or {}),
    }
    if outbox is not None:
        batch["outbox"] = outbox
    body = json.dumps(batch, ensure_ascii=False).encode("utf-8")
    put_batch = getattr(store, "put_batch", None)
    if put_batch is not None and len(body) <= LIVE_BATCH_MAX_BYTES:
        put_batch(batch)
        return True
    store.put(LIVE_KEY, json.dumps(additions_value, ensure_ascii=False))
    store.put(LIVE_CURSOR_KEY, json.dumps(cursor, ensure_ascii=False))
    return False
