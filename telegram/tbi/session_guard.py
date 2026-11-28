"""Session guard (sync-fix v2, 2026-11-24) — one Telegram session,
one process at a time.

The 2026-11-24 incident: realtime runs #702+ and newspapers runs
#508+ failed from 07:40 UTC with AuthKeyDuplicatedError — the single
TELEGRAM_SESSION_STRING was used by BOTH workflows (and, during the
owner's QR-login attempts, by extra verification copies), Telegram
revoked the auth key, and every API run died at connect time.

The fix has three layers, and this module is layers 1 and 2:

1. TWO DEDICATED SESSIONS. The realtime workflow reads
   TELEGRAM_SESSION_STRING; the newspapers workflow reads
   TELEGRAM_SESSION_STRING_NEWS. Each is a separate auth key for the
   same account, created by the OWNER with his Telegram code (the
   code never goes through this repo — see gen_session.py, run by
   the owner). The two secrets must never hold the same value: a
   same-value configuration is refused here, before any client is
   built (``check_sessions_distinct``).

2. A DO LEASE (atomic, radical fix 2026-11-28). Before
   connecting, the runner claims ``live:lease`` in the bot
   Worker's Durable Object ({holder, run_id, expires_at}) through
   POST /api/session-lease — ONE DO transaction per op, so two
   simultaneous acquirers cannot both succeed. The old GET+PUT
   lease had a TOCTOU hole (two runners reading an empty lease
   at the same instant both wrote) and a TTL hole (a run
   outliving the 15-minute lease let the next run acquire while
   it was still connected); together they killed the session a
   third time (AuthKeyDuplicatedError, 2026-11-27). The atomic
   endpoint closes the first hole; a heartbeat thread renewing
   the lease every 5 minutes closes the second. A second runner
   while the lease is live refuses to start (exit 0, a quiet
   skip, not a failure) instead of connecting and risking a
   second AuthKeyDuplicatedError. The lease expires on its own
   (default 15 min), so a crashed run never blocks the next one
   forever; the holder releases it on a clean exit. When the
   Worker predates the atomic endpoint (404) the guard falls
   back to the legacy GET+PUT lease with a loud warning — deploy
   order is safe either way. The lease is best-effort: when the
   Worker answers 400 (key not allowed yet) the guard logs a
   warning and proceeds, because the workflow-level guards
   (layer 3) still apply.

3. WORKFLOW-LEVEL GUARDS (not in this module — see the workflow
   files): the 10-minute dispatcher cron skips a dispatch while
   the previous run is still in_progress; each workflow's first
   step fails fast when another run of the SAME workflow is
   already in_progress; the concurrency group serialises what is
   left (cancel-in-progress stays false — a scan is never killed
   mid-write, it is skipped before it starts).

TRANSITION (2026-11-24, the code problem): the owner currently
receives NO Telegram login code anywhere, so the NEWS session
cannot be generated yet. Until TELEGRAM_SESSION_STRING_NEWS
exists, newspapers falls back to the shared session — but ONLY
under the lease: it claims the lease with holder "newspapers
(shared-session)" and refuses to start while a realtime lease is
live, and vice versa. The fallback is loud (::warning:: + a
marker in the run summary) and temporary; it is removed once the
NEWS secret exists. Simultaneous use is what kills sessions, not
sequential reuse — the lease is what makes sequential reuse safe.

RECORD CORRECTION (2026-11-28): the incremental importer
(telegram/tbi/d1_incremental.py) was named the prime suspect
for the double-use in the 2026-11-28 ~00:35 plan — it is NOT a
session user at all (no Telethon, no session, no lease; its
docstring says so). The real second users found by the audit
were telegram/tbi/cli.py (api-backfill, join-groups) and
telegram/scripts/resolve-private-channels.py — all three are
guarded by this module now. See AUDIT.md in
~/workspace/tmp-fox/session-lease-fix/ for the full list.
"""

from __future__ import annotations

import json
import os
import threading
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Iterator, Optional

from .api_history import SESSION_ENV, SESSION_ENV_NEWS
from .live import SessionLeaseEndpointMissing

# A scan takes ~2 min healthy, ~11 min worst case (the old overlap
# was a ~10.75-min scan against a 10-min trigger). The lease must
# outlive a slow-but-healthy scan and still expire soon after a
# crash, so the next run is not blocked for long.
LEASE_TTL_SECONDS = 15 * 60
LEASE_KEY = "live:lease"

# Exit code for "refused to start: both session secrets hold the
# SAME value" (distinct from 1 = failed run, 2 = bad usage): a
# misconfiguration that would recreate the 2026-11-24 incident,
# so it stays a failure worth noticing — the dispatcher treats 3
# as a failure, not a skip.
EXIT_REFUSED = 3

# Exit code for "refused to start: a live lease is held by
# another run" — a benign skip, not a failure. The run did
# nothing wrong and nothing is broken; the next tick retries.
# GitHub marks any non-zero exit as a failed run, so a skip
# that exits 3 fires noisy failure alerts for healthy behaviour
# (realtime #1215+ / newspapers #1031+, 2026-11-27). A truly
# dead sync is still caught by sync-death-watch via the live
# cursor age (>90 min -> issue), so the skip needs no failure
# signal of its own.
EXIT_SKIPPED = 0


def new_run_id(prefix: str) -> str:
    """A unique run id for the lease: <prefix>-<GITHUB_RUN_ID or
    local>-<UTC stamp>-<8 hex>. Two runs of the same workflow
    never share one, so a re-acquire by the same run_id is always
    the same process (the atomic endpoint refreshes it instead
    of 409ing against itself)."""
    run = os.environ.get("GITHUB_RUN_ID", "local")
    stamp = _now().strftime("%Y%m%dT%H%M%SZ")
    return f"{prefix}-{run}-{stamp}-{uuid.uuid4().hex[:8]}"


class SessionRefused(Exception):
    """Raised when this process must NOT start a Telegram session:
    the same secret in both roles, or a live lease held by another
    run. The message is the whole explanation — print it and exit
    3 for the same-value misconfiguration, 0 for a lease-held
    skip (see :class:`LeaseHeld`)."""


class LeaseHeld(SessionRefused):
    """A live lease is held by another run. The runner must NOT
    start a Telegram session, but the skip is a successful no-op:
    exit 0. Subclasses :class:`SessionRefused` so existing
    ``except SessionRefused`` handlers still catch it — callers
    that distinguish the two catch :class:`LeaseHeld` first."""


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _parse_ts(value) -> Optional[datetime]:
    if not isinstance(value, str) or not value:
        return None
    try:
        ts = datetime.fromisoformat(value)
    except ValueError:
        return None
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    return ts


def check_sessions_distinct(env: Optional[dict] = None) -> Optional[str]:
    """Refuse when both session secrets hold the SAME value.

    Returns the name of the session env var the caller should use
    (``TELEGRAM_SESSION_STRING_NEWS`` when it is set and different,
    else ``TELEGRAM_SESSION_STRING``), or raises SessionRefused
    when both are set to the same non-empty value — the exact
    misconfiguration that would recreate the 2026-11-24 incident.
    A missing NEWS secret is NOT an error here: it means the
    transition fallback (shared session, lease-guarded) — the
    caller logs that loudly. Never logs or returns a secret value.
    """
    source = env if env is not None else os.environ
    main = (source.get(SESSION_ENV) or "").strip()
    news = (source.get(SESSION_ENV_NEWS) or "").strip()
    if main and news and main == news:
        raise SessionRefused(
            f"{SESSION_ENV} and {SESSION_ENV_NEWS} hold the SAME "
            "value — the two workflows would share one Telegram "
            "session, which is the AuthKeyDuplicatedError of "
            "2026-11-24. Create a SECOND, dedicated session for "
            "newspapers (owner, with his Telegram code) and store "
            "it as a separate secret; never paste one session "
            "string into both secrets."
        )
    return SESSION_ENV_NEWS if news else SESSION_ENV


def lease_value(holder: str, run_id: str,
                ttl_seconds: int = LEASE_TTL_SECONDS) -> dict[str, Any]:
    """A lease document: who holds it, until when (ISO UTC)."""
    return {
        "holder": holder,
        "run_id": run_id,
        "acquired_at": _now().isoformat(),
        "expires_at": (_now() + timedelta(seconds=ttl_seconds)).isoformat(),
    }


def lease_is_live(lease: Optional[dict], now: Optional[datetime] = None) -> bool:
    """True when the lease document describes a live hold (a
    holder + an expiry in the future). Garbage / missing / expired
    leases are dead — a crashed run's stale lease never blocks the
    next run past its expiry."""
    if not isinstance(lease, dict):
        return False
    if not lease.get("holder") or not lease.get("expires_at"):
        return False
    expiry = _parse_ts(lease.get("expires_at"))
    if expiry is None:
        return False
    return expiry > (now or _now())


def read_lease(store) -> Optional[dict]:
    """Read the live lease from the DO (None when absent/unreadable
    as JSON). ``store`` is any LiveStateStore (LiveStateClient or a
    test double). A read failure propagates — the caller decides
    whether a dead endpoint is fail-open (lease unavailable) or
    fail-closed; live_sync treats it as fail-open with a warning,
    because the dispatcher + workflow guards still apply."""
    raw = store.get(LEASE_KEY)
    if raw is None:
        return None
    try:
        data = json.loads(raw)
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def acquire_lease(store, holder: str, run_id: str,
                  ttl_seconds: int = LEASE_TTL_SECONDS) -> dict[str, Any]:
    """Claim the lease, or raise SessionRefused when it is live.

    Radical fix, 2026-11-28: the claim goes through the atomic
    POST /api/session-lease endpoint first (one DO transaction —
    two simultaneous acquirers cannot both succeed). When the
    Worker predates the endpoint (404,
    SessionLeaseEndpointMissing) it falls back to the legacy
    GET+PUT claim with a loud ::warning:: — the old claim had a
    TOCTOU hole, but a guarded fallback beats no guard at all,
    and deploy order is safe either way. A store without the
    lease methods (a test double, or a client built before the
    endpoint) also falls back to legacy. When the lease is
    acquired non-atomically (KV fallback — the DO is unbound)
    the warning says so.
    Returns the lease document held. Raises LeaseHeld (exit 0
    skip) when a live lease is held by another run, RuntimeError
    when the Worker rejects the key (400 — companion patch not
    deployed yet): the caller treats that as "lease unavailable,
    proceed guarded".
    """
    acquire = getattr(store, "acquire_session_lease", None)
    if callable(acquire):
        try:
            result = acquire(holder, run_id, ttl_seconds)
        except SessionLeaseEndpointMissing:
            print("::warning::session-lease endpoint missing (old "
                  "Worker) — falling back to the legacy GET+PUT "
                  "lease; deploy the bot to close the TOCTOU hole",
                  flush=True)
            return _acquire_lease_legacy(store, holder, run_id, ttl_seconds)
        if not isinstance(result, dict):
            raise RuntimeError(
                f"session-lease acquire: unexpected response: {result!r}"
            )
        lease = result.get("lease")
        if not isinstance(lease, dict):
            lease = {}
        if result.get("acquired"):
            if not result.get("atomic", True):
                print("::warning::session lease acquired NON-atomically "
                      "(KV fallback — the DO is unbound); the TOCTOU "
                      "hole is open until the DO binding lands",
                      flush=True)
            return lease
        raise LeaseHeld(
            f"live lease held by {lease.get('holder')} "
            f"(run {lease.get('run_id')}, until "
            f"{lease.get('expires_at')}) — refusing to start a "
            "second Telegram session while one is running "
            "(AuthKeyDuplicatedError guard, 2026-11-24). This run "
            "is skipped, not failed; the next tick retries."
        )
    return _acquire_lease_legacy(store, holder, run_id, ttl_seconds)


def _acquire_lease_legacy(store, holder: str, run_id: str,
                          ttl_seconds: int = LEASE_TTL_SECONDS) -> dict[str, Any]:
    """Legacy claim: read the current lease; refuse when live;
    else write ours. There is a TOCTOU window (two runners
    reading an empty lease at the same instant both write) —
    accepted ONLY as a fallback when the atomic endpoint is
    unavailable (an older Worker, or a store without the lease
    methods). The dispatcher + workflow in_progress checks
    still make a simultaneous start near-impossible, and the
    lease is the LAST line of defence, not the only one.
    Returns the lease document written. Raises RuntimeError
    (not SessionRefused) when the Worker rejects the key (400 —
    companion patch not deployed yet): the caller treats that as
    "lease unavailable, proceed guarded".
    """
    current = read_lease(store)
    if lease_is_live(current):
        raise LeaseHeld(
            f"live lease held by {current.get('holder')} "
            f"(run {current.get('run_id')}, until "
            f"{current.get('expires_at')}) — refusing to start a "
            "second Telegram session while one is running "
            "(AuthKeyDuplicatedError guard, 2026-11-24). This run "
            "is skipped, not failed; the next tick retries."
        )
    value = lease_value(holder, run_id, ttl_seconds)
    store.put(LEASE_KEY, json.dumps(value, ensure_ascii=False))
    return value


def renew_lease(store, run_id: str,
                ttl_seconds: int = LEASE_TTL_SECONDS) -> bool:
    """Extend our lease (heartbeat). Atomic renew first, legacy
    re-PUT-if-ours second. Returns True when the lease is still
    ours afterwards. NEVER raises — a failed renew only warns;
    the run keeps its (possibly expiring) lease and finishes,
    and the next run waits for expiry. A renew that returns
    False means another run holds the lease now — the caller
    should log loudly (it means the lease was lost mid-run)."""
    renew = getattr(store, "renew_session_lease", None)
    if callable(renew):
        try:
            result = renew(run_id, ttl_seconds)
            return bool(isinstance(result, dict) and result.get("renewed"))
        except SessionLeaseEndpointMissing:
            return _renew_lease_legacy(store, run_id, ttl_seconds)
        except Exception as exc:
            print(f"::warning::session-lease renew failed: {exc}", flush=True)
            return False
    return _renew_lease_legacy(store, run_id, ttl_seconds)


def _renew_lease_legacy(store, run_id: str,
                        ttl_seconds: int = LEASE_TTL_SECONDS) -> bool:
    """Legacy renew: read the lease, re-PUT it with a fresh
    expiry when it is still ours. Returns False when the lease
    is held by another run, absent, or unreadable."""
    try:
        current = read_lease(store)
    except Exception:
        return False
    if not isinstance(current, dict) or current.get("run_id") != run_id:
        return False
    value = lease_value(current.get("holder") or "unknown", run_id, ttl_seconds)
    try:
        store.put(LEASE_KEY, json.dumps(value, ensure_ascii=False))
    except Exception:
        return False
    return True


def release_lease(store, run_id: str) -> bool:
    """Release the lease, but ONLY when it is ours (same run_id).
    Never releases another run's lease. Atomic release first,
    legacy (read-then-clear) second. Returns True when released.
    A release failure is never fatal — the lease expires on its own."""
    release = getattr(store, "release_session_lease", None)
    if callable(release):
        try:
            result = release(run_id)
            return bool(isinstance(result, dict) and result.get("released"))
        except SessionLeaseEndpointMissing:
            pass
        except Exception:
            return False
    return _release_lease_legacy(store, run_id)


def _release_lease_legacy(store, run_id: str) -> bool:
    """Legacy release: read the lease, clear it when it is ours.
    Returns True when released. A release failure is never
    fatal — the lease expires on its own."""
    try:
        current = read_lease(store)
    except Exception:
        return False
    if not isinstance(current, dict) or current.get("run_id") != run_id:
        return False
    try:
        store.put(LEASE_KEY, json.dumps({}, ensure_ascii=False))
    except Exception:
        return False
    return True


class LeaseHeartbeat:
    """A daemon thread that renews the lease every ttl//3
    (default 5 min for the 900 s TTL) so a long run never
    outlives its lease — the TTL-expiry hole that let the next
    run acquire while a slow scan was still connected (and
    Telegram revoked the shared auth key). Renew failures only
    warn, never raise; a stopped heartbeat is a stopped thread,
    never a crashed run. Usage: ``hb = LeaseHeartbeat(store,
    run_id); hb.start()`` after acquire, ``hb.stop()`` in the
    finally before release."""

    def __init__(self, store, run_id: str,
                 ttl_seconds: int = LEASE_TTL_SECONDS,
                 interval_seconds: Optional[int] = None) -> None:
        self.store = store
        self.run_id = run_id
        self.ttl_seconds = ttl_seconds
        self.interval = interval_seconds or max(60, ttl_seconds // 3)
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(
            target=self._run, name=f"lease-heartbeat-{self.run_id}",
            daemon=True,
        )
        self._thread.start()

    def stop(self) -> None:
        if self._thread is None:
            return
        self._stop.set()
        self._thread.join(timeout=10)
        self._thread = None

    def _run(self) -> None:
        while not self._stop.wait(self.interval):
            try:
                ok = renew_lease(self.store, self.run_id, self.ttl_seconds)
            except Exception as exc:  # renew_lease never raises; belt and braces
                print(f"::warning::lease heartbeat error: {exc}", flush=True)
                continue
            if not ok:
                print("::warning::lease heartbeat: lease is no longer "
                      "ours — another run may have claimed it; "
                      "finishing without renewing", flush=True)
                return


@contextmanager
def held_lease(store, holder: str, run_id: str,
               ttl_seconds: int = LEASE_TTL_SECONDS) -> Iterator[dict[str, Any]]:
    """Acquire + heartbeat + release as one context: the
    shortest correct guard for a new session user. Raises
    LeaseHeld (skip, exit 0) or SessionRefused (exit 3) from
    acquire_lease; yields the lease document; releases in the
    finally (after stopping the heartbeat). A store without the
    atomic endpoint falls back to the legacy lease (loud
    warning inside acquire_lease)."""
    lease = acquire_lease(store, holder, run_id, ttl_seconds)
    heartbeat = LeaseHeartbeat(store, run_id, ttl_seconds)
    heartbeat.start()
    try:
        yield lease
    finally:
        heartbeat.stop()
        release_lease(store, run_id)
