#!/usr/bin/env python3
"""Drive link-health monitor for RliBook (Drive sources).

What it does (user decision, 2026-11-22 — built, not just proposed):
- For every library in drive-libraries.json, re-lists the folder tree
  (metadata only, same BFS as drive_index.py) and compares the live
  file IDs against the indexed state (drive-state.jsonl, written by
  drive_index.py --state-file).
- A file that is gone (or a whole folder that returns 404/403 —
  owner revoked sharing / deleted the folder) is marked UNAVAILABLE:
  an INSERT OR REPLACE row in the `drive_health` table. The book's
  metadata is NEVER deleted from `books` — the endpoint shows it as
  «غير متاح» instead of serving a dead link. USER WORDING DECISION
  (2026-11-23): when the whole library is gone, the endpoint says
  «تم حذف المكتبة دي من المالك» + «غير متاح». The library-level flip
  itself needs TWO consecutive confirmed failures (2026-12-01):
  the first failure only stamps `unavailable_since`, the second
  flips visibility to 'unavailable'; a folder that answers again
  resets the streak, and a library that stays unavailable for 2
  days flips to 'removed' (hide only, metadata kept).
- Writes a JSON report + the SQL file, and prints the owner
  notification text (the workflow posts it to the run summary; the
  owner DM wiring is a later step).
- The SQL file also carries library-level visibility flips, and the
  workflow imports it into D1: a dead folder -> its registry row
  becomes 'unavailable' after TWO consecutive confirmed failures
  (first failure stamps unavailable_since, second flips), and a
  library still 'unavailable' with unavailable_since older than
  2 days becomes 'removed' (hide only). A folder that is back after
  being 'unavailable' is NOT restored here — the submitter re-adds
  it with /addchannel (user decision 2026-12-01). A 'removed'
  library is never touched here.

Schema (new tables, applied once with the SQL this script emits):
  CREATE TABLE IF NOT EXISTS drive_libraries (
    folder_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '',
    added_by TEXT NOT NULL DEFAULT '', added_at TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    unavailable_since TEXT);
  CREATE TABLE IF NOT EXISTS drive_health (
    url TEXT PRIMARY KEY, available INTEGER NOT NULL,
    checked_at TEXT NOT NULL);

Warning rules (user decision 2026-12-01):
- TWO consecutive confirmed failures flip a library to
  'unavailable': the first failure only stamps unavailable_since;
  the flip fires on a later run whose marker predates it. One
  failure never flips. The streak resets (marker cleared) the
  moment the folder answers again.
- NO automatic restore: a folder that comes back after flipping
  stays 'unavailable' until its submitter re-adds it with
  /addchannel (the sweep's to_restore flips it back to 'private').
- HIDE after 2 days: a library still 'unavailable' with
  unavailable_since older than 2 days flips to 'removed' (hide
  only — metadata kept; the submitter re-adds it later).
- D1-backed surfaces (search, /api/drive-libraries, /mylibraries,
  the OPDS private section) hide the library the moment the flip
  SQL lands. The STATIC surfaces (drive/index.xml, libraries.html)
  regenerate only on the next publish-surfaces run, which is
  marker-triggered — when a flip happens this script prints a
  SURFACES-STALE notice in the run summary for the coordinator.

Endpoint contract (for the website/bot, not implemented here): when
serving a book with kind='drive', look up drive_health by url;
available=0 -> show «تم حذف المكتبة دي من المالك — غير متاح» and hide
Download/Email buttons (keep the title/author visible + Report button).

Usage:
  python3 telegram/tbi/drive_health.py --registry drive-libraries.json \
      --state drive-state.jsonl --out-dir drive-health-out
  # exits 0 when everything is healthy, 1 when any file/folder is down
  # (so a scheduled workflow run goes red and the owner notices).
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from drive_index import (  # noqa: E402
    DriveError, HatchCliDriveClient, HttpDriveClient, list_recursive,
)

SCHEMA_SQL = """\
CREATE TABLE IF NOT EXISTS drive_libraries (
  folder_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '',
  added_by TEXT NOT NULL DEFAULT '', added_at TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  unavailable_since TEXT);
CREATE TABLE IF NOT EXISTS drive_health (
  url TEXT PRIMARY KEY, available INTEGER NOT NULL,
  checked_at TEXT NOT NULL);
"""


def sql_escape(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def load_state(state_file: Path) -> dict[str, list[dict]]:
    """state lines -> {folder_id: [entries]} (dedup by file_id, keep last)."""
    by_folder: dict[str, dict[str, dict]] = {}
    if not state_file.exists():
        return {}
    for line in state_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        e = json.loads(line)
        by_folder.setdefault(e["folder_id"], {})[e["file_id"]] = e
    return {k: list(v.values()) for k, v in by_folder.items()}


def check_library(client, folder_id: str, indexed: list[dict],
                  checked_at: str) -> dict:
    """Return {folder_id, folder_ok, live_ids, missing, recovered}."""
    try:
        meta = client.get_file(folder_id)
        folder_ok = meta.get("mimeType") == "application/vnd.google-apps.folder"
        folder_err = "" if folder_ok else f"not a folder ({meta.get('mimeType')})"
    except DriveError as e:
        return {"folder_id": folder_id, "folder_ok": False,
                "folder_error": str(e)[:200],
                "missing": indexed, "recovered": [], "live_count": 0}
    stats: dict = {}
    live = list_recursive(client, folder_id, stats)
    live_ids = {f["id"] for f in live}
    missing = [e for e in indexed if e["file_id"] not in live_ids]
    recovered = [e for e in indexed if e["file_id"] in live_ids]
    return {"folder_id": folder_id, "folder_ok": True, "folder_error": folder_err,
            "missing": missing, "recovered": recovered,
            "live_count": len(live)}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--registry", default="drive-libraries.json")
    ap.add_argument("--state", default="drive-state.jsonl")
    ap.add_argument("--out-dir", default="drive-health-out")
    ap.add_argument("--client", choices=["hatch", "http"], default="hatch")
    args = ap.parse_args()

    registry = json.loads(Path(args.registry).read_text(encoding="utf-8")) \
        if Path(args.registry).exists() else {"libraries": []}
    state = load_state(Path(args.state))
    if args.client == "hatch":
        client = HatchCliDriveClient()
    else:
        import os
        client = HttpDriveClient(api_key=os.environ.get("DRIVE_API_KEY", ""),
                                 access_token=os.environ.get("DRIVE_ACCESS_TOKEN", ""))

    checked_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    sql_lines = [SCHEMA_SQL.strip()]
    report: dict = {"checked_at": checked_at, "libraries": []}
    any_down = False
    flipped: list = []  # folder_ids with a confirmed failure recorded this run

    for lib in registry.get("libraries", []):
        folder_id = lib["folder_id"]
        indexed = state.get(folder_id, [])
        res = check_library(client, folder_id, indexed, checked_at)
        lib_report = {"folder_id": folder_id,
                      "title": lib.get("title", ""),
                      "folder_ok": res["folder_ok"],
                      "indexed": len(indexed),
                      "live": res["live_count"],
                      "missing": len(res["missing"])}
        vis = str(lib.get("visibility") or "").strip().lower()
        if not res["folder_ok"]:
            any_down = True
            lib_report["folder_error"] = res.get("folder_error", "")
            # Library-level hide — TWO consecutive confirmed failures
            # (user decision 2026-12-01). First failure: stamp the
            # marker only (no-op when already stamped). Second (or
            # later) consecutive failure: the marker predates this
            # run, so the flip fires. Both statements are D1-guarded
            # on the live visibilities, so a stale registry JSON can
            # only produce 0-row no-ops — a 'removed' row never
            # flips, and one failure can never flip a library. A
            # folder that failed at submit time already carries a
            # marker (drive_sweep.unavailable_sql_for), so its next
            # health failure is already the second confirmation.
            sql_lines.append(
                f"UPDATE drive_libraries SET unavailable_since={sql_escape(checked_at)} "
                f"WHERE folder_id={sql_escape(folder_id)} "
                f"AND visibility IN ('public', 'private', 'pending_public') "
                f"AND unavailable_since IS NULL;")
            sql_lines.append(
                f"UPDATE drive_libraries SET visibility='unavailable', "
                f"reviewed_at={sql_escape(checked_at)} "
                f"WHERE folder_id={sql_escape(folder_id)} "
                f"AND visibility IN ('public', 'private', 'pending_public') "
                f"AND unavailable_since IS NOT NULL "
                f"AND unavailable_since < {sql_escape(checked_at)};")
            lib_report["visibility"] = (
                "failure recorded — flips to 'unavailable' on the 2nd consecutive failure")
            flipped.append(folder_id)
            # Whole library down: every indexed file is unavailable.
            for e in indexed:
                sql_lines.append(
                    f"INSERT OR REPLACE INTO drive_health(url, available, checked_at) "
                    f"VALUES ({sql_escape(e['url'])}, 0, {sql_escape(checked_at)});")
        else:
            # The folder answers. NO automatic restore (user decision
            # 2026-12-01): a library that flipped to 'unavailable'
            # stays unavailable until its submitter re-adds it with
            # /addchannel (the sweep's to_restore flips it back to
            # 'private'). A live folder only resets the failure
            # streak — clear unavailable_since so the next failure
            # starts a fresh two-run count, and stop the 2-day hide
            # clock (a folder that is back is not "still
            # unavailable"). A 'removed' library is never touched
            # here; its marker (if any) is cleared by the restore
            # itself (drive_sweep.restore_sql_for).
            sql_lines.append(
                f"UPDATE drive_libraries SET unavailable_since=NULL "
                f"WHERE folder_id={sql_escape(folder_id)} "
                f"AND unavailable_since IS NOT NULL;")
            if vis == "unavailable":
                lib_report["visibility"] = (
                    "unavailable (folder back — submitter re-adds via /addchannel)")
                print(f"[BACK] {lib.get('title') or folder_id}: "
                      f"folder is back but the library stays unavailable — "
                      f"no automatic restore; the submitter re-adds it")
            for e in res["missing"]:
                any_down = True
                sql_lines.append(
                    f"INSERT OR REPLACE INTO drive_health(url, available, checked_at) "
                    f"VALUES ({sql_escape(e['url'])}, 0, {sql_escape(checked_at)});")
            for e in res["recovered"]:
                sql_lines.append(
                    f"INSERT OR REPLACE INTO drive_health(url, available, checked_at) "
                    f"VALUES ({sql_escape(e['url'])}, 1, {sql_escape(checked_at)});")
        report["libraries"].append(lib_report)
        status = "OK" if res["folder_ok"] and not res["missing"] else "DOWN"
        print(f"[{status}] {lib.get('title') or folder_id}: "
              f"indexed={len(indexed)} live={res['live_count']} "
              f"missing={len(res['missing'])}")

    # Hide after 2 days (user decision 2026-12-01): a library that
    # is STILL 'unavailable' with unavailable_since older than 2
    # days flips to 'removed' — hide only, metadata kept, and the
    # submitter re-adds it later with /addchannel. One UPDATE for
    # the whole run; a folder that came back already cleared its
    # marker above, so it can never be hidden by this statement.
    hide_cutoff = (datetime.now(timezone.utc) - timedelta(days=2)) \
        .isoformat().replace("+00:00", "Z")
    sql_lines.append(
        f"UPDATE drive_libraries SET visibility='removed', "
        f"reviewed_at={sql_escape(checked_at)} "
        f"WHERE visibility='unavailable' "
        f"AND unavailable_since IS NOT NULL "
        f"AND unavailable_since <= {sql_escape(hide_cutoff)};")
    report["hide_cutoff"] = hide_cutoff

    sql_file = out_dir / "drive-health.sql"
    sql_file.write_text("\n".join(sql_lines) + "\n", encoding="utf-8")
    report_file = out_dir / "drive-health-report.json"
    report_file.write_text(json.dumps(report, ensure_ascii=False, indent=2),
                           encoding="utf-8")
    print(f"Wrote {sql_file} + {report_file}")
    if any_down:
        flipped_txt = (f" مكتبات اتسجل فشل مؤكد: {len(flipped)} — القلب لـ unavailable "
                       f"بيحصل عند الفشل المؤكد التاني المتتالي."
                       if flipped else "")
        print("OWNER NOTIFY: بعض كتب Drive بقت غير متاحة (لينك ميت/مشاركة اتلغت) — "
              f"التفاصيل في drive-health-report.json.{flipped_txt} "
              "الميتاداتا محفوظة، مفيش حاجة اتحذفت.")
        print("SURFACES-STALE: a library may have flipped to 'unavailable' — "
              "D1-backed surfaces hide it the moment this SQL lands, but the "
              "STATIC surfaces (drive/index.xml, libraries.html) regenerate "
              "only on the next publish-surfaces run (marker-triggered).")
        return 1
    print("All Drive libraries healthy.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
