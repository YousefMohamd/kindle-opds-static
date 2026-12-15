# Telegram session — dependence, death detection, recovery

Written 2026-12-15. No secret values in this file, ever.

## Measured dependence (2026-12-15)

- Sources: 216 total = 45 public channels (t.me/s preview, session-less)
  + 171 groups/private (MTProto session only).
- Live window (500 newest books, ~2026-12-14 02:00 → 12-15 08:28 UTC,
  read from the public live:additions): **497 group books (99.4%) vs
  3 channel books (0.6%)**. The session carries essentially all new flow.
- Historical index (index-report.md 2026-12-15): channels 94,175 book
  files vs groups 544,940 (85.3% groups) — the recent-flow share is
  worse than the historical share.
- Every scan record now carries `books_by_kind` (live_sync + poller),
  so this share is measured continuously in live:last_scan.
- Trusted file_id supply (bot, owner/exempt only) is the third path;
  it is NOT open to the public and stays closed until the owner runs
  the original-channel forward test and decides.

## How session death is detected now

1. **Poller fallback (automatic, ~25 min):** when no full MTProto scan
   landed in 25 min, telegram-poller runs the 45 public channels and
   writes the scan record with `session_degraded: true`,
   `realtime_stale_reason`, and `last_full_scan_at` preserved across
   poller runs. A full live_sync scan clears the flag.
2. **Dispatcher watch (every 10 min):** the Muse cron
   `rlibook-realtime-trigger` step 10 runs
   `~/workspace/tmp-fox/sync-guard/session_watch.py` — alerts once on
   degraded/stale, re-alerts every 6 h, one recovery notice. This
   closes the masking hole: /health stays 200 while the poller runs,
   so a non-200-only check (and sync-death-watch, whose */30 GitHub
   schedule actually fires ~once a day and which needs a stale
   cursor) stayed silent during a session outage.
3. **GitHub sync-death-watch** remains as the independent backstop if
   the dispatcher itself dies (issue + email), with the known limits
   above. Fixing its masking/schedule needs a workflow-file edit via
   the GitHub web UI (tokens cannot push workflow files): check
   `last_scan.total_sources < 200` or `session_degraded` in the raw
   live:last_scan record, not only cursor age.

## Recovery when the MAIN session dies

1. Confirm: /health last_scan.total_sources is 45 (poller) or
   live:last_scan has session_degraded=true; check the latest
   telegram-realtime run conclusion/failure step. Do NOT dispatch
   extra session workflows to "test" — overlapping session use is
   what killed it 4 times (AuthKeyDuplicatedError).
2. Owner renews on his Mac only (QR flow), generates a FRESH session,
   stores it in the GitHub secret `TELEGRAM_SESSION_STRING` on
   kindle-opds-static. Never reuse/share a session across hosts;
   never paste it in chat/files/logs. Update the session registry
   (date + location only).
3. Verify: next realtime run succeeds, /health total_sources back to
   216, session_degraded cleared, cursor fresh. Poller stands down
   on its own. No catch-up dispatch needed unless gaps are reported
   (then one catch_up dispatch, lease-guarded as usual).
4. While dead: poller keeps public channels flowing; groups are dark
   but nothing is lost permanently — cursor does not advance past
   unread group posts, the renewed session re-reads them.

## Standing rules

- One session per host, never shared, never run in a second place.
- All 7 session workflows are lease-guarded (session_guard) +
  same-value secret refusal; keep it that way for any new workflow.
- New public channels go in channels.yaml `channels:` (poller covers
  them session-less); re-probe groups for t.me/s preview before
  assuming they are session-only (2026-12-15: bookspsychology101
  moved; bookstoragebox preview is an unrelated page — rejected).
