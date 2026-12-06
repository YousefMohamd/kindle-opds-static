# Telegram group-join report (slow join, v0.4.6)

Run at 2026-12-06T04:56:24.312763+00:00 — batch: up to 2 groups per run, every 12 h (~4 groups/day).

Joined: 1 | already a member: 0 | failed: 1

## Newly joined

- @freebooksf — folder: added

## Failed (recorded, never retried automatically)

- @ekraly3: join failed: You have successfully requested to join this chat or channel (caused by JoinChannelRequest)

To retry one, set its `status` back to `pending` in `join-state.json`.

## Overall progress

- joined: 44
- already_member: 40
- pending: 84
- failed: 4
- flood_wait: 0
- total groups: 172

The newly joined groups are indexed by the same run's API backfill step (`tbi api-backfill --channel <name> --backfill --backfill-block 3000`) and published with the catalogue; see `index-report.md` for the indexed posts.
