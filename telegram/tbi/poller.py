"""Session-less realtime poller — public t.me/s/ preview only (RliBook).

The MTProto session (``tbi.live_sync``) has been revoked three times
(AuthKeyDuplicatedError, most recently 2026-11-27); every revocation
freezes the realtime path until the owner renews the session by QR.
This module is the session-less fallback: it polls the 43 public
channels in ``channels.yaml`` through the vendored preview scraper
(``tbi.scrape`` — stdlib urllib + BeautifulSoup, no Telegram account,
no session, no new secret) and writes new books to the SAME Durable
Object keys the MTProto path writes (``live:additions`` /
``live:cursor`` / ``live:last_scan`` via ``tbi.live.put_live_batch``),
so the bot's /resources and search see them on the same contract.
The D1/website leg is unchanged: the incremental importer
(``telegram-d1-incremental``) still owns ALL D1 writes, reading
``live:additions`` — this poller never touches D1, so there is no
second D1 writer and no id race.

Coverage (honest): channels ONLY — 43 of the 215 sources. Public
groups have no t.me/s/ preview (``scrape.classify``: ``no_preview``),
so the 172 groups stay dark until the MTProto session is renewed.
A poller run therefore covers ~20% of sources; what share of NEW
BOOKS that is was not measured — the groups' share is unknown, and
no claim is made here. When the session is alive, this poller
STANDS DOWN (see :func:`realtime_alive`): it reads
``live:last_scan`` and exits quietly when a full MTProto scan landed
recently, so the two writers never fight over the DO. ``--force``
overrides the stand-down (manual runs / tests).

Latency (arithmetic from MEASURED numbers, not a wish — see
``REPORT.md`` in the poller work dir for the full table; the live
dry-run measured a quiet 43-channel scan at 137 s with delay 0.2,
i.e. ~190-200 s at the production delay 1.5, with per-page fetches
of ~2-12 s from a datacenter IP):
  * Poll tick 10 min (dispatcher) + scan ~190-200 s for 43 channels
    (1 page each when nothing is new: 1.5 s polite delay + fetch)
    + one atomic DO batch PUT => a channel book is in the bot's
    live window **~7 min typically, ~14 min worst case**
    (posted just after a tick; a 429-abort run adds one tick).
  * Website/D1 search needs the incremental importer too: at its
    15-minute cadence the same book lands in D1 **~15-20 min
    typically, ~33 min worst case**. The <=10-15 min goal holds
    for the bot search; for the website search it holds NEITHER
    typically NOR worst-case — the importer cadence is the bound,
    and shortening it further buys minutes at 96 runs/day.

Accuracy limits (preview, stated plainly — same limits as the daily
sync, which scrapes the same preview):
  * Long filenames are TRUNCATED in the preview (``"American" ..``)
    — title/author parsed from a truncated filename can be
    incomplete or wrong; the MTProto path saw exact filenames.
  * No file download link exists in the preview — filename, size,
    type and permalink only (unchanged from the daily sync).
  * One page holds ~20 posts; a burst of >50 new posts in one
    channel between ticks is capped at ``--limit`` (default 50)
    and the remainder waits for the next tick (cursor only advances
    over scanned posts).
  * An EDITED post is invisible: once the cursor passes a post id,
    a later edit that adds a book file to it is never re-seen
    (same limitation as ``live_sync``'s ``min_id`` approach).
  * A channel that loses its preview (renamed, made private,
    preview disabled) fails every run with ``failed`` recorded and
    its cursor kept — it is retried next run, never skipped
    silently.

Throttling: t.me/s/ rate-limits datacenter IPs (HTTP 429).
``scrape.fetch_page`` already retries 429/5xx with exponential
backoff (up to ~21 s of sleeps per failing channel — NOTE: its
docstring says it honours Retry-After, the code does not read the
header; this poller does not rely on that claim). On top of that
this poller keeps a consecutive-429 counter: after
``--max-429-aborts`` (default 3) consecutive channels fail with
429 the scan STOPS, pushes its partial results, and exits 0
(a skip, not a failure — the next tick retries). A single
channel's 429 never aborts the run and never advances its cursor.

Secrets: exactly one — ``LIVE_SYNC_TOKEN`` (the bot Worker's
``/api/live-state`` shared secret, already configured for
``telegram-realtime``). No ``TELEGRAM_API_ID`` / ``TELEGRAM_API_HASH``
/ ``TELEGRAM_SESSION_STRING``, no new secret, no session file.

Usage (GitHub Actions — the ``telegram-poller`` workflow)::

    LIVE_SYNC_TOKEN=... python -m tbi.poller --config channels.yaml

``--dry-run`` scans with real network reads and prints what would
be indexed, writing nothing (no token needed). ``--cursor-json``
overrides the starting cursor (dry-run / test seam, e.g.
``'{"rwaiaty4": 55270}'`` — detects the ~25 newest posts as new
without writing). ``--force`` skips the realtime-alive stand-down.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional

from .config import load_config
from .live import (
    LiveStateClient,
    assign_seq,
    live_books_from_post,
    live_totals,
    merge_live_books_with_dropped,
    put_live_batch,
    read_cursor,
    read_live,
    read_outbox,
)
from .outbox import (
    enqueue,
    load_outbox_file,
    outbox_document,
    prune_outbox,
    replay_outbox,
    save_outbox_file,
)
from . import scrape
from .store import Store
from .trust import load_trust_map, sort_handles_by_trust, trust_file_for_config

log = logging.getLogger("tbi.poller")

# One preview page per channel when nothing is new (fetch_page
# sleeps `delay` before the request); 43 channels x (1.5 s + fetch)
# ~= 90-130 s per quiet run. Same polite delay as the daily sync.
SOURCE_DELAY_S = 1.5
# Cap per channel per run (same bound as live_sync.MAX_NEW_PER_SOURCE):
# a flood of new posts is still bounded, the remainder waits a tick.
MAX_NEW_PER_SOURCE = 50
# Run deadline: the job timeout is 10 min; 420 s leaves ~3 min for
# the final batch PUT + summary. Past it the scan stops and pushes
# its partial results (same pattern as live_sync.SCAN_DEADLINE_S).
SCAN_DEADLINE_S = 420
# Stand-down window: a full MTProto scan (215 sources) landing more
# recently than this means the session is alive and owns realtime —
# the poller exits quietly instead of racing it over the DO.
STAND_DOWN_SECONDS = 1500  # 25 min
# A full MTProto scan covers all 215 sources; a partial scan (deadline
# hit, flood) is NOT a healthy realtime — the poller still runs.
FULL_SCAN_SOURCES = 200
# After this many CONSECUTIVE channels fail with HTTP 429, stop the
# scan (t.me/s is throttling the runner IP) and push partials.
MAX_429_ABORTS = 3
DEFAULT_OUTBOX_FILE = "live-outbox.jsonl"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _scan_run_id() -> str:
    run = os.environ.get("GITHUB_RUN_ID") or "local"
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    return f"{run}-{stamp}"


def is_rate_limited_error(exc: BaseException) -> bool:
    """True when an exception is (or wraps) an HTTP 429.

    ``scrape.fetch_page`` raises ``RuntimeError("Failed to fetch ...
    after N attempts: RuntimeError('HTTP 429 ...')")``, so the status
    survives only as text — match on the literal "429". A post id or
    a size can never contain "429" in these paths (the string comes
    from the HTTP layer), so the match is safe here.
    """
    return "429" in str(exc)


def read_last_scan(store) -> dict[str, Any]:
    """The live:last_scan document ({} when absent/malformed)."""
    try:
        raw = store.get("live:last_scan")
    except Exception as exc:  # noqa: BLE001 - a dead DO read must not kill the run
        log.warning("could not read live:last_scan (%s)", exc)
        return {}
    if not raw:
        return {}
    try:
        data = json.loads(raw)
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def _parse_ts(value: Any) -> Optional[datetime]:
    if not isinstance(value, str) or not value:
        return None
    try:
        ts = datetime.fromisoformat(value)
    except ValueError:
        return None
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    return ts


def realtime_alive(
    last_scan: dict[str, Any],
    *,
    now: Optional[datetime] = None,
    stand_down_seconds: int = STAND_DOWN_SECONDS,
) -> tuple[bool, str]:
    """Is the MTProto realtime path alive right now?

    Alive = a scan finished within ``stand_down_seconds`` AND it
    covered a full source set (>=200 of 215) AND it did not stop
    early (no deadline hit, no resolve flood). Anything else —
    no scan record, a stale one, a partial one — means the session
    is dead or degraded and the poller must run. Returns
    (alive, reason) for the log/summary.
    """
    now = now or datetime.now(timezone.utc)
    finished = _parse_ts(last_scan.get("finished_at"))
    if finished is None:
        return False, "no live:last_scan record — realtime never ran or record unreadable"
    age = (now - finished).total_seconds()
    if age > stand_down_seconds:
        return False, f"last MTProto scan finished {age:.0f}s ago (> {stand_down_seconds}s) — realtime stale"
    total = last_scan.get("total_sources")
    if not isinstance(total, int) or total < FULL_SCAN_SOURCES:
        return False, f"last MTProto scan covered only {total} sources (partial) — realtime degraded"
    if last_scan.get("deadline_hit"):
        return False, "last MTProto scan hit its deadline (partial) — realtime degraded"
    if last_scan.get("resolve_flood"):
        return False, "last MTProto scan stopped on a resolve flood — realtime degraded"
    return True, f"last MTProto scan finished {age:.0f}s ago, {total} sources, clean — realtime alive"


def books_by_kind(books) -> dict[str, int]:
    """Flow-share measurement: new books this run by source kind.

    Recorded in every scan record (poller + live_sync) so the
    session-vs-poller dependence is measured continuously instead of
    guessed: on 2026-12-15 the live window held 497 group books vs
    3 channel books (~99.4% session-dependent)."""
    counts: dict[str, int] = {}
    for b in books:
        kind = str(b.get("kind") or "unknown")
        counts[kind] = counts.get(kind, 0) + 1
    return counts


def degraded_stats(prev_scan: dict[str, Any], reason: str,
                   forced: bool = False) -> dict[str, Any]:
    """Session-degraded marker for the poller's scan record.

    The poller keeping live:last_scan fresh otherwise MASKS a dead
    MTProto session: /health stays 200 and sync-death-watch (stale
    cursor + no realtime success) never fires. These fields make the
    outage explicit in the raw record and preserve when the last
    FULL scan landed, across consecutive poller runs. A --force run
    while realtime is alive is a test, not an outage: it must not
    raise the flag."""
    prev_total = prev_scan.get("total_sources")
    if isinstance(prev_total, int) and prev_total >= FULL_SCAN_SOURCES:
        last_full_at = prev_scan.get("finished_at")
        last_full_sources = prev_total
    else:
        last_full_at = prev_scan.get("last_full_scan_at")
        last_full_sources = prev_scan.get("last_full_scan_sources")
    return {
        "session_degraded": not forced,
        "realtime_stale_reason": "" if forced else reason,
        "last_full_scan_at": last_full_at,
        "last_full_scan_sources": last_full_sources,
    }


def seed_cursor_from_db(store: Store, handles) -> dict[str, int]:
    """Initial cursor from the committed index.db: {handle: newest}.

    Mirrors ``live_sync.seed_cursor_from_db`` (channels only).
    Sources absent from the DB are omitted — the caller seeds them
    from the live newest post instead (index nothing).
    """
    cursor: dict[str, int] = {}
    for handle in handles:
        try:
            row = store.get_source(handle)
        except Exception as exc:  # noqa: BLE001 - one bad row must not kill the seed
            log.warning("cursor seed: @%s lookup failed (%s)", handle, exc)
            continue
        if row is not None:
            newest = row["newest_post_id"]
            if newest:
                cursor[handle] = int(newest)
    return cursor


def fetch_channel(
    channel: str,
    min_id: Optional[int],
    *,
    limit: int = MAX_NEW_PER_SOURCE,
    delay: float = SOURCE_DELAY_S,
) -> tuple[list[dict[str, Any]], Optional[int]]:
    """New book posts in one channel since ``min_id`` (preview walk).

    Returns (books, newest_post_id). ``newest_post_id`` covers ALL
    posts seen (book or not) — the cursor must advance past
    non-book posts too, or every run re-fetches the same pages.
    ``min_id=None`` is the seed probe: fetch the newest post only
    and return no books (index nothing, like live_sync).
    """
    books: list[dict[str, Any]] = []
    newest: Optional[int] = None
    if min_id is None:
        for post in scrape.walk(channel, limit=1, delay=delay):
            newest = post.post_id
            break
        return books, newest
    for post in scrape.walk(channel, min_id=min_id, limit=limit, delay=delay):
        if newest is None or post.post_id > newest:
            newest = post.post_id
        books.extend(live_books_from_post(post, "channel"))
    return books, newest


class PollResult:
    """Everything one poll learned."""

    def __init__(self) -> None:
        self.books: list[dict[str, Any]] = []
        self.cursor: dict[str, int] = {}
        self.failed: list[str] = []
        self.rate_limited: list[str] = []
        self.rate_limited_abort: bool = False
        self.deadline_hit: bool = False
        self.sources_checked: int = 0


def run_poll(
    channels: list[str],
    cursor: dict[str, int],
    *,
    delay: float = SOURCE_DELAY_S,
    limit: int = MAX_NEW_PER_SOURCE,
    deadline_s: Optional[float] = SCAN_DEADLINE_S,
    max_429_aborts: int = MAX_429_ABORTS,
    clock=None,
    fetch: Optional[Callable[..., tuple[list[dict[str, Any]], Optional[int]]]] = None,
) -> PollResult:
    """Poll every channel for new posts (session-less).

    ``fetch`` is the injectable channel reader
    ``(channel, min_id, limit, delay) -> (books, newest)`` — the
    default is :func:`fetch_channel` (real preview walk); tests
    inject a fake. Failures are recorded per channel and never
    stop the run — EXCEPT consecutive HTTP 429s: after
    ``max_429_aborts`` consecutive channels fail rate-limited,
    the scan stops and returns its partial results (t.me/s is
    throttling the runner IP; hammering on only extends it).
    A channel's cursor advances ONLY when its scan completed
    without exception. ``deadline_s`` stops the scan the same way
    (partial results returned, ``deadline_hit`` set).
    """
    result = PollResult()
    result.cursor = dict(cursor)
    clock = clock or time.monotonic
    started = clock()
    fetch = fetch or (
        lambda ch, min_id, limit=limit, delay=delay: fetch_channel(
            ch, min_id, limit=limit, delay=delay
        )
    )
    consecutive_429 = 0
    for handle in channels:
        if deadline_s is not None and (clock() - started) > deadline_s:
            result.deadline_hit = True
            log.warning(
                "poll deadline (%.0fs) hit after %d/%d channels — "
                "pushing partial results",
                deadline_s, result.sources_checked, len(channels),
            )
            break
        result.sources_checked += 1
        min_id = result.cursor.get(handle)
        try:
            books, newest = fetch(handle, min_id, limit=limit, delay=delay)
            consecutive_429 = 0
            if newest is not None:
                result.cursor[handle] = newest
            if min_id is None:
                log.info("seeded cursor @%s at %s (indexed nothing)", handle, newest)
            elif books:
                log.info("@%s: %d new book(s)", handle, len(books))
                result.books.extend(books)
        except Exception as exc:  # noqa: BLE001 - per-channel failure must not kill the run
            if is_rate_limited_error(exc):
                result.rate_limited.append(handle)
                consecutive_429 += 1
                log.warning(
                    "@%s: rate-limited (HTTP 429) — cursor kept (%d/%d consecutive)",
                    handle, consecutive_429, max_429_aborts,
                )
                if consecutive_429 >= max_429_aborts:
                    result.rate_limited_abort = True
                    log.warning(
                        "stopping the poll: %d consecutive channels rate-limited",
                        consecutive_429,
                    )
                    break
            else:
                result.failed.append(handle)
                consecutive_429 = 0
                log.warning("@%s: poll failed (%s); cursor kept, retry next run", handle, exc)
    return result


def push_batch(store, books, cursor, scan_run_id, stats, pending_outbox):
    """Push one batch (final) and maintain the outbox.

    Mirrors ``live_sync._push_batch`` WITHOUT importing live_sync
    (which pulls Telethon in via api_history — this module must
    stay session-free and importable with only bs4 + yaml).
    Reads the current live additions, merges ``books`` (newest
    first, dedupe by id), assigns sequence numbers, and writes
    the atomic batch (additions + cursor + scan record + outbox
    document) in one DO transaction. Books the 500-cap drops that
    arrived in THIS run are ENQUEUED into the outbox (the lossless
    record for a failed push); a cap-dropped OLD book is not
    re-enqueued — its post id is already <= the cursor, so a replay
    would drop it as covered anyway (same rule as live_sync).
    Returns (batch_label, merged, dropped, updated_pending_outbox).
    Raises on write failure — the caller saves the outbox to the
    repo file instead.
    """
    current = read_live(store)
    merged, dropped = merge_live_books_with_dropped(current["books"], books)
    seq_start = 0
    if pending_outbox:
        seq_start = max(int(e.get("seq") or 0) for e in pending_outbox)
    numbered = assign_seq(books, seq_start + 1)
    landed_ids = {b.get("id") for b in merged}
    pending = prune_outbox(
        [e for e in pending_outbox
         if (e.get("book") or {}).get("id") not in landed_ids]
    )
    dropped_ids = {d.get("id") for d in dropped}
    dropped_numbered = [b for b in numbered if b.get("id") in dropped_ids]
    pending = enqueue(dropped_numbered, pending, scan_run_id)
    value = {
        "since": current.get("since") or _now_iso(),
        "books": merged,
        "totals": live_totals(merged),
    }
    atomic = put_live_batch(
        store, value, cursor, scan_run_id, stats=stats,
        outbox=outbox_document(pending),
    )
    return ("atomic" if atomic else "fallback-sequential"), merged, dropped, pending


def _write_summary(
    *,
    scan_run_id: str,
    books: int,
    failed: list[str],
    rate_limited: list[str],
    rate_limited_abort: bool,
    deadline_hit: bool,
    total_sources: int,
    batch: str,
    duration_s: float,
    outbox_pending: int = 0,
    stood_down: bool = False,
    stand_down_reason: str = "",
) -> None:
    """Per-run monitoring: a LIVE_POLLER_SUMMARY JSON line on
    stdout (always) + a markdown summary in $GITHUB_STEP_SUMMARY
    (under Actions). A run that "succeeds" while blind to a third
    of the channels (>30% failed + rate-limited) gets a
    flood-blind warning — it must not look green.
    """
    skipped = list(dict.fromkeys(list(failed) + list(rate_limited)))
    blind = len(skipped) / max(1, total_sources) > 0.30
    summary = {
        "scan_run_id": scan_run_id,
        "poller": "t.me/s session-less",
        "books": books,
        "failed": len(failed),
        "failed_handles": failed[:20],
        "rate_limited": len(rate_limited),
        "rate_limited_handles": list(rate_limited)[:20],
        "rate_limited_abort": rate_limited_abort,
        "deadline_hit": deadline_hit,
        "outbox_pending": outbox_pending,
        "total_sources": total_sources,
        "batch": batch,
        "duration_s": round(duration_s, 1),
        "stood_down": stood_down,
        "stand_down_reason": stand_down_reason,
        "blind": blind,
    }
    print(f"LIVE_POLLER_SUMMARY {json.dumps(summary, ensure_ascii=False)}", flush=True)
    if blind:
        print(
            f"::warning::poller blind: {len(skipped)}/{total_sources} "
            "channels skipped (>30%) — treat this run's coverage as partial",
            flush=True,
        )
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not path:
        return
    lines = [
        "## Session-less poller (t.me/s)",
        "",
        f"- Scan: `{scan_run_id}`",
        f"- New books: **{books}**",
        f"- Channels: {total_sources - len(skipped)}/{total_sources} checked"
        + (f" ({len(skipped)} skipped)" if skipped else ""),
        f"- Rate-limited abort: {'YES — partial results pushed' if rate_limited_abort else 'no'}",
        f"- Deadline hit: {'YES — partial results pushed' if deadline_hit else 'no'}",
        f"- Outbox pending: {outbox_pending}",
        f"- Batch write: {batch}",
        f"- Duration: {duration_s:.1f}s",
    ]
    if stood_down:
        lines.append(f"- Stood down: {stand_down_reason}")
    if blind:
        lines.append("")
        lines.append(
            "> ⚠️ **Blind:** more than 30% of channels were skipped — "
            "treat this run's coverage as partial."
        )
    if failed:
        lines.append("")
        lines.append("Failed channels: " + ", ".join("@" + h for h in failed[:20]))
    if rate_limited:
        lines.append("")
        lines.append(
            "Rate-limited channels (retried next run): "
            + ", ".join("@" + h for h in list(rate_limited)[:20])
        )
    try:
        with open(path, "a", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
    except OSError as exc:
        log.warning("could not write $GITHUB_STEP_SUMMARY: %s", exc)


def amain(args: argparse.Namespace) -> int:
    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s"
    )
    try:
        cfg = load_config(args.config)
    except (FileNotFoundError, ValueError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    channels = [e.username for e in cfg.channels]
    if not channels:
        print(f"Error: no channels configured in {args.config}", file=sys.stderr)
        return 2
    # Trust tiers (indexing PRIORITY, not an allowlist): trusted
    # sources scan first, under-review sources after them, in their
    # original relative order. A source absent from source-trust.yaml
    # is under review; a missing file means all under review. The
    # file sits next to channels.yaml; marking a source trusted
    # takes effect on the next run, no code change.
    channels = sort_handles_by_trust(
        channels, load_trust_map(trust_file_for_config(args.config))
    )

    # Cursor override (dry-run / test seam only): a JSON object
    # {handle: post_id}. Lets a dry run detect "new" posts against
    # a deliberately old cursor without writing anything.
    cursor_override: dict[str, int] = {}
    if args.cursor_json:
        try:
            raw = json.loads(args.cursor_json)
            if not isinstance(raw, dict):
                raise ValueError("cursor JSON must be an object {handle: post_id}")
            cursor_override = {str(k): int(v) for k, v in raw.items()}
        except (ValueError, TypeError) as exc:
            print(f"Error: --cursor-json is not valid JSON: {exc}", file=sys.stderr)
            return 2

    store: Optional[LiveStateClient] = None
    if not args.dry_run:
        try:
            store = LiveStateClient()
        except RuntimeError as exc:
            print(f"Error: {exc}", file=sys.stderr)
            return 2

    # Stand-down: when the MTProto realtime path is alive it owns
    # the live window — the poller exits quietly (exit 0) instead
    # of racing it over the DO. --force overrides (manual runs).
    # A dry run only REPORTS the verdict (it writes nothing, so
    # scanning anyway is harmless and proves the fetch path).
    scan_run_id = _scan_run_id()
    stood_down = False
    stand_down_reason = ""
    prev_scan: dict[str, Any] = {}
    if store is not None:
        prev_scan = read_last_scan(store)
    if store is not None and not args.force:
        alive, reason = realtime_alive(
            prev_scan,
            stand_down_seconds=args.stand_down_seconds,
        )
        if alive:
            print(f"poller standing down: {reason}")
            _write_summary(
                scan_run_id=scan_run_id, books=0, failed=[], rate_limited=[],
                rate_limited_abort=False, deadline_hit=False,
                total_sources=len(channels), batch="stood-down",
                duration_s=0.0, stood_down=True, stand_down_reason=reason,
            )
            return 0
        stand_down_reason = reason
        log.info("poller running: %s", reason)

    # Cursor: DO first (the shared live:cursor — MERGED, never
    # replaced: groups' entries written by live_sync must survive
    # a poller write, so run_poll starts from the full DO cursor
    # and only touches its 43 channel entries), then the committed
    # index.db seed for channels the DO has never seen, then the
    # live-newest seed inside the scan for the rest.
    cursor: dict[str, int] = dict(cursor_override)
    if store is not None and not cursor_override:
        cursor = read_cursor(store)
    if not args.no_db:
        missing = [h for h in channels if h not in cursor]
        db_path = Path(args.db or cfg.settings.db)
        if missing and db_path.is_file():
            try:
                db_store = Store(str(db_path))
                try:
                    seeded = seed_cursor_from_db(db_store, missing)
                finally:
                    db_store.close()
                cursor.update(seeded)
                log.info("seeded cursor from index.db: %d channel(s)", len(seeded))
            except Exception as exc:  # noqa: BLE001 - a bad seed DB must not kill the poll
                log.warning("could not seed cursor from index.db: %s", exc)
        elif missing:
            log.info(
                "no index.db at %s — %d channel(s) seed from the live newest post",
                db_path, len(missing),
            )

    # Outbox replay: books a previous run could not push (DO push
    # failed, or the 500-cap dropped them) are replayed FIRST, so
    # no book waits more than one tick. Sources: the DO copy +
    # the repo file (failure-save commits). Either copy is enough;
    # both are deduped by book id on merge.
    outbox_path = Path(args.config).parent / (args.outbox or DEFAULT_OUTBOX_FILE)
    pending_outbox: list[dict[str, Any]] = []
    replayed_books: list[dict[str, Any]] = []
    if store is not None:
        try:
            pending_outbox = read_outbox(store)
        except Exception as exc:  # noqa: BLE001 - fall back to the file copy
            log.warning("could not read DO outbox (%s) — using the file copy", exc)
    file_outbox = load_outbox_file(outbox_path)
    seen_ids = {(e.get("book") or {}).get("id") for e in pending_outbox}
    for entry in file_outbox:
        if (entry.get("book") or {}).get("id") not in seen_ids:
            pending_outbox.append(entry)
            seen_ids.add((entry.get("book") or {}).get("id"))
    if pending_outbox:
        replayed_books, cursor, pending_outbox = replay_outbox(
            pending_outbox, [], cursor
        )
        log.info("outbox replay: %d book(s) re-queued", len(replayed_books))

    started = time.monotonic()
    result = run_poll(
        channels, cursor,
        delay=args.delay, limit=args.limit, deadline_s=args.deadline,
        max_429_aborts=args.max_429_aborts,
    )
    books = list(replayed_books) + list(result.books)
    duration_s = time.monotonic() - started

    if args.dry_run:
        print(f"dry-run: {len(books)} new book(s) in {len(channels)} channels")
        for b in books[:20]:
            print(f"  {b['title']} — {b['author'] or '?'} [{b['format']}] @{b['source']}")
        if result.failed:
            print(f"failed channels ({len(result.failed)}): "
                  f"{', '.join('@' + h for h in result.failed)}")
        if result.rate_limited:
            print(f"rate-limited ({len(result.rate_limited)}): "
                  f"{', '.join('@' + h for h in result.rate_limited)}")
        if result.rate_limited_abort:
            print("rate-limited abort: scan stopped early (partial results)")
        if result.deadline_hit:
            print("deadline hit: scan stopped early (partial results)")
        return 0

    # Atomic batch write (same contract as live_sync): the merged
    # additions + the MERGED cursor + the scan record land in ONE
    # DO transaction. ALWAYS write — even with zero new books the
    # cursor must advance and live:last_scan must update, or
    # /health goes stale on a quiet run. On push FAILURE the books
    # are saved to the repo-file outbox instead (the workflow's
    # failure-save step commits it, the next run replays it).
    batch = "skipped-no-store"
    if store is not None:
        stats = {
            "books_added": len(books),
            "failed_sources": len(result.failed),
            "total_sources": len(channels),
            "resolve_flood": False,
            "rate_limited": len(result.rate_limited),
            "rate_limited_abort": result.rate_limited_abort,
            "deadline_hit": result.deadline_hit,
            "poller": True,
            "failed_handles": result.failed[:20],
            "books_by_kind": books_by_kind(books),
            **degraded_stats(prev_scan, stand_down_reason,
                             forced=bool(args.force)),
        }
        try:
            batch, merged, dropped, pending_outbox = push_batch(
                store, books, result.cursor, scan_run_id, stats, pending_outbox
            )
            log.info(
                "pushed %d new book(s) to the DO live-additions "
                "(live total now %d, batch: %s, cap-dropped %d -> outbox, "
                "outbox pending %d)",
                len(books), len(merged), batch, len(dropped), len(pending_outbox),
            )
            save_outbox_file(outbox_path, [])
        except Exception as exc:  # noqa: BLE001 - the outbox-file fallback below must run
            log.error("live-state batch PUT failed: %s", exc)
            print(f"Error: live-state batch PUT failed: {exc}", file=sys.stderr)
            seq_start = max(
                (int(e.get("seq") or 0) for e in pending_outbox), default=0
            )
            seq_books = assign_seq(books, seq_start + 1)
            file_entries = enqueue(
                [b for b in seq_books if b.get("id")],
                pending_outbox, scan_run_id,
            )
            try:
                save_outbox_file(outbox_path, file_entries)
                log.info("outbox file saved: %d entr(ies) for replay next run",
                         len(file_entries))
                pending_outbox = file_entries
            except OSError as save_exc:
                log.error("could not save outbox file: %s", save_exc)
            _write_summary(
                scan_run_id=scan_run_id, books=len(books),
                failed=result.failed, rate_limited=result.rate_limited,
                rate_limited_abort=result.rate_limited_abort,
                deadline_hit=result.deadline_hit,
                total_sources=len(channels), batch="failed",
                duration_s=duration_s, outbox_pending=len(pending_outbox),
            )
            return 1
    if result.failed:
        log.warning("failed channels this run: %s", ", ".join(result.failed))
    if result.rate_limited:
        log.warning("rate-limited channels this run: %s", ", ".join(result.rate_limited))
    _write_summary(
        scan_run_id=scan_run_id, books=len(books),
        failed=result.failed, rate_limited=result.rate_limited,
        rate_limited_abort=result.rate_limited_abort,
        deadline_hit=result.deadline_hit,
        total_sources=len(channels), batch=batch,
        duration_s=duration_s, outbox_pending=len(pending_outbox),
    )
    print(
        f"poller OK: {len(books)} new book(s), "
        f"{len(result.failed)} failed channel(s), "
        f"{len(result.rate_limited)} rate-limited, "
        f"cursor saved (batch: {batch})."
    )
    if result.rate_limited_abort:
        print(
            "::warning::poller stopped early on consecutive HTTP 429s — "
            "partial results pushed; unchecked channels keep their old cursor",
            flush=True,
        )
    if result.deadline_hit:
        print(
            "::warning::poller hit its scan deadline — partial results "
            "pushed; unchecked channels keep their old cursor for next run",
            flush=True,
        )
    return 0


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Session-less realtime poller: index new book posts "
        "from the 43 public channels via the t.me/s/ preview into the "
        "DO live-additions (10-minute dispatcher trigger — no YAML "
        "schedule, same trigger-of-truth rule as telegram-realtime; "
        "see the workflow file)."
    )
    parser.add_argument("--config", default="channels.yaml")
    parser.add_argument("--db", default=None, help="index.db path (default: from config)")
    parser.add_argument("--no-db", action="store_true", help="do not read index.db for the seed cursor")
    parser.add_argument("--dry-run", action="store_true", help="scan with real network reads, write nothing (no token needed)")
    parser.add_argument("--force", action="store_true",
                        help="skip the realtime-alive stand-down (manual runs / tests)")
    parser.add_argument("--cursor-json", default="",
                        help="starting cursor override as JSON {handle: post_id} (dry-run / test seam)")
    parser.add_argument("--delay", type=float, default=SOURCE_DELAY_S,
                        help="polite pause (s) between preview page fetches (default 1.5)")
    parser.add_argument("--limit", type=int, default=MAX_NEW_PER_SOURCE,
                        help="max new posts scanned per channel per run (default 50)")
    parser.add_argument("--deadline", type=float, default=SCAN_DEADLINE_S,
                        help="scan deadline in seconds; the scan stops and pushes partial results past it (default 420)")
    parser.add_argument("--max-429-aborts", type=int, default=MAX_429_ABORTS,
                        help="stop the scan after this many consecutive channels fail with HTTP 429 (default 3)")
    parser.add_argument("--stand-down-seconds", type=int, default=STAND_DOWN_SECONDS,
                        help="stand down when a full MTProto scan finished within this many seconds (default 1500)")
    parser.add_argument("--outbox", default=None,
                        help="outbox file name next to channels.yaml (default live-outbox.jsonl)")
    args = parser.parse_args(argv)
    if args.limit < 1 or args.max_429_aborts < 1 or args.stand_down_seconds < 0:
        parser.error("--limit, --max-429-aborts must be >= 1; --stand-down-seconds >= 0")
    return amain(args)


if __name__ == "__main__":
    raise SystemExit(main())
