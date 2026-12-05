"""Source trust tiers — indexing PRIORITY, not an allowlist (RliBook).

Indexing stays OPEN: every configured source is indexed. Trust only
orders the scan — trusted sources first, under-review sources after
them, in their original relative order (stable sort). A source that
is absent from the trust file is ``under_review``: a new source stays
under review until the owner reviews it and adds its handle to
``source-trust.yaml`` (one line, web UI, no code change). The next
poller / live_sync run picks it up.

The trust file lives next to ``channels.yaml`` in the repo; the
scanners read it at run time. A missing or malformed file never
fails a run — every source is simply under review.

Untouched by this module, by design:
  * the CSV blocklist (``moderation/blocked_terms.csv``) — a blocked
    source is refused at intake (bot /addchannel) and never reaches
    a scan;
  * the re-import block (bot ``src/blocked-import.ts``) — a removed
    book/channel is never re-imported, whatever its trust tier.
A blocked source must NEVER be listed as trusted: the block wins
because the source never reaches the scanner at all.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Iterable, Optional

import yaml

log = logging.getLogger(__name__)

TRUSTED = "trusted"
UNDER_REVIEW = "under_review"

TRUST_FILE_NAME = "source-trust.yaml"


def normalize_handle(handle: str) -> str:
    """Lowercase, strip whitespace and a leading @. Empty stays empty."""
    return (handle or "").strip().lstrip("@").strip().lower()


def load_trust_map(path: str | Path) -> set[str]:
    """Trusted handles from a trust file (``{trusted: [handles...]}``).

    Missing file, unreadable file, malformed YAML, or a ``trusted``
    value that is not a list all mean the same thing: no trusted
    sources (empty set) — the run proceeds with everything under
    review. Never raises for a bad file; logs a warning instead.
    """
    path = Path(path)
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError:
        return set()
    try:
        data = yaml.safe_load(raw) or {}
    except yaml.YAMLError as exc:
        log.warning("trust file %s is not valid YAML (%s); treating all sources as under review", path, exc)
        return set()
    if not isinstance(data, dict):
        log.warning("trust file %s: expected a YAML mapping; treating all sources as under review", path)
        return set()
    trusted = data.get("trusted") or []
    if not isinstance(trusted, list):
        log.warning("trust file %s: `trusted` must be a list; treating all sources as under review", path)
        return set()
    return {normalize_handle(h) for h in trusted if isinstance(h, str) and normalize_handle(h)}


def trust_file_for_config(config_path: str | Path) -> Path:
    """The trust file that sits next to a channels.yaml config file."""
    return Path(config_path).expanduser().parent / TRUST_FILE_NAME


def trust_of(handle: str, trusted_handles: Iterable[str]) -> str:
    """Tier of one source: "trusted" when listed, else "under_review"."""
    trusted = {normalize_handle(h) for h in trusted_handles}
    return TRUSTED if normalize_handle(handle) in trusted else UNDER_REVIEW


def sort_handles_by_trust(
    handles: list[str], trusted_handles: Iterable[str]
) -> list[str]:
    """Trusted handles first, under-review after — stable within tiers."""
    trusted = {normalize_handle(h) for h in trusted_handles}
    return sorted(handles, key=lambda h: 0 if normalize_handle(h) in trusted else 1)


def sort_targets_by_trust(
    targets: list[tuple[str, str, str]], trusted_handles: Iterable[str]
) -> list[tuple[str, str, str]]:
    """Same ordering for (kind, handle, label) scan targets (live_sync)."""
    trusted = {normalize_handle(h) for h in trusted_handles}
    return sorted(targets, key=lambda t: 0 if normalize_handle(t[1]) in trusted else 1)
