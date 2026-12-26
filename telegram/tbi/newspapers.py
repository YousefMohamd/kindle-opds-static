"""Daily newspapers (``جرائد اليوم``) — direct message links only.

What this is: a tiny daily generator that reads the recent posts of the
newspaper hub channels on Telegram and emits ``site/newspapers.json``
— newspaper name + country/flag + date + a DIRECT LINK to the Telegram
message holding that paper's PDF. One click on an entry opens that
exact message (``t.me/<handle>/<post_id>``), so the PDF is right there
to download from Telegram. Nothing is downloaded, stored, or indexed
here: no newspaper PDF ever touches this repo or the site, and no entry
ever links to a bare channel page.

The link is built deterministically from the entry's own ``post_id``
and ``handle`` (see :func:`message_url_for_post`): for a channel with a
public username the link is ``t.me/<handle>/<post_id>``; for a channel
with no public username (invite-link sources) it is the
``t.me/c/<channel_id>/<post_id>`` form, using the numeric channel id
from the API invite check (the ``-100`` prefix stripped). A post for
which NEITHER form can be built yields no entry at all — a broken or
channel-page link is never emitted.

The flag on an entry is the COUNTRY's flag (🇪🇬 Egypt, 🇸🇦 Saudi
Arabia, 🇦🇪 UAE, 🇶🇦 Qatar, 🇰🇼 Kuwait, 🇬🇧 London/UK, ...), never a
per-newspaper flag. The output groups papers per country
(``countries`` list, Egypt first) so the pages can show one sub-link /
section per country.

Sources (verified 2026-11-12, read-only, no login, no join):
  * Hub — ``@arabJournalism`` ("الصحف الخليجية والعربية", ~8,625
    subscribers; directory listing: "قناة تعنى بنشر الصحف العربية
    اليومية PDF الصادرة من جميع اقطار الوطن العربي"). PUBLIC, but its
    ``t.me/s/`` preview currently serves only the info card — the
    preview 302-redirects to ``t.me/arabJournalism`` and renders ZERO
    posts (verified live; the control channel ``t.me/s/telegram``
    renders 20 posts from the same machine, so this is channel-side,
    not a fetcher problem). ``tbi.scrape.classify`` reports it as
    ``no_preview``. The preview path is still tried first every run
    (it may come back), and the API path below is what actually reads
    the hub today.
  * Fallback 1 — invite link ``t.me/joinchat/VGPv_tnlgUJlNjdl``
    ("الصحف اليومية - م.محمد" — daily Arab papers). Invite links have
    no ``t.me/s/`` preview at all, so this source is API-only. Its
    posts start with "جرايد مصر" and then the files follow, sometimes
    with no paper name in the file itself — see :func:`extract_names`.
  * Fallback 2 — invite link ``t.me/+5XWeEDd4wUczZTQ0`` ("Egyptian
    Newspapers (الجرائد المصرية)" — Egyptian papers as PDF). PRIVATE:
    the owner's join request is PENDING, not accepted. This generator
    NEVER attempts to join anything — the source is reported
    ``unavailable_pending_join`` until the owner is a member, and only
    then can the API path read it.

Reading paths (in order, per source):
  1. Public preview (``tbi.scrape``) — no credentials, same as the
     daily book sync. Username sources only.
  2. MTProto API (Telethon, optional) — only when the standard
     ``TELEGRAM_API_ID`` / ``TELEGRAM_API_HASH`` /
     ``TELEGRAM_SESSION_STRING`` env vars are present (the same
     GitHub Actions secrets as ``tbi api-backfill``; never in the
     repo, never logged). Reads recent messages only, metadata only,
     no file downloads. Invite-link sources are checked with
     ``CheckChatInviteRequest`` (read-only info, NOT a join) and read
     only if the account is ALREADY a member (``ChatInviteAlready``);
     ``ImportChatInviteRequest`` (join) is never called anywhere in
     this module. Without credentials the API sources report
     ``unavailable_no_credentials`` and are skipped.

Daily rotation: the generator OVERWRITES ``site/newspapers.json`` on
every run. The window is TODAY ONLY (owner decision 2026-12-20,
superseding the 2026-12-17 today+yesterday window): a paper is
listed only when its verified issue date is today (Africa/Cairo);
yesterday's issue is never shown and never relabelled. A country
with no today-dated papers is listed under ``unavailable_countries``
and rendered with the phrase «غير متوفر اليوم» instead of old
issues. When sources read OK and today has no papers at all, the
honest empty/unavailable page IS published (the previous day's
papers must not linger); a failed read still publishes nothing.
The ``--write-empty`` fallback only writes when no previous file
exists at all (first-run bootstrap).

Publish guard: before EVERY write (watch and backstop alike),
:func:`guard_publish` decides whether the new data may overwrite the
published file — it blocks a steep drop (new total < 50% of the old
one when the old one has >= 10 papers), the loss of the whole Egypt
section, a same-day empty result, and any publish when no source
read OK. A blocked run exits 0 without writing anything; the next
watch run retries in 10 minutes. The only empty-day publisher is the
backstop (``--force``) on a new day with all sources read OK.

Watch mode (``--watch``): the trigger dispatches the workflow every
10 minutes; the generator reads only the hub + the fallback channel
(15 recent messages each, API-only), diffs today's entries by direct
message URL against the published file, and exits 0 without writing
when nothing is new — so the site republishes within ~10-12 minutes
of the hub posting a batch, and no-change runs commit nothing.

Static pages (Kindle browser): the home page's newspapers card
(``index.html``) and the per-country page (``site/newspapers/index.html``)
do NOT fetch ``newspapers.json`` with JavaScript — the Kindle's
built-in browser has no ``fetch`` (old WebKit) and the fetch-based
pages failed with error 175 and showed nothing. Instead the generator
bakes the day's list directly into both pages as plain HTML at
generation time (see :func:`write_pages`): the pages carry
``<!-- NEWSPAPERS-STATIC-BEGIN -->`` / ``<!-- NEWSPAPERS-STATIC-END -->``
markers and only the content between them is replaced, so the rest of
each page is never touched. The JSON file is still written (other uses),
but no page depends on it. The daily workflow regenerates the pages
every morning, so the baked content stays fresh; it must commit the
two HTML pages alongside the JSON (see
``.github/workflows/telegram-newspapers.yml``).

Classification (Arab-wide, grouped by country — user decision
2026-11-14: ALL Arab papers are kept, Egyptian-only was rejected):
a paper's country comes first from an explicit country prefix in its
title (``الأردن الدستور`` → Jordan, ``الإمارات الفجر`` → UAE,
``مصر الأهرام`` → Egypt) — the hub's own ``COUNTRY PAPER`` format —
then from :data:`KNOWN_PAPERS`, then from a country hint in the post,
then from the source's default country. The prefix wins over the
paper map on purpose: ``الدستور`` alone is Egyptian, but ``الأردن
الدستور`` is Jordan's paper. Ambiguous names (``الأخبار`` — Egypt AND
Lebanon; ``الوطن`` — Qatar AND Egypt; ``النهار`` is mapped LB,
``الشروق`` is mapped EG) are NEVER guessed: with no hint they land in
``other`` with country ``XX`` (🌍) and are listed in ``unmatched`` in
the output so the map can grow from real posts instead of guesses.
Titles are cleaned first (see :func:`clean_filename`): dates (Arabic,
English, numeric), trailing numbers, emojis, section headers and
invisible characters are stripped, Latin all-caps / all-lowercase
titles are title-cased, and titles that are only a URL, a UUID, a
bare date, a flag emoji or a country name are dropped — they name no
paper — and recorded in the output's ``dropped`` list with a reason.
Names are NFC-normalized before matching (the hub posts combining
hamza U+0654/U+0655, which otherwise breaks every Arabic match).

Evening editions: a title containing ``مسائي`` / ``المسائي`` (or
``evening``) is an evening edition of that paper, NOT a morning one:
the entry carries ``"edition": "evening"`` and the pages render
evening papers in a separate ``المسائية`` group inside the same
country section, never mixed into the morning list. (``المساء`` on
its own is a paper name, not an evening marker.)

Run from the repo root (or pass ``--out``)::

    python3 -m tbi.newspapers --out site/newspapers.json
    python3 -m tbi.newspapers --out site/newspapers.json --date 2026-11-12
    python3 -m tbi.newspapers --out site/newspapers.json --no-api
    python3 -m tbi.newspapers --out site/newspapers.json --write-empty
    python3 -m tbi.newspapers --out site/newspapers.json --watch
    python3 -m tbi.newspapers --out site/newspapers.json --force

Exit code is 0 whenever the file was written (even an empty-day file:
source failures are recorded in the file's ``sources`` list, not
raised) AND whenever a run correctly leaves the previous files alone
(watch: no change; guard: publish blocked; 0-entry run with a
previous good file) — that is a deliberate no-op, not a failure.
A non-zero exit means the file itself could not be written.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import html
import json
import os
import re
import sys
import tempfile
import unicodedata
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

try:
    from zoneinfo import ZoneInfo
except ImportError:  # Python < 3.9 — not expected (project needs >= 3.9)
    ZoneInfo = None  # type: ignore[assignment]

from . import scrape
from .scrape import Post

CAIRO_TZ = ZoneInfo("Africa/Cairo") if ZoneInfo is not None else timezone(timedelta(hours=2))

# Freshness window: TODAY ONLY (owner decision 2026-12-20). A paper
# whose latest verified issue is not dated today (Africa/Cairo) is
# not listed at all — its country shows «غير متوفر اليوم» instead.
# Weeklies therefore appear only on their publication day.
FALLBACK_LOOKBACK_DAYS = 0

# Shown for a country/section with no today-dated papers.
UNAVAILABLE_TODAY = "غير متوفر اليوم"

# How many recent messages the API path reads per source. The hub
# posts ~110 papers + headers a day, so 300 covers today + yesterday
# with headroom (metadata only, no downloads — still a tiny read).
API_FETCH_LIMIT = 300

# ---------------------------------------------------------------------------
# Sources
# ---------------------------------------------------------------------------

SOURCES = [
    {
        "key": "arabJournalism",
        "kind": "username",
        "label": "الصحافة العربية",
        "default_country": None,
    },
    {
        "key": "joinchat/VGPv_tnlgUJlNjdl",
        "kind": "invite",
        "invite_hash": "VGPv_tnlgUJlNjdl",
        "label": "الصحف اليومية - م.محمد",
        "default_country": None,
    },
    {
        "key": "+5XWeEDd4wUczZTQ0",
        "kind": "invite",
        "invite_hash": "5XWeEDd4wUczZTQ0",
        "label": "Egyptian Newspapers (الجرائد المصرية)",
        "default_country": "EG",
        "pending_join": True,
    },
]

# ---------------------------------------------------------------------------
# Countries, flags, regions
# ---------------------------------------------------------------------------

COUNTRIES = {
    "EG": {"name": "مصر", "flag": "🇪🇬", "region": "egypt"},
    "SA": {"name": "السعودية", "flag": "🇸🇦", "region": "gulf"},
    "AE": {"name": "الإمارات", "flag": "🇦🇪", "region": "gulf"},
    "QA": {"name": "قطر", "flag": "🇶🇦", "region": "gulf"},
    "KW": {"name": "الكويت", "flag": "🇰🇼", "region": "gulf"},
    "BH": {"name": "البحرين", "flag": "🇧🇭", "region": "gulf"},
    "OM": {"name": "عُمان", "flag": "🇴🇲", "region": "gulf"},
    "LB": {"name": "لبنان", "flag": "🇱🇧", "region": "arab"},
    "JO": {"name": "الأردن", "flag": "🇯🇴", "region": "arab"},
    "IQ": {"name": "العراق", "flag": "🇮🇶", "region": "arab"},
    "SY": {"name": "سوريا", "flag": "🇸🇾", "region": "arab"},
    "YE": {"name": "اليمن", "flag": "🇾🇪", "region": "arab"},
    "SD": {"name": "السودان", "flag": "🇸🇩", "region": "arab"},
    "LY": {"name": "ليبيا", "flag": "🇱🇾", "region": "arab"},
    "TN": {"name": "تونس", "flag": "🇹🇳", "region": "arab"},
    "DZ": {"name": "الجزائر", "flag": "🇩🇿", "region": "arab"},
    "MA": {"name": "المغرب", "flag": "🇲🇦", "region": "arab"},
    "PS": {"name": "فلسطين", "flag": "🇵🇸", "region": "arab"},
    "MR": {"name": "موريتانيا", "flag": "🇲🇷", "region": "arab"},
    "GB": {"name": "لندن", "flag": "🇬🇧", "region": "london"},
    "US": {"name": "أمريكا", "flag": "🇺🇸", "region": "other"},
}
UNKNOWN_COUNTRY = {"name": "غير محدد", "flag": "🌍", "region": "other"}

# Region display order on the /newspapers/ page.
REGION_ORDER = ["gulf", "london", "arab", "other"]
REGION_LABELS = {
    "gulf": "صحف خليجية",
    "london": "صحف لندن",
    "arab": "صحف عربية أخرى",
    "other": "صحف أخرى (غير محدد بلدها)",
}

# Per-country display order for the ``countries`` list in the output
# and the sub-link nav on the pages: Egypt first, then the Gulf states
# (Saudi, UAE, Qatar, Kuwait, Bahrain, Oman), then London, then the
# other Arab countries, then unknown (XX) last.
COUNTRY_ORDER = ["EG", "SA", "AE", "QA", "KW", "BH", "OM", "GB",
                 "LB", "JO", "IQ", "SY", "YE", "SD", "LY", "TN", "DZ", "MA",
                 "PS", "MR"]


def message_url_for_post(post: Post):
    """(post) -> (url, handle), the DIRECT link to that exact message.

    ``https://t.me/<handle>/<post_id>`` when the post's channel is a
    public username; ``https://t.me/c/<channel_id>/<post_id>`` (numeric
    id, ``-100`` prefix stripped) when the channel has no public
    username but its numeric id is known (API invite-link sources).
    Returns ``(None, None)`` when neither form can be built — the
    caller drops such a post instead of emitting a channel-page or
    broken link. ``handle`` is the public username, or ``None`` for the
    ``t.me/c/`` form.
    """
    handle = (post.channel or "").strip()
    if handle and "/" not in handle and not handle.startswith("+"):
        return f"https://t.me/{handle}/{post.post_id}", handle
    channel_id = getattr(post, "channel_id", None)
    if channel_id:
        digits = str(channel_id)
        if digits.startswith("-100"):
            digits = digits[4:]
        elif digits.startswith("-"):
            digits = digits[1:]
        if digits.isdigit():
            return f"https://t.me/c/{digits}/{post.post_id}", None
    return None, None

# ---------------------------------------------------------------------------
# Newspaper name -> country.
#
# Only UNAMBIGUOUS names live here. Ambiguous names (الأخبار: مصر ولبنان؛
# الوطن: قطر ومصر؛ العرب: قطر ولندن؛ الصباح: تونس والعراق) are deliberately
# absent — with no country hint in the post they classify as unknown
# (country XX) instead of being guessed. Longer, country-qualified names
# are matched before their short form (see classify()).
# ---------------------------------------------------------------------------

KNOWN_PAPERS = {
    # Egypt
    "الأهرام": "EG",
    "الأهرام المسائي": "EG",
    "الجمهورية": "EG",
    "المصري اليوم": "EG",
    "الشروق": "EG",
    "اليوم السابع": "EG",
    "الدستور": "EG",
    "الوفد": "EG",
    "الفجر": "EG",
    "روز اليوسف": "EG",
    "روزاليوسف": "EG",
    "أكتوبر": "EG",
    "المساء": "EG",
    "صوت الأمة": "EG",
    "الأهالي": "EG",
    "البوابة": "EG",
    "التحرير": "EG",
    "صباح الخير": "EG",
    "أخبار الرياضة": "EG",
    "أخبار اليوم": "EG",
    "الأهرام الرياضي": "EG",
    "الأهرام الاقتصادي": "EG",
    "الأهرام العربي": "EG",
    "آخر ساعة": "EG",
    "حواء": "EG",
    "الكواكب": "EG",
    "الشباب": "EG",
    "نصف الدنيا": "EG",
    "حريتي": "EG",
    "عقيدتي": "EG",
    "اللواء الإسلامي": "EG",
    "صوت الأزهر": "EG",
    "وطني": "EG",
    "فيتو": "EG",
    "المشهد": "EG",
    "المال": "EG",
    "البورصة": "EG",
    "العالم اليوم": "EG",
    "المصريون": "EG",
    "مانشيتات الصحف": "EG",
    # Gulf
    "الرياض": "SA",
    "عكاظ": "SA",
    "الجزيرة": "SA",
    "المدينة": "SA",
    "الاقتصادية": "SA",
    "الوطن السعودية": "SA",
    "الاتحاد": "AE",
    "البيان": "AE",
    "الإمارات اليوم": "AE",
    "القبس": "KW",
    "الراي": "KW",
    "الأنباء": "KW",
    "السياسة": "KW",
    "الشرق": "QA",
    "الراية": "QA",
    "الوطن القطرية": "QA",
    # London
    "الشرق الأوسط": "GB",
    "القدس العربي": "GB",
    # Other Arab
    "النهار": "LB",
    "الأخبار اللبنانية": "LB",
    "الديار": "LB",
    "الرأي": "JO",
    "الدستور الأردنية": "JO",
    "الغد": "JO",
    "المدى": "IQ",
    "الشروق التونسية": "TN",
    "الحياة الجديدة": "PS",
    "مكة": "SA",
    "اليوم": "SA",
    "البلاد": "SA",
    "الكأس": "QA",
    "الجريدة": "KW",
    "الوسط": "KW",
    "الشاهد": "KW",
    "كويت تايمز": "KW",
    "عرب تايمز": "US",
    # Live 2026-12-17 registry gaps: القدس (Palestine) was landing in
    # London/XX through hints, السياسية is Kuwait's السياسة variant,
    # and the English Gulf papers below were XX or split variants.
    "القدس": "PS",
    "السياسية": "KW",
    "gulf daily news": "BH",
    "bahrain dt": "BH",
    "bahrain the daily tribune": "BH",
    "kuwait times": "KW",
    "arab times": "KW",
    "qatar tribune": "QA",
    "qatar qt": "QA",
    # English / transliterated names, as the hub posts them (matched
    # case-insensitively — see normalize_arabic). Observed live
    # 2026-11-14 on the Arabic_News_Papers posts: "AKHBAR ELYOUM",
    # "alwafd", "AL ahram 14 11", "MASA 121338", "Saudi Gazette",
    # "Arab News", "QATAR GT".
    "al ahram": "EG",
    "alwafd": "EG",
    "al wafd": "EG",
    "akhbar elyoum": "EG",
    "akhbar al youm": "EG",
    "akhbar alyoum": "EG",
    "masa": "EG",
    "saudi gazette": "SA",
    "arab news": "SA",
    "gulf times": "QA",
    "qatar gt": "QA",
}

# Canonical display form for the English / transliterated names above
# (keyed by normalized name): title-casing alone would give "Alwafd"
# or "Qatar Gt", so the known form wins for display.
ENGLISH_DISPLAY = {
    "al ahram": "Al Ahram",
    "alwafd": "Al Wafd",
    "al wafd": "Al Wafd",
    "akhbar elyoum": "Akhbar Elyoum",
    "akhbar al youm": "Akhbar Elyoum",
    "akhbar alyoum": "Akhbar Elyoum",
    "masa": "Masa",
    "saudi gazette": "Saudi Gazette",
    "arab news": "Arab News",
    "gulf times": "Gulf Times",
    "qatar gt": "Qatar GT",
    "bahrain dt": "Bahrain Daily Tribune",
    "bahrain the daily tribune": "Bahrain Daily Tribune",
    "kuwait arab times": "Arab Times",
    "kuwait kuwait times": "Kuwait Times",
    "qatar qt": "Qatar Tribune",
}

# Same paper, different posted name -> one dedupe key (display name
# is kept as posted; only the latest-per-paper key is unified, so a
# stale variant can no longer sit beside today's issue: live
# 2026-12-17 "Bahrain Dt" Dec 17 + "Bahrain The Daily Tribune"
# Dec 15, "Kuwait Kuwait Times" + "كويت تايمز", "السياسة" +
# "السياسية", English transliterations beside the Arabic name).
# Keys and values are normalize_arabic() forms.
PAPER_ALIASES = {
    "bahrain dt": "bahrain daily tribune",
    "bahrain the daily tribune": "bahrain daily tribune",
    "kuwait kuwait times": "kuwait times",
    "كويت تايمز": "kuwait times",
    "kuwait arab times": "arab times",
    "السياسيه": "السياسه",
    "qatar gt": "gulf times",
    "qatar qt": "qatar tribune",
    "al ahram": "الاهرام",
    "alwafd": "الوفد",
    "al wafd": "الوفد",
    "akhbar elyoum": "اخبار اليوم",
    "akhbar al youm": "اخبار اليوم",
    "akhbar alyoum": "اخبار اليوم",
    "masa": "المساء",
    # Live 2026-12-18: the fallback channel posted today's الوفد as
    # "مصرى الوفد" while the hub's yesterday issue sat beside it as
    # "الوفد" — same paper, two entries, the stale one looking like
    # a missing today issue. The adjective forms are unified
    # generically in canonical_paper_key/classify below; these two
    # are spelled out so the live case is greppable.
    "مصري الوفد": "الوفد",
    "الوطن السعوديه": "الوطن",
    "الوطن القطريه": "الوطن",
    # Live 2026-12-26: fallback posted أخبار الأدب as bare "الادب"
    # beside the hub entry — same paper, two entries.
    "الادب": "اخبار الادب",
}

# Country adjectives a channel may glue onto a paper name, as a
# prefix ("مصرى الوفد", "الكويتية الأنباء") or a suffix ("الوفد
# المصرية", "الرياضية السعودية") — live 2026-12-18, fallback
# channel. Keys are normalize_arabic() forms (ة->ه, ى->ي, alefs
# folded). The adjective names the country, never the paper: it is
# stripped for display and for the dedupe key, EXCEPT when the whole
# title is a known paper whose name contains it ("المصري اليوم",
# "الوطن السعودية" — exact match in classify runs first, and
# canonical_paper_key checks the known-name set before stripping).
COUNTRY_ADJECTIVES = {
    "مصري": "EG", "مصريه": "EG", "المصري": "EG", "المصريه": "EG",
    "سعودي": "SA", "سعوديه": "SA", "السعودي": "SA", "السعوديه": "SA",
    "اماراتي": "AE", "اماراتيه": "AE", "الاماراتي": "AE", "الاماراتيه": "AE",
    "قطري": "QA", "قطريه": "QA", "القطري": "QA", "القطريه": "QA",
    "كويتي": "KW", "كويتيه": "KW", "الكويتي": "KW", "الكويتيه": "KW",
    "بحريني": "BH", "بحرينيه": "BH", "البحريني": "BH", "البحرينيه": "BH",
    "عماني": "OM", "عمانيه": "OM", "العماني": "OM", "العمانيه": "OM",
    "لبناني": "LB", "لبنانيه": "LB", "اللبناني": "LB", "اللبنانيه": "LB",
    "اردني": "JO", "اردنيه": "JO", "الاردني": "JO", "الاردنيه": "JO",
    "عراقي": "IQ", "عراقيه": "IQ", "العراقي": "IQ", "العراقيه": "IQ",
    "سوري": "SY", "سوريه": "SY", "السوري": "SY", "السوريه": "SY",
    "يمني": "YE", "يمنيه": "YE", "اليمني": "YE", "اليمنيه": "YE",
    "سوداني": "SD", "سودانيه": "SD", "السوداني": "SD", "السودانيه": "SD",
    "ليبي": "LY", "ليبيه": "LY", "الليبي": "LY", "الليبيه": "LY",
    "تونسي": "TN", "تونسيه": "TN", "التونسي": "TN", "التونسيه": "TN",
    "جزائري": "DZ", "جزائريه": "DZ", "الجزائري": "DZ", "الجزائريه": "DZ",
    "مغربي": "MA", "مغربيه": "MA", "المغربي": "MA", "المغربيه": "MA",
    "فلسطيني": "PS", "فلسطينيه": "PS", "الفلسطيني": "PS", "الفلسطينيه": "PS",
    "موريتاني": "MR", "موريتانيه": "MR", "الموريتاني": "MR", "الموريتانيه": "MR",
}


def canonical_paper_key(name: str) -> str:
    """Dedupe key for a paper name: normalized, alias-unified, with a
    glued-on country adjective stripped ("مصرى الوفد" / "الوفد
    المصرية" -> "الوفد") so the fallback channel's today issue
    replaces the hub's yesterday issue of the same paper instead of
    sitting beside it. A whole title that IS a known paper
    ("المصري اليوم") is never stripped."""
    norm = normalize_arabic(name)
    if norm in PAPER_ALIASES:
        return PAPER_ALIASES[norm]
    tokens = norm.split(" ")
    if len(tokens) >= 2 and norm not in {
            normalize_arabic(known) for known in KNOWN_PAPERS}:
        if tokens[0] in COUNTRY_ADJECTIVES:
            norm = " ".join(tokens[1:])
        elif tokens[-1] in COUNTRY_ADJECTIVES:
            norm = " ".join(tokens[:-1])
    return PAPER_ALIASES.get(norm, norm)

# Country hint words in a post's text/filename -> country. Checked only
# when the name itself is not in KNOWN_PAPERS (a hint never overrides a
# mapped name — "الشروق التونسية" is in the map as TN already).
COUNTRY_HINTS = [
    ("مصر", "EG"),
    ("مصرية", "EG"),
    ("القاهرة", "EG"),
    ("السعودية", "SA"),
    ("الرياض", "SA"),
    ("جدة", "SA"),
    ("الإمارات", "AE"),
    ("دبي", "AE"),
    ("أبوظبي", "AE"),
    ("ابوظبي", "AE"),
    ("قطر", "QA"),
    ("الدوحة", "QA"),
    ("الكويت", "KW"),
    ("البحرين", "BH"),
    ("المنامة", "BH"),
    ("عمان", "OM"),
    ("مسقط", "OM"),
    ("لبنان", "LB"),
    ("بيروت", "LB"),
    ("الأردن", "JO"),
    ("العراق", "IQ"),
    ("بغداد", "IQ"),
    ("سوريا", "SY"),
    ("دمشق", "SY"),
    ("اليمن", "YE"),
    ("صنعاء", "YE"),
    ("السودان", "SD"),
    ("الخرطوم", "SD"),
    ("ليبيا", "LY"),
    ("طرابلس", "LY"),
    ("تونس", "TN"),
    ("الجزائر", "DZ"),
    ("المغرب", "MA"),
    ("الرباط", "MA"),
    ("فلسطين", "PS"),
    ("القدس", "PS"),
    ("غزة", "PS"),
    ("رام الله", "PS"),
    ("موريتانيا", "MR"),
    ("نواكشوط", "MR"),
    ("لندن", "GB"),
    # English hint words (matched on the lower-cased normalized text).
    ("egypt", "EG"),
    ("egyptian", "EG"),
    ("saudi", "SA"),
    ("emirates", "AE"),
    ("uae", "AE"),
    ("qatar", "QA"),
    ("kuwait", "KW"),
    ("bahrain", "BH"),
    ("oman", "OM"),
    ("lebanon", "LB"),
    ("jordan", "JO"),
    ("iraq", "IQ"),
    ("syria", "SY"),
    ("yemen", "YE"),
    ("sudan", "SD"),
    ("libya", "LY"),
    ("tunisia", "TN"),
    ("algeria", "DZ"),
    ("morocco", "MA"),
    ("palestine", "PS"),
    ("mauritania", "MR"),
    ("london", "GB"),
]

# Country-name prefix of a title -> country. The hub posts papers as
# "COUNTRY PAPER" ("مصر الأهرام", "الأردن الدستور", "الإمارات الفجر",
# "QATAR GT", "Saudi Gazette"): a leading country word is the
# strongest signal and is checked BEFORE the paper-name map, so a
# qualified name is never misread through its short form ("الدستور"
# alone is Egyptian, "الأردن الدستور" is Jordanian). Keys are
# NORMALIZED forms (see normalize_arabic: "الإمارات" -> "الامارات",
# "عُمان" -> "عمان", lower-cased Latin) and are matched at the start
# of the title on a word boundary. Multi-word forms ("saudi arabia")
# are tried longest-first.
COUNTRY_PREFIXES = [
    ("السعوديه", "SA"),
    ("الامارات", "AE"),
    ("الكويت", "KW"),
    ("البحرين", "BH"),
    ("السودان", "SD"),
    ("الجزاير", "DZ"),
    ("المغرب", "MA"),
    ("فلسطين", "PS"),
    ("موريتانيا", "MR"),
    ("الاردن", "JO"),
    ("العراق", "IQ"),
    ("سوريا", "SY"),
    ("اليمن", "YE"),
    ("ليبيا", "LY"),
    ("تونس", "TN"),
    ("لبنان", "LB"),
    ("عمان", "OM"),
    ("قطر", "QA"),
    ("مصر", "EG"),
    ("لندن", "GB"),
    ("saudi arabia", "SA"),
    ("egyptian", "EG"),
    ("emirates", "AE"),
    ("palestine", "PS"),
    ("mauritania", "MR"),
    ("algeria", "DZ"),
    ("morocco", "MA"),
    ("lebanon", "LB"),
    ("jordan", "JO"),
    ("tunisia", "TN"),
    ("bahrain", "BH"),
    ("egypt", "EG"),
    ("saudi", "SA"),
    ("qatar", "QA"),
    ("kuwait", "KW"),
    ("oman", "OM"),
    ("iraq", "IQ"),
    ("syria", "SY"),
    ("yemen", "YE"),
    ("sudan", "SD"),
    ("libya", "LY"),
    ("uae", "AE"),
    ("london", "GB"),
]

# Every normalized country word (for the "title is only a country
# name" junk check): a bare "مصر" / "Qatar" names no paper.
_COUNTRY_WORDS = frozenset(word for word, _ in COUNTRY_PREFIXES)

# Words that mark an EVENING edition of a paper ("الأهرام المسائي").
# "المساء" on its own is a paper name, not a marker — it is NOT here.
EVENING_WORDS = ("المسائي", "مسائي", "evening")

# Lines that are section headers, not paper names (the fallback channel
# posts "جرايد مصر" and then the files follow).
HEADER_LINES = (
    "جرايد مصر",
    "جرائد مصر",
    "جرايد",
    "جرائد",
    "صحف",
    "الصحف",
    "صحف اليوم",
    "صحف مصر",
    "جرائد اليوم",
)

_ARABIC_DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩", "0123456789")
_ARABIC_MONTHS = {
    "يناير": 1,
    "فبراير": 2,
    "مارس": 3,
    "أبريل": 4,
    "ابريل": 4,
    "مايو": 5,
    "يونيو": 6,
    "يوليو": 7,
    "أغسطس": 8,
    "اغسطس": 8,
    "سبتمبر": 9,
    "أكتوبر": 10,
    "اكتوبر": 10,
    "نوفمبر": 11,
    "ديسمبر": 12,
}
_EN_MONTHS = {
    "jan": 1, "january": 1,
    "feb": 2, "february": 2,
    "mar": 3, "march": 3,
    "apr": 4, "april": 4,
    "may": 5,
    "jun": 6, "june": 6,
    "jul": 7, "july": 7,
    "aug": 8, "august": 8,
    "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10,
    "nov": 11, "november": 11,
    "dec": 12, "december": 12,
}
_EN_MONTH_NAMES = "|".join(sorted(_EN_MONTHS, key=len, reverse=True))
_ARABIC_WEEKDAYS = (
    "السبت", "الأحد", "الاحد", "الاثنين", "الإثنين", "الثلاثاء",
    "الأربعاء", "الاربعاء", "الخميس", "الجمعة",
)
_EN_WEEKDAYS = (
    "Saturday", "Sunday", "Monday", "Tuesday", "Wednesday",
    "Thursday", "Friday", "Sat", "Sun", "Mon", "Tue", "Wed", "Thu", "Fri",
)
_DATE_NUM_RE = re.compile(
    r"(\d{1,2})[\s/\-.]+(\d{1,2})[\s/\-.]+(\d{4})"
)
# ISO order (2026-12-17) and two-digit years (17-12-26, 14/12/26 —
# the fallback channel's own header form, live 2026-12-17). The
# two-digit form is only trusted through the post-date proximity
# check in entry_for_date, never on its own.
_DATE_ISO_RE = re.compile(r"(\d{4})[\s/\-.]+(\d{1,2})[\s/\-.]+(\d{1,2})")
_DATE_NUM2_RE = re.compile(
    r"(?<!\d)(\d{1,2})[\s/\-.]+(\d{1,2})[\s/\-.]+(\d{2})(?!\d)"
)
_DATE_EN2_RE = re.compile(
    r"(\d{1,2})\s+(" + _EN_MONTH_NAMES + r")\s+(\d{2})(?!\d)", re.IGNORECASE
)
_DATE_AR_RE = re.compile(
    r"(\d{1,2})\s+(" + "|".join(_ARABIC_MONTHS) + r")\s+(\d{4})"
)
_DATE_EN_RE = re.compile(
    r"(\d{1,2})\s+(" + _EN_MONTH_NAMES + r")\s+(\d{4})", re.IGNORECASE
)
_DATE_EN_RE2 = re.compile(
    r"(" + _EN_MONTH_NAMES + r")\s+(\d{1,2}),?\s+(\d{4})", re.IGNORECASE
)
# Day + month with NO year ("14 نوفمبر", "14 Nov") — not a paper date,
# so only used for stripping in clean_filename, never for dating.
_DATE_AR_SHORT_RE = re.compile(
    r"(\d{1,2})\s+(" + "|".join(_ARABIC_MONTHS) + r")(?!\s*\d)", re.IGNORECASE
)
_DATE_EN_SHORT_RE = re.compile(
    r"(\d{1,2})\s+(" + _EN_MONTH_NAMES + r")\b", re.IGNORECASE
)
_DATE_EN_SHORT_RE2 = re.compile(
    r"\b(" + _EN_MONTH_NAMES + r")\s+(\d{1,2})\b", re.IGNORECASE
)
_WEEKDAY_RE = re.compile(
    r"(?<!\S)(?:" + "|".join(_ARABIC_WEEKDAYS + _EN_WEEKDAYS) + r")(?!\S)",
    re.IGNORECASE,
)
# Combining marks the hub actually posts (U+0654 hamza above, U+0655
# hamza below — "الأردن" is alef + U+0654, not precomposed "أ"):
# NFC composes them, the regex below strips any that survive.
_DIACRITICS_RE = re.compile(r"[\u064b-\u0655\u0640]")
_INVISIBLE_RE = re.compile(r"[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\u00ad]")
_EMOJI_RE = re.compile(
    "[\U0001F000-\U0001FAFF\u2600-\u27BF\u2B00-\u2BFF\u2190-\u21FF"
    "\u2300-\u23FF\u203C\u2049\u00A9\u00AE\u3030\u303D\uFE0F\u200D]"
)
_URL_RE = re.compile(r"(https?://|www\.|t\.me|\bt\s+me\b|joinchat)", re.IGNORECASE)
_UUID_RE = re.compile(
    r"\b[0-9a-fA-F]{8}[ \-]?[0-9a-fA-F]{4}[ \-]?[0-9a-fA-F]{4}"
    r"[ \-]?[0-9a-fA-F]{4}[ \-]?[0-9a-fA-F]{12}\b"
)
_EVENING_RE = re.compile(
    r"(?<!\S)(?:المسائي|مسائي|evening)(?!\S)", re.IGNORECASE
)


def _norm_digits(text: str) -> str:
    return (text or "").translate(_ARABIC_DIGITS)


def _strip_invisible(text: str) -> str:
    """NFC-compose (alef + combining hamza -> precomposed أ/إ) and drop
    invisible characters (LRM/RLM, zero-width, BOM)."""
    text = unicodedata.normalize("NFC", text or "")
    return _INVISIBLE_RE.sub("", text)


def normalize_arabic(text: str) -> str:
    """Normalize Arabic for name matching: NFC, digits, alef forms,
    diacritics, lower-cased Latin (so "AKHBAR ELYOUM" matches
    "akhbar elyoum")."""
    text = _strip_invisible(text or "")
    text = _norm_digits(text)
    text = _DIACRITICS_RE.sub("", text)
    text = re.sub(r"[أإآٱ]", "ا", text)
    text = text.replace("ة", "ه").replace("ى", "ي")
    text = re.sub(r"\s+", " ", text).strip().lower()
    return text


def explicit_date_candidates(text: str, post_date=None) -> list:
    """Every date written IN the text, in text order (deduplicated).

    Full dates: ``17-12-2026`` / ``17/12/2026`` (day first — the
    Arabic convention), ISO ``2026-12-17``, two-digit years
    ``17-12-26`` / ``14/12/26`` / ``17 Dec 26``, Arabic months
    (``17 ديسمبر 2026``, Arabic-Indic digits included) and English
    months (``17 Dec 2026`` / ``Dec 17, 2026``). Day + month with no
    year (``17 ديسمبر``, ``17 Dec``) is included only when
    ``post_date`` is given, with the year inferred as the one
    closest to the post date. Invalid dates are skipped, never
    guessed. Order is by position in the text, NOT by pattern type:
    the old parser tried numeric dates across the whole caption
    first, so a stale numeric section-header date beat the paper's
    own Arabic filename date (live 2026-12-17 Egypt batch).
    """
    if not text:
        return []
    text = _norm_digits(text)
    found = []  # (position, date)

    def _add(pos, year, month, day):
        try:
            found.append((pos, date(year, month, day)))
        except ValueError:
            pass

    for m in _DATE_ISO_RE.finditer(text):
        _add(m.start(), int(m.group(1)), int(m.group(2)), int(m.group(3)))
    for m in _DATE_NUM_RE.finditer(text):
        _add(m.start(), int(m.group(3)), int(m.group(2)), int(m.group(1)))
    for m in _DATE_NUM2_RE.finditer(text):
        _add(m.start(), 2000 + int(m.group(3)), int(m.group(2)),
             int(m.group(1)))
    for m in _DATE_AR_RE.finditer(text):
        _add(m.start(), int(m.group(3)), _ARABIC_MONTHS[m.group(2)],
             int(m.group(1)))
    for m in _DATE_EN_RE.finditer(text):
        _add(m.start(), int(m.group(3)),
             _EN_MONTHS[m.group(2).lower()], int(m.group(1)))
    for m in _DATE_EN_RE2.finditer(text):
        _add(m.start(), int(m.group(3)),
             _EN_MONTHS[m.group(1).lower()], int(m.group(2)))
    for m in _DATE_EN2_RE.finditer(text):
        _add(m.start(), 2000 + int(m.group(3)),
             _EN_MONTHS[m.group(2).lower()], int(m.group(1)))
    if post_date is not None:
        short = []
        for m in _DATE_AR_SHORT_RE.finditer(text):
            short.append((m.start(), _ARABIC_MONTHS[m.group(2)],
                          int(m.group(1))))
        for m in _DATE_EN_SHORT_RE.finditer(text):
            short.append((m.start(), _EN_MONTHS[m.group(2).lower()],
                          int(m.group(1))))
        for m in _DATE_EN_SHORT_RE2.finditer(text):
            short.append((m.start(), _EN_MONTHS[m.group(1).lower()],
                          int(m.group(2))))
        for pos, month, day in short:
            # Year closest to the post date (Dec/Jan boundary safe).
            best = None
            for year in (post_date.year - 1, post_date.year,
                         post_date.year + 1):
                try:
                    cand = date(year, month, day)
                except ValueError:
                    continue
                if best is None or abs((cand - post_date).days) < \
                        abs((best - post_date).days):
                    best = cand
            if best is not None:
                found.append((pos, best))
    found.sort(key=lambda pd: pd[0])
    out = []
    for _pos, cand in found:
        if cand not in out:
            out.append(cand)
    return out


def parse_explicit_date(text: str):
    """The first date written IN the post/filename -> date, or None.

    Kept for callers that only need one date (junk detection);
    :func:`entry_for_date` uses :func:`explicit_date_candidates`.
    """
    candidates = explicit_date_candidates(text)
    return candidates[0] if candidates else None


def post_cairo_date(post: Post):
    """A preview/API post's ``date`` (ISO, UTC) -> its Africa/Cairo date."""
    if not post.date:
        return None
    try:
        dt = datetime.fromisoformat(post.date.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(CAIRO_TZ).date()


def _title_case_latin(name: str) -> str:
    """Uniform-case Latin titles -> Title Case: "AKHBAR ELYOUM" ->
    "Akhbar Elyoum", "alwafd" -> "Alwafd". Mixed-case titles ("Saudi
    Gazette", "AL ahram") are left alone — the known-name display map
    in :func:`classify` canonicalizes those."""
    ascii_letters = [c for c in name if c.isascii() and c.isalpha()]
    if not ascii_letters:
        return name
    if all(c.isupper() for c in ascii_letters) or all(c.islower() for c in ascii_letters):
        return name.title()
    return name


def clean_filename(filename: str) -> str:
    """'الأهرام 12-11-2026.pdf' -> 'الأهرام' (name candidate, no date/ext).

    Also strips what the hub actually posts around names (observed
    live 2026-11-14): English dates ("14 Nov 2026"), trailing number
    runs ("الجزيرة 13", "MASA 121338", "AL ahram 14 11"), weekday
    names, "عدد" / "ليوم" filler words, edition markers in
    parentheses ("(ط2)"), emojis, a trailing single Latin letter
    ("Al Ahram m"), and invisible characters. A title that is only a
    URL is not a name at all and cleans to "" (see
    :func:`junk_reason`)."""
    name = _strip_invisible(filename or "")
    name = re.sub(r"\.[A-Za-z0-9]{2,5}$", "", name.strip())
    if _URL_RE.search(name):
        return ""
    name = _EMOJI_RE.sub(" ", name)
    name = _norm_digits(name)
    # Separators first: "12_11_2026" must become "12 11 2026" BEFORE the
    # date patterns run, or the date is never recognised as a date.
    name = re.sub(r"[_\-\.]+", " ", name)
    name = _DATE_ISO_RE.sub(" ", name)
    name = _DATE_NUM_RE.sub(" ", name)
    name = _DATE_NUM2_RE.sub(" ", name)
    name = _DATE_EN2_RE.sub(" ", name)
    name = _DATE_AR_RE.sub(" ", name)
    name = _DATE_EN_RE.sub(" ", name)
    name = _DATE_EN_RE2.sub(" ", name)
    name = _DATE_AR_SHORT_RE.sub(" ", name)
    name = _DATE_EN_SHORT_RE.sub(" ", name)
    name = _DATE_EN_SHORT_RE2.sub(" ", name)
    name = re.sub(r"\b(pdf|PDF)\b", " ", name)
    # Filler words that are never part of a paper name.
    name = re.sub(r"(?<!\S)(?:عدد|ليوم)(?!\S)", " ", name)
    name = _WEEKDAY_RE.sub(" ", name)
    name = re.sub(r"\([^)]*\)", " ", name)
    name = re.sub(r"\s+", " ", name).strip()
    # Leading/trailing pure-number tokens ("13", "14 11", "121338").
    tokens = name.split(" ") if name else []
    while tokens and tokens[0].isdigit():
        tokens.pop(0)
    while tokens and tokens[-1].isdigit():
        tokens.pop()
    # Trailing single Latin letter ("Al Ahram m").
    if tokens and re.fullmatch(r"[A-Za-z]", tokens[-1]):
        tokens.pop()
    name = " ".join(t.rstrip("+") for t in tokens if t.rstrip("+"))
    for prefix in ("صحيفة ", "جريدة ", "جريده ", "صحيفه "):
        if name.startswith(prefix):
            name = name[len(prefix):].strip()
            break
    name = re.sub(r"\s+", " ", name).strip(" -–—•·")
    return _title_case_latin(name)


def junk_reason(raw_name: str):
    """(raw title) -> None when it can name a paper, else a short
    reason it must be dropped: "url" (invite/Telegram link),
    "uuid" (a bare UUID), "bare_date" (only a date), "header" (a
    section header like "صحف اليوم", incl. the emoji-decorated ones),
    "flag_or_emoji_only" (a lone flag emoji — the hub's per-country
    section marker), "country_only" (a bare country name), "empty".
    Anything this is unsure about returns None — the title is kept
    and recorded in ``unmatched`` instead of dropped."""
    raw = _strip_invisible(raw_name or "")
    if not raw.strip():
        return "empty"
    if _URL_RE.search(raw):
        return "url"
    if _UUID_RE.search(raw) or re.fullmatch(
            r"[0-9a-fA-F]{32}", re.sub(r"[\s\-]", "", raw.strip())):
        return "uuid"
    cleaned = clean_filename(raw)
    if not cleaned:
        if parse_explicit_date(raw) is not None:
            return "bare_date"
        if not _EMOJI_RE.sub("", raw).strip(" \t\r\n-–—•*·"):
            return "flag_or_emoji_only"
        return "empty"
    if _is_header_line(cleaned):
        return "header"
    if normalize_arabic(cleaned) in _COUNTRY_WORDS:
        return "country_only"
    return None


def is_evening_edition(display: str) -> bool:
    """True when the title marks an EVENING edition ("الأهرام
    المسائي", "evening"). "المساء" on its own is a paper name, not a
    marker, and does not match."""
    return bool(_EVENING_RE.search(normalize_arabic(display or "")))


def _is_header_line(line: str) -> bool:
    norm = normalize_arabic(line)
    return any(norm == normalize_arabic(h) or norm.startswith(normalize_arabic(h) + " ") for h in HEADER_LINES)


def extract_names(post: Post, dropped: list | None = None) -> list[str]:
    """Paper-name candidates from one post, best first.

    Document filenames first (the hub puts the paper name on the file),
    then the post text's first content line. Header-only lines
    ("جرايد مصر") are skipped — they name no paper. Junk titles (a
    URL, a UUID, a bare date, a lone flag emoji, a section header) are
    skipped and, when ``dropped`` is given, recorded there as
    ``{"name": raw, "reason": ...}`` so the run report shows what was
    dropped instead of silently losing it. A post with no file and no
    name line yields no candidate.
    """
    names: list[str] = []
    for f in post.files:
        if f.kind != "document":
            continue
        reason = junk_reason(f.filename)
        if reason is not None:
            if dropped is not None:
                dropped.append({"name": f.filename, "reason": reason})
            continue
        cleaned = clean_filename(f.filename)
        if cleaned and cleaned not in names:
            names.append(cleaned)
    for line in (post.text or "").splitlines():
        line = line.strip(" \t\r\n-–—•*")
        if not line or _is_header_line(line):
            continue
        reason = junk_reason(line)
        if reason is not None:
            if dropped is not None:
                dropped.append({"name": line, "reason": reason})
            continue
        # First content line only: later lines are usually the date,
        # a caption, or a link — not the paper name.
        cleaned = clean_filename(line)
        if cleaned and cleaned not in names:
            names.append(cleaned)
        break
    return names


def _drop_first_word(display: str) -> str:
    parts = display.split(" ", 1)
    return parts[1].strip() if len(parts) == 2 else display


def _strip_country_prefix(display: str, prefix_word: str, remainder_norm: str) -> str:
    """Drop the leading country word from the display name: the country
    is shown by the section the paper sits in, so "الأردن الدستور" ->
    "الدستور", "عُمان عُمان" -> "عُمان", "الإمارات الإمارات اليوم" ->
    "الإمارات اليوم", "لندن العربي الجديد" -> "العربي الجديد". Kept
    only when the remainder is Latin-only ("Qatar Tribune" — the
    paper's full name includes the country), so no real name is ever
    shortened by guessing. (Whole-title known names such as "الإمارات
    اليوم" never reach this function — the exact match in
    :func:`classify` runs first.)"""
    if not remainder_norm:
        return display
    has_arabic = any("\u0600" <= c <= "\u06FF" for c in remainder_norm)
    if has_arabic or remainder_norm == prefix_word:
        return _drop_first_word(display)
    return display


def _norm_exact(text: str) -> str:
    """Light normalization for EXACT name matching: NFC + strip +
    lower-case only — alef forms are NOT folded, so "الرأي" (Jordan)
    and "الراي" (Kuwait), which differ only in أ vs ا, stay distinct.
    (normalize_arabic folds them together, so it cannot be used for
    exact matches of those two names.)"""
    return _strip_invisible(text or "").strip().lower()


def classify(raw_name: str, context_text: str = "", default_country=None):
    """(raw_name) -> (display name, country code).

    Order: exact known name (the WHOLE title is the paper, so a
    country word inside it is never stripped) -> leading country
    prefix ("الأردن الدستور" -> JO — the prefix wins over the paper
    map) -> known name contained in the title (longest first) ->
    country hint in the name/context -> source default country ->
    unknown ("XX"). A hint never overrides a mapped name, and a
    prefix never overrides an exact known name ("الإمارات اليوم" stays
    the UAE paper, it does not become "اليوم").
    """
    display = clean_filename(raw_name) or raw_name.strip()
    display = _strip_invisible(display)
    canonical = ENGLISH_DISPLAY.get(normalize_arabic(display))
    if canonical:
        display = canonical
    norm = normalize_arabic(display)
    # 1. Exact known name (NFC-only comparison, so "الرأي" Jordan and
    #    "الراي" Kuwait stay distinct — see _norm_exact).
    exact = _norm_exact(display)
    # Exact pass over ALL names first: a single interleaved loop let
    # the normalized match for "الراي" (KW, earlier in the map) beat
    # the exact match for "الرأي" (JO) — bare الرأي classified Kuwaiti.
    for known, code in KNOWN_PAPERS.items():
        if _norm_exact(known) == exact:
            return display, code
    for known, code in KNOWN_PAPERS.items():
        if normalize_arabic(known) == norm and any("\u0600" <= c <= "\u06FF" for c in known):
            return known, code
    # 1b. Country adjective glued onto the name, prefix or suffix
    # ("مصرى الوفد" — the fallback channel's live 2026-12-18 form
    # for today's الوفد — "الوفد المصرية", "الكويتية الأنباء"): the
    # adjective is the country, the remainder is the paper. Exact
    # known names already returned above, so "المصري اليوم" and
    # "الوطن السعودية" are never shortened here. The remainder is
    # canonicalized to its known display form when it has one.
    _tokens = norm.split(" ")
    if len(_tokens) >= 2 and (_tokens[0] in COUNTRY_ADJECTIVES
                              or _tokens[-1] in COUNTRY_ADJECTIVES):
        if _tokens[0] in COUNTRY_ADJECTIVES:
            _code = COUNTRY_ADJECTIVES[_tokens[0]]
            _remainder_norm = " ".join(_tokens[1:])
            _remainder = _drop_first_word(display)
        else:
            _code = COUNTRY_ADJECTIVES[_tokens[-1]]
            _remainder_norm = " ".join(_tokens[:-1])
            _remainder = " ".join(display.split(" ")[:-1]).strip()
        for known, _known_code in KNOWN_PAPERS.items():
            if _norm_exact(known) == _norm_exact(_remainder):
                return known, _code
        for known, _known_code in KNOWN_PAPERS.items():
            if normalize_arabic(known) == _remainder_norm and any(
                    "\u0600" <= c <= "\u06FF" for c in known):
                return known, _code
        return _remainder, _code
    # 2. Leading country prefix (longest form first: "saudi arabia"
    #    before "saudi").
    for word, code in sorted(COUNTRY_PREFIXES, key=lambda wc: -len(wc[0])):
        if norm.startswith(word + " "):
            remainder = norm[len(word) + 1:]
            return _strip_country_prefix(display, word, remainder), code
    # 3. Known name contained in the title (longest first: "الشرق
    #    الأوسط" must win over "الشرق", "الشروق التونسية" over
    #    "الشروق"). Only a known name CONTAINED in the raw name counts
    #    — never the reverse.
    for known in sorted(KNOWN_PAPERS, key=len, reverse=True):
        if normalize_arabic(known) in norm:
            return display, KNOWN_PAPERS[known]
    # 4. Country hint in the name/context.
    haystack = normalize_arabic(display + " " + (context_text or ""))
    for word, code in COUNTRY_HINTS:
        if normalize_arabic(word) in haystack:
            return display, code
    if default_country:
        return display, default_country
    return display, "XX"


def entry_for_date(post: Post, raw_name: str, today: date, source: dict,
                   context_country=None):
    """One candidate name -> a newspaper entry, or None (not today's paper).

    The entry's date is the explicit date written on the FILE first
    (the paper's own label), else in the post text, else the post's
    Cairo (message) date. Among the explicit candidates the latest
    plausible one wins (<= 1 day after the post date — an evening /
    next-day edition posted tonight), so a stale section-header date
    in the caption can no longer beat the paper's own date. An
    explicit date older than yesterday is kept as the paper's true
    date (the today+yesterday window then drops it) — an old issue
    reposted today is NEVER relabelled with today's message date.
    Only papers dated ``today`` are kept by this call; collect()
    calls it for today and yesterday. ``context_country`` is the
    country of the section header preceding the post in its channel
    (see entries_from_posts); it only fills an otherwise-unknown
    (XX) classification, never overrides a known name or prefix.
    The entry's ``url`` is the DIRECT message link built from the
    post's own ``post_id`` + handle/channel id (see
    :func:`message_url_for_post`) — never ``post.url`` verbatim, and
    never a bare channel page. A post with no buildable direct link
    yields no entry. The entry also carries ``post_id`` and ``handle``
    so the link can be rebuilt and verified downstream.
    """
    post_date = post_cairo_date(post)
    if post_date is None:
        return None
    candidates = explicit_date_candidates(
        " ".join(f.filename for f in post.files), post_date)
    if not candidates:
        candidates = explicit_date_candidates(post.text or "", post_date)
    plausible = [c for c in candidates
                 if c <= post_date + timedelta(days=1)]
    if plausible:
        paper_date = max(plausible)
    elif candidates:
        # Only future dates (> tomorrow): a misparsed number, not an
        # issue date — fall back to the message date.
        paper_date = post_date
    else:
        paper_date = post_date
    if paper_date != today:
        return None
    url, handle = message_url_for_post(post)
    if url is None:
        return None
    name, code = classify(raw_name, post.text or "", source.get("default_country"))
    if code == "XX" and context_country in COUNTRIES:
        code = context_country
    info = COUNTRIES.get(code, UNKNOWN_COUNTRY)
    return {
        "name": name,
        "country": code,
        "country_name": info["name"],
        "flag": info["flag"],
        "region": info["region"],
        "edition": "evening" if is_evening_edition(name) else "morning",
        "date": paper_date.isoformat(),
        "url": url,
        "handle": handle,
        "post_id": post.post_id,
        "source": source["key"],
    }


def _opaque_entry_id(entry: dict) -> str:
    """Stable opaque id for a published entry (source-hiding).

    Derived from the internal direct-message URL, which is itself
    never published; the hash lets the watch diff published vs fresh
    entries without the public file carrying the source handle, the
    post id, or an invite link."""
    url = entry.get("url") or ""
    if url:
        return hashlib.sha256(url.encode("utf-8")).hexdigest()[:16]
    seed = "|".join(str(entry.get(k) or "") for k in ("name", "country", "date", "edition"))
    return hashlib.sha256(seed.encode("utf-8")).hexdigest()[:16]


def _published_entry(entry: dict) -> dict:
    """The public shape of one entry: paper name/country/date only.

    Source-hiding (owner rule 2026-12-22, unified to newspapers
    2026-12-23): no url, handle, post_id, or source key ever reaches
    newspapers.json or the rendered pages. Internal entries keep
    those fields for collection/dedupe; only this stripped copy is
    published."""
    return {
        "id": _opaque_entry_id(entry),
        "name": entry["name"],
        "country": entry["country"],
        "country_name": entry["country_name"],
        "flag": entry["flag"],
        "region": entry["region"],
        "edition": entry.get("edition", "morning"),
        "date": entry["date"],
    }


def _published_sources(source_reports: list[dict]) -> list[dict]:
    """Public source reports: opaque key/label, status and counts.

    The internal key is the channel handle (or an invite link) and
    the label is the source's name — neither is published. Detail
    text is dropped too: exception strings can embed the handle."""
    out = []
    for i, r in enumerate(source_reports or [], start=1):
        if not isinstance(r, dict):
            continue
        out.append({
            "key": f"s{i}",
            "label": f"مصدر {i}",
            "status": r.get("status") or "",
            "posts_seen": r.get("posts_seen") or 0,
            "entries": r.get("entries") or 0,
            "detail": "",
        })
    return out


# Private id->post mapping for direct newspaper download, filled by
# build_data from the deduped entries, sent by post_newspaper_map().
_PRIVATE_MAP: list[dict] = []


def post_newspaper_map() -> int:
    """POST the private mapping to the bot Worker (KV news:<id>,
    36h TTL) so /api/newspaper?id=... can mint a download token.
    Best-effort: no token (local run) or a failed POST only warns —
    the pages still publish and the route answers an honest 404
    until the next run refreshes the mapping. Returns items sent."""
    token = (os.environ.get("LIVE_SYNC_TOKEN") or "").strip()
    if not token or not _PRIVATE_MAP:
        return 0
    import urllib.error
    import urllib.request
    base = (os.environ.get("RLIBOOK_BOT_URL") or
            "https://rlibook-bot.mohamedyou1357.workers.dev").rstrip("/")
    body = json.dumps({"items": _PRIVATE_MAP}).encode("utf-8")
    req = urllib.request.Request(
        base + "/api/newspaper-map", data=body, method="POST",
        headers={
            "User-Agent": "RliBook/1.0 (+https://rlibook.tech)",
            "Accept": "*/*",
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        })
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            payload = json.loads(resp.read().decode("utf-8") or "{}")
        sent = int(payload.get("stored") or 0)
        print(f"newspaper-map: stored {sent} private mapping(s)")
        return sent
    except Exception as exc:  # never fail the publish on the map
        print(f"::warning::newspaper-map POST failed ({exc}) — "
              "direct download refreshes next run", flush=True)
        return 0


def build_data(today: date, entries: list[dict], source_reports: list[dict], generated_at=None, dropped: list[dict] | None = None) -> dict:
    """Assemble the output file: Egypt first, others grouped by region.

    De-duplicates on (name, country, date, edition) — the same paper
    posted twice (hub + fallback) keeps its first (newest) link, but
    the same name in two countries ("الأيام" in Bahrain AND Palestine)
    stays two entries. Unmatched names (country XX) are kept in the
    listing AND in ``unmatched`` so the name map can grow from real
    posts. ``dropped`` records junk titles skipped during extraction
    (URL / UUID / bare date / header / flag-only) with their reason,
    so nothing disappears silently. ``countries`` lists every country
    with at least one paper today (Egypt first, then Gulf, London,
    other Arab, unknown last) with its flag, Arabic name and count —
    the pages render one sub-link / section per country from it.
    """
    seen: set[tuple[str, str, str, str]] = set()
    _PRIVATE_MAP.clear()
    egypt: list[dict] = []
    other: list[dict] = []
    unmatched: list[str] = []
    for entry in entries:
        key = (canonical_paper_key(entry["name"]), entry["country"],
               entry["date"], entry.get("edition", "morning"))
        if key in seen:
            continue
        seen.add(key)
        # Direct download (2026-12-26): keep the private id->post
        # mapping in memory only; post_newspaper_map() sends it to
        # the bot Worker (KV, 36h TTL). Never published. Entries
        # from private channels have no public handle and cannot
        # be resolved by /api/bot-dl — they stay unmapped (honest
        # 404 from /api/newspaper, never a source link).
        if entry.get("handle") and entry.get("post_id"):
            _PRIVATE_MAP.append({
                "id": _opaque_entry_id(entry),
                "h": entry["handle"],
                "p": entry["post_id"],
                "f": "pdf",
                # Display name + date for the download filename
                # (2026-12-26: files arrived as book-<postid>).
                "n": entry["name"],
                "d": entry["date"],
            })
        if entry["country"] == "XX" and entry["name"] not in unmatched:
            unmatched.append(entry["name"])
        (egypt if entry["region"] == "egypt" else other).append(_published_entry(entry))
    egypt.sort(key=lambda e: normalize_arabic(e["name"]))
    other.sort(key=lambda e: (REGION_ORDER.index(e["region"]), normalize_arabic(e["name"])))

    def _country_rank(code: str) -> int:
        if code in COUNTRY_ORDER:
            return COUNTRY_ORDER.index(code)
        return len(COUNTRY_ORDER)  # XX (unknown) and anything else: last

    counts: dict[str, int] = {}
    for entry in egypt + other:
        counts[entry["country"]] = counts.get(entry["country"], 0) + 1
    countries = [
        {"code": code,
         "name": COUNTRIES.get(code, UNKNOWN_COUNTRY)["name"],
         "flag": COUNTRIES.get(code, UNKNOWN_COUNTRY)["flag"],
         "count": counts[code]}
        for code in sorted(counts, key=_country_rank)
    ]
    unavailable = [
        {"code": code, "name": COUNTRIES[code]["name"],
         "flag": COUNTRIES[code]["flag"], "count": 0,
         "note": UNAVAILABLE_TODAY}
        for code in COUNTRY_ORDER + [c for c in COUNTRIES
                                     if c not in COUNTRY_ORDER]
        if counts.get(code, 0) == 0
    ]
    dropped_out: list[dict] = []
    seen_dropped: set[tuple] = set()
    for d in dropped or []:
        dkey = (d.get("name"), d.get("reason"))
        if dkey in seen_dropped:
            continue
        seen_dropped.add(dkey)
        # A dropped "name" can itself be a source link (a post whose
        # text was the invite URL) — never publish it.
        _dname = d.get("name") or ""
        if re.search(r"t\.me/|https?://|@[A-Za-z0-9_]{4,}", _dname):
            _dname = ""
        dropped_out.append({"name": _dname, "reason": d.get("reason")})
    return {
        "version": 2,
        "date": today.isoformat(),
        "generated_at": (generated_at or datetime.now(timezone.utc)).isoformat(),
        "sources": _published_sources(source_reports),
        "egypt": egypt,
        "other": other,
        "countries": countries,
        "unavailable_countries": unavailable,
        "empty": not egypt and not other,
        "unmatched": unmatched,
        "dropped": dropped_out,
    }


# Flag emoji -> country code, for the hub's per-country section
# header posts (a lone 🇪🇬 / 🇸🇦 / ... message before each batch).
_FLAG_TO_COUNTRY = {info["flag"]: code for code, info in COUNTRIES.items()}


def _header_country(post: Post):
    """Country named by a section-header post, else None.

    The hub posts a lone flag emoji before each country's batch;
    the fallback channel posts "😄 صحف مصر 😁" / "صحف سلطنه عمان"
    style headers. A bare-date header ("17 Dec 2026") returns ""
    (reset: a new day's batches follow, country unknown until the
    next country header). Anything else returns None (not a header).
    """
    texts = [post.text or ""] + [f.filename for f in post.files]
    for raw in texts:
        text = _strip_invisible(raw).strip()
        if not text:
            continue
        if text in _FLAG_TO_COUNTRY:
            return _FLAG_TO_COUNTRY[text]
        cleaned = clean_filename(text)
        if cleaned and _is_header_line(cleaned):
            haystack = normalize_arabic(cleaned)
            for word, code in COUNTRY_HINTS:
                if normalize_arabic(word) in haystack:
                    return code
            return ""
        if junk_reason(text) == "bare_date":
            return ""
    return None


def entries_from_posts(posts: list[Post], today: date, source: dict, dropped: list | None = None) -> list[dict]:
    """All of today's entries from one source's recent posts. Junk
    titles skipped during extraction are appended to ``dropped`` (when
    given) with their source, for the run report.

    Posts are walked in channel order (post_id ascending) so each
    paper inherits the country of the section header preceding it
    (flag emoji / "صحف مصر" header) when its own name carries no
    country — live 2026-12-17 the Saudi batch's الوطن / كبسولة /
    الرحلة / مجلة اليمامة landed in غير محدد because the country
    was only in the header message, never on the paper. The header
    country only fills an XX classification (see entry_for_date).
    Entries are returned newest-first, as before, so a reposted
    correction still wins dedupe."""
    entries: list[dict] = []
    header_country = None
    for post in sorted(posts, key=lambda p: p.post_id):
        header = _header_country(post)
        if header is not None:
            header_country = header or None
        post_dropped: list[dict] = []
        for raw_name in extract_names(post, dropped=post_dropped):
            entry = entry_for_date(post, raw_name, today, source,
                                   context_country=header_country)
            if entry is not None:
                entries.append(entry)
        if dropped is not None:
            for d in post_dropped:
                dropped.append({**d, "source": source["key"]})
    entries.sort(key=lambda e: e["post_id"], reverse=True)
    return entries


# ---------------------------------------------------------------------------
# Reading paths
# ---------------------------------------------------------------------------

def collect_preview(today: date, source: dict, max_pages: int = 3, delay: float = 1.5,
                    earliest: date | None = None):
    """Read one username source via the public t.me/s/ preview.

    Returns (posts, report). A redirect / missing preview is the
    EXPECTED failure for preview-disabled channels — it is reported as
    ``no_preview``, not raised. Pages are walked until the oldest post
    seen is older than ``earliest`` (default: yesterday — the old
    behaviour); :func:`collect` passes the fallback horizon so the
    window's posts are in hand for the date loop.
    """
    name = source["key"]
    try:
        kind = scrape.classify(name)
    except Exception as exc:  # network-level failure
        return [], {"key": name, "label": source["label"], "status": "error",
                    "posts_seen": 0, "entries": 0, "detail": f"preview probe failed: {exc}"}
    if kind != "channel":
        return [], {"key": name, "label": source["label"], "status": "no_preview",
                    "posts_seen": 0, "entries": 0,
                    "detail": "t.me/s/ serves no posts for this channel (redirect to info card); use the API path"}
    posts: list[Post] = []
    try:
        before = None
        for _ in range(max_pages):
            page = scrape.fetch_page(name, before=before, delay=delay)
            if not page:
                break
            posts.extend(page)
            before = min(p.post_id for p in page)
            oldest = min((post_cairo_date(p) for p in page if post_cairo_date(p)), default=None)
            if oldest is not None and oldest < (earliest if earliest is not None else today - timedelta(days=1)):
                break
    except ValueError as exc:  # fetch_page: no public preview after all
        return [], {"key": name, "label": source["label"], "status": "no_preview",
                    "posts_seen": len(posts), "entries": 0, "detail": str(exc)}
    except Exception as exc:
        return posts, {"key": name, "label": source["label"], "status": "error",
                       "posts_seen": len(posts), "entries": 0, "detail": f"preview fetch failed: {exc}"}
    return posts, {"key": name, "label": source["label"], "status": "ok",
                   "posts_seen": len(posts), "entries": 0, "detail": ""}


async def collect_api_client(client, today: date, source: dict, limit: int = 60):
    """Read one source via an already-connected Telethon client (duck-typed).

    Username sources are read with ``client.iter_messages(handle)``.
    Invite-link sources are checked with ``CheckChatInviteRequest``
    (read-only info — never a join): only ``ChatInviteAlready`` (the
    account is already a member) is read; anything else reports
    ``unavailable_not_member`` (``unavailable_pending_join`` when the
    source is flagged as such). Returns (posts, report).

    Each post is stamped with its link identity: a public username
    (``post.channel``) gives ``t.me/<handle>/<post_id>``; a channel
    with no public username gets its numeric id (``post.channel_id``)
    so the direct link is built as ``t.me/c/<id>/<post_id>`` instead.
    """
    from .api_history import _post_from_message

    name = source["key"]
    label = source["label"]
    link_handle = None
    link_channel_id = None
    if source["kind"] == "invite":
        if source.get("pending_join"):
            return [], {"key": name, "label": label,
                        "status": "unavailable_pending_join", "posts_seen": 0,
                        "entries": 0,
                        "detail": "private channel — the owner's join request is pending; this tool never joins"}
        try:
            from telethon.tl.functions.messages import CheckChatInviteRequest

            result = await client(CheckChatInviteRequest(source["invite_hash"]))
        except Exception as exc:
            return [], {"key": name, "label": label, "status": "error",
                        "posts_seen": 0, "entries": 0, "detail": f"invite check failed: {exc}"}
        chat = getattr(result, "chat", None)
        if chat is None:
            return [], {"key": name, "label": label, "status": "unavailable_not_member",
                        "posts_seen": 0, "entries": 0,
                        "detail": "invite link is valid but the account is not a member; this tool never joins"}
        entity = chat
        link_handle = getattr(chat, "username", None)
        link_channel_id = getattr(chat, "id", None)
        handle = link_handle or name
    else:
        entity = name
        handle = name
        link_handle = name
    posts: list[Post] = []
    try:
        async for msg in client.iter_messages(entity, limit=limit):
            post = _post_from_message(handle, msg)
            # Link identity for the direct message link: a public
            # username, else the numeric channel id (t.me/c/ form).
            # _post_from_message's url is only right in the username
            # case; entry_for_date rebuilds it from these fields.
            post.channel = link_handle or name
            post.channel_id = link_channel_id
            posts.append(post)
    except Exception as exc:
        return posts, {"key": name, "label": label, "status": "error",
                       "posts_seen": len(posts), "entries": 0,
                       "detail": f"API read failed: {exc}"}
    return posts, {"key": name, "label": label, "status": "ok",
                   "posts_seen": len(posts), "entries": 0, "detail": ""}


def _load_news_credentials(env=None):
    """Newspapers' Telegram credentials (sync-fix v2, 2026-11-24).

    Uses the DEDICATED newspapers session
    (TELEGRAM_SESSION_STRING_NEWS — a separate auth key from the
    realtime session, owner-generated with his Telegram code), so
    the two workflows never share one session
    (AuthKeyDuplicatedError, 2026-11-24). Refuses when both
    secrets hold the same value (SessionRefused — the exact
    misconfiguration that killed both workflows).

    TRANSITION: while TELEGRAM_SESSION_STRING_NEWS does not exist
    yet (the owner currently receives no login code anywhere),
    falls back to the shared TELEGRAM_SESSION_STRING — loudly
    (::warning::) and ONLY under the DO lease, which the workflow
    claims before running and which refuses while a realtime run
    holds it. Sequential reuse is safe; simultaneous use is what
    kills sessions. Remove this fallback once the NEWS secret
    exists (delete the warning branch — the function then just
    loads the NEWS session).
    """
    from .api_history import SESSION_ENV, SESSION_ENV_NEWS, load_api_credentials
    from .session_guard import check_sessions_distinct

    source = env if env is not None else os.environ
    session_env = check_sessions_distinct(source)
    if session_env == SESSION_ENV_NEWS:
        return load_api_credentials(source, session_env=SESSION_ENV_NEWS)
    print(
        "::warning::TELEGRAM_SESSION_STRING_NEWS is not set — "
        "newspapers is using the SHARED session in transition mode "
        "(lease-guarded, never simultaneous with realtime). Create "
        "the dedicated NEWS session as soon as the owner receives "
        "a Telegram code, and store it as its own secret.",
        flush=True,
    )
    return load_api_credentials(source, session_env=SESSION_ENV)


def _api_credentials_available() -> bool:
    try:
        _load_news_credentials(os.environ)
        return True
    except Exception:
        return False


async def _collect_api_all(today: date, sources: list[dict], limit: int = 60):
    """API pass over the sources that still need one. Returns {key: (posts, report)}."""
    from .api_history import create_client

    api_id, api_hash, session = _load_news_credentials(os.environ)
    client = create_client(api_id, api_hash, session)
    await client.connect()
    try:
        out = {}
        for source in sources:
            posts, report = await collect_api_client(client, today, source, limit=limit)
            out[source["key"]] = (posts, report)
        return out
    finally:
        try:
            await client.disconnect()
        except Exception:
            pass


def collect(today: date, *, use_api: bool = True, max_pages: int = 3, delay: float = 1.5,
            lookback_days: int = FALLBACK_LOOKBACK_DAYS):
    """Collect entries from all sources. Returns the data dict.

    Preview first for username sources; the API pass runs only for
    sources the preview could not read (and only when credentials are
    present — otherwise they report ``unavailable_no_credentials``).
    Invite-link sources are API-only by construction.

    The posts are fetched ONCE. ``lookback_days`` defaults to 0 —
    the owner window since 2026-12-20 is TODAY ONLY: only issues
    verified as dated ``today`` (Africa/Cairo) are listed, and a
    country without one is reported unavailable today. When today
    has no entries, the empty-day dict for ``today`` is returned and
    the publish guard decides (sources read OK -> the honest
    unavailable page replaces yesterday's papers).
    """
    earliest = today - timedelta(days=lookback_days)
    fetched: list[tuple[list[Post], dict]] = []
    reports: list[dict] = []
    api_needed: list[dict] = []

    def _report(report: dict) -> None:
        # One report per source: a later pass replaces the earlier one.
        reports[:] = [r for r in reports if r["key"] != report["key"]]
        reports.append(report)

    for source in SOURCES:
        if source["kind"] == "username":
            posts, report = collect_preview(today, source, max_pages=max_pages, delay=delay,
                                            earliest=earliest)
            if report["status"] in ("no_preview", "error") and use_api:
                api_needed.append(source)
                _report(report)  # replaced below if the API succeeds
            else:
                fetched.append((posts, source))
                _report(report)
        else:
            api_needed.append(source)
    if api_needed and use_api:
        if not _api_credentials_available():
            for source in api_needed:
                existing = next((r for r in reports if r["key"] == source["key"]), None)
                if existing is not None:
                    # The preview already failed for this source — keep
                    # that status (it is the operative failure) and note
                    # the API fallback was unavailable too.
                    existing["detail"] = (existing.get("detail") or "") + \
                        " — API fallback unavailable (no Telegram API credentials in the environment)"
                    continue
                if source.get("pending_join"):
                    status, detail = "unavailable_pending_join", "private channel — the owner's join request is pending; this tool never joins"
                else:
                    status, detail = "unavailable_no_credentials", "no Telegram API credentials in the environment (TELEGRAM_API_ID / TELEGRAM_API_HASH / TELEGRAM_SESSION_STRING)"
                _report({"key": source["key"], "label": source["label"],
                         "status": status, "posts_seen": 0, "entries": 0, "detail": detail})
        else:
            api_results = asyncio.run(_collect_api_all(today, api_needed, limit=API_FETCH_LIMIT))
            for source in api_needed:
                posts, api_report = api_results[source["key"]]
                fetched.append((posts, source))
                _report(api_report)
    elif api_needed:
        for source in api_needed:
            _report({"key": source["key"], "label": source["label"],
                     "status": "skipped_no_api", "posts_seen": 0, "entries": 0,
                     "detail": "API path disabled (--no-api)"})
    # Keep reports in SOURCES order.
    order = {s["key"]: i for i, s in enumerate(SOURCES)}
    reports.sort(key=lambda r: order.get(r["key"], 99))
    # Latest VERIFIED edition per paper, today only (owner decision
    # 2026-12-20): each paper keeps its own verified date (explicit
    # filename date, else message Cairo date); an issue not dated
    # today is never listed and never relabelled.
    best: dict[tuple, dict] = {}
    dropped: list[dict] = []
    for back in range(lookback_days + 1):
        day = today - timedelta(days=back)
        for posts, source in fetched:
            for entry in entries_from_posts(posts, day, source, dropped=dropped if back == 0 else None):
                key = (canonical_paper_key(entry["name"]),
                       entry["country"], entry.get("edition", "morning"))
                if key not in best:  # newest day first: first seen wins
                    best[key] = entry
    entries = list(best.values())
    if entries:
        for report in reports:
            report["entries"] = sum(1 for e in entries if e["source"] == report["key"])
        return build_data(today, entries, reports, dropped=dropped)
    for report in reports:
        report["entries"] = 0
    return build_data(today, [], reports, dropped=[])


def write_data(data: dict, out: Path) -> Path:
    """Write the data file atomically (tmp + replace), so a crash never
    leaves a half-written newspapers.json behind."""
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=out.name + ".", dir=str(out.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        os.replace(tmp, out)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return out


def empty_data(today: date, detail: str = "") -> dict:
    """An empty-day file: the page shows «غير متوفر اليوم»."""
    reports = [
        {"key": s["key"], "label": s["label"], "status": "skipped_empty_fallback",
         "posts_seen": 0, "entries": 0, "detail": detail or "generator fallback — no sources were read"}
        for s in SOURCES
    ]
    return build_data(today, [], reports)


def _data_totals(data: dict) -> tuple[int, int]:
    """(egypt_count, other_count) of a build_data dict; 0, 0 when malformed."""
    if not isinstance(data, dict):
        return 0, 0
    return len(data.get("egypt") or []), len(data.get("other") or [])


def guard_publish(new_data: dict, old_data, *, backstop: bool, now=None) -> tuple[bool, str]:
    """Decide whether ``new_data`` may overwrite the published file.

    Rules (G1–G7 — see the design doc, ``rlibook-newspapers-smart-system.md`` §4):
    G1 no previous file → allow (first run / bootstrap).
    G2 new day (``new.date != old.date``) with entries → allow (a new
       day legitimately starts small).
    G3 new day, no papers → allow when every attempted read succeeded
       (no ``"error"`` status) and at least one source ``"ok"`` — the
       honest «غير متوفر اليوم» page replaces yesterday's papers
       (today-only owner decision 2026-12-20); otherwise block.
    G4 same day, no papers → block when the old file already lists
       today-dated papers (the read failed); allow when it lists only
       older issues (they must come down) and reads succeeded.
    G5 same day, old TODAY-dated total >= 10, new total < half → block
       ("steep drop"; exactly 50% passes). Older entries in the old
       file do not count — removing them is the point.
    G6 same day, old today-dated Egypt > 0, new Egypt == 0 → block.
    G7 zero sources with status ``"ok"`` → always block (a failed read
       must never publish anything).

    ``now`` is accepted for signature compatibility and unused — the
    ``backstop`` flag carries the "is this the backstop run" meaning.
    Returns ``(allowed, reason)``; a blocked run exits 0 WITHOUT
    writing anything (old JSON + baked pages stay exactly as they are)
    and the next watch run retries in 10 minutes.
    """
    if not isinstance(old_data, dict) or not old_data.get("date"):
        return True, "G1: no previous file (first run)"
    reports = new_data.get("sources") or [] if isinstance(new_data, dict) else []
    statuses = [r.get("status") for r in reports if isinstance(r, dict)]
    any_ok = "ok" in statuses
    any_error = "error" in statuses
    new_eg, new_other = _data_totals(new_data)
    new_total = new_eg + new_other
    new_date = new_data.get("date") if isinstance(new_data, dict) else None
    # Old counts that matter are TODAY-dated entries only (the new
    # date): yesterday's entries in a mixed/old file are being
    # removed on purpose and must not trip the drop/Egypt guards.
    _old_entries = [e for e in (old_data.get("egypt") or []) +
                    (old_data.get("other") or []) if isinstance(e, dict)]
    _old_today = [e for e in _old_entries if e.get("date") == new_date]
    old_eg = sum(1 for e in _old_today if e.get("region") == "egypt"
                 or e.get("country") == "EG")
    old_other = len(_old_today) - old_eg
    old_total = old_eg + old_other
    old_date = old_data.get("date")

    # G7 first: a failed read must never publish — not even an "honest" empty.
    if not any_ok:
        return False, "G7: no source read OK — keeping previous files"
    if new_total == 0:
        if new_date != old_date:
            # G3: today-only — when every read succeeded, publish the
            # honest unavailable page instead of keeping yesterday's
            # papers. An errored source means the day may not
            # actually be empty, so that still blocks.
            if not any_error:
                return True, "G3: new day, no today papers, sources OK — غير متوفر اليوم"
            return False, "G3: new day, no papers yet, a source errored — keeping previous files"
        # G4: a same-day empty over today-dated papers means the read
        # failed; over only-older entries it is the required cleanup.
        if old_total == 0 and not any_error:
            return True, "G4: old file lists only older issues — غير متوفر اليوم"
        return False, "G4: same-day empty over a published page — keeping previous files"
    if new_date != old_date:
        return True, "G2: new day with entries"
    # Same day from here on.
    if old_total >= 10 and new_total < old_total // 2:
        return False, f"G5: steep drop {old_total} -> {new_total} — keeping previous files"
    if old_eg > 0 and new_eg == 0:
        return False, "G6: Egypt section lost — keeping previous files"
    return True, "ok"


def _load_published(out: Path):
    """The published ``newspapers.json`` at ``out`` as a dict, or None
    when it is missing, unreadable, or not a JSON object."""
    try:
        data = json.loads(Path(out).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None



def _same_ignoring_volatile(new_data: dict, old_data) -> bool:
    """True when new data equals published data except volatile fields
    (generated_at timestamp, per-source posts_seen counter). Such a
    no-op must not rewrite files: every rewrite is a commit and a full
    Pages redeploy, and each redeploy opens a propagation window where
    an unrelated asset can transiently 500 (2026-12-20 manifest)."""
    if not isinstance(old_data, dict):
        return False
    def strip(d):
        out = {k: v for k, v in d.items() if k != "generated_at"}
        srcs = out.get("sources")
        if isinstance(srcs, list):
            out["sources"] = [
                {k: v for k, v in s.items() if k != "posts_seen"}
                if isinstance(s, dict) else s for s in srcs]
        return out
    return strip(new_data) == strip(old_data)

async def _watch_api_all(today: date, sources: list[dict], limit: int = 15):
    """API pass for the watch: ONE Telethon client, hub + fallback,
    ``limit`` recent messages each, disconnect immediately. Returns
    {key: (posts, report)} — same shape as :func:`_collect_api_all`."""
    from .api_history import create_client

    api_id, api_hash, session = _load_news_credentials(os.environ)
    client = create_client(api_id, api_hash, session)
    await client.connect()
    try:
        out = {}
        for source in sources:
            posts, report = await collect_api_client(client, today, source, limit=limit)
            out[source["key"]] = (posts, report)
        return out
    finally:
        try:
            await client.disconnect()
        except Exception:
            pass


# Sources the watch checks: the hub + the fallback invite channel.
# The pending-join private Egyptian channel is skipped (still
# unavailable — the generator never joins).
WATCH_SOURCES = [SOURCES[0], SOURCES[1]]


def watch_check(today: date, *, limit: int = 15, out=None):
    """Check whether the hub/fallback have new papers vs the published file.

    API-only (the hub's ``t.me/s/`` preview serves no posts). Opens one
    Telethon client, reads the hub + the fallback invite channel
    (``limit`` recent messages each), extracts today's entries, and
    diffs them by opaque entry id (hash of the internal URL, never
    published) against the
    published file at ``out`` (default: the repo-root
    ``site/newspapers.json``). Returns ``(state, new_entries,
    reports)`` with state ``"changed"`` (>= 1 new URL), ``"unchanged"``
    (no new URL — exit 0, write nothing), or ``"unknown"`` (a checked
    source errored — never read as "no new papers"; the caller runs
    the full collect and lets the guard decide). A missing published
    file counts as "changed" (first run).
    """
    repo_root = Path(__file__).resolve().parent.parent.parent
    out = Path(out) if out else repo_root / "site" / "newspapers.json"
    old = _load_published(out)
    old_ids: set[str] = set()
    if old is not None:
        for entry in (old.get("egypt") or []) + (old.get("other") or []):
            if isinstance(entry, dict):
                # Published entries carry an opaque id; a pre-hiding
                # file still carries url — hash it the same way.
                old_ids.add(entry.get("id") or _opaque_entry_id(entry))
    results = asyncio.run(_watch_api_all(today, WATCH_SOURCES, limit=limit))
    reports: list[dict] = []
    entries: list[dict] = []
    any_error = False
    for source in WATCH_SOURCES:
        posts, report = results[source["key"]]
        reports.append(report)
        if report["status"] == "error":
            any_error = True
        for _back in range(FALLBACK_LOOKBACK_DAYS + 1):
            entries.extend(entries_from_posts(posts, today - timedelta(days=_back), source))
    if any_error:
        return "unknown", entries, reports
    # Today-only: a published file from another day, or one still
    # listing older-dated issues, is stale even with no new papers —
    # force a full collect so yesterday's papers come down and the
    # country shows «غير متوفر اليوم» instead.
    if old is not None and (old.get("date") != today.isoformat() or any(
            isinstance(e, dict) and e.get("date") != today.isoformat()
            for e in (old.get("egypt") or []) + (old.get("other") or []))):
        return "changed", entries, reports
    new_entries = [e for e in entries if _opaque_entry_id(e) not in old_ids]
    if new_entries:
        return "changed", new_entries, reports
    return "unchanged", [], reports


# ---------------------------------------------------------------------------
# Static page rendering (no JavaScript, no fetch — Kindle browser)
#
# The two pages carry NEWSPAPERS-STATIC-BEGIN / -END markers; only the
# fragment between them is replaced, so the rest of each page (head,
# styles, other cards, footer) is never touched. The fragment is plain
# HTML: paper name + country flag + date, plain text (source-hiding:
# no source channel link is rendered).
# Design preserved from the old fetch-based pages: Egypt first / in
# front, per-country anchored sections on /newspapers/, sub-link nav
# with counts, the 'لا يوجد جرائد اليوم' notice for empty days, and
# the distinct 'لا توجد جرائد مصرية اليوم' notice when Egypt is empty
# but other countries have papers.
# ---------------------------------------------------------------------------

STATIC_BEGIN = "<!-- NEWSPAPERS-STATIC-BEGIN -->"
STATIC_END = "<!-- NEWSPAPERS-STATIC-END -->"


def _entry_li(entry: dict, detail: str) -> str:
    """One paper as a static list item: flag + name + date, plain text.

    Source-hiding (owner rule, unified 2026-12-23): the paper name
    and date stay, the source channel link does not — no t.me href
    is rendered on the homepage or the newspapers page."""
    name = html.escape(entry["name"])
    entry_id = entry.get("id") or ""
    # Direct download (2026-12-26): the name links to the opaque
    # /api/newspaper route — clicking downloads the PDF directly;
    # the source never appears in the href.
    if re.fullmatch(r"[0-9a-f]{16}", entry_id):
        name = f'<a href="/api/newspaper?id={entry_id}">{name}</a>'
    return (
        '<li>{flag} {name}'
        ' <span class="note"> — {detail}</span></li>'
    ).format(
        flag=html.escape(entry["flag"]),
        name=name,
        detail=html.escape(detail),
    )


def _split_editions(entries: list[dict]):
    """(morning, evening) — evening editions are never mixed into the
    morning list; they get their own "المسائية" group."""
    morning = [e for e in entries if e.get("edition", "morning") != "evening"]
    evening = [e for e in entries if e.get("edition", "morning") == "evening"]
    return morning, evening


def _entries_ul(entries: list[dict], detail_fn) -> str:
    items = "".join(_entry_li(e, detail_fn(e)) for e in entries)
    return f"<ul>{items}</ul>"


def render_home_section(data: dict) -> str:
    """Static fragment for the home page's newspapers card: Egypt's
    papers in front, under an unmistakable "🇪🇬 مصر" heading, plus
    sub-links to the other countries' sections on /newspapers/.
    Evening editions get their own "المسائية" group below the morning
    list. A paper with no country never appears here — it goes under
    the labelled "غير محدد" section on /newspapers/. No JavaScript,
    no fetch — the list is in the HTML."""
    parts: list[str] = []
    egypt = data.get("egypt") or []
    if data.get("empty"):
        parts.append(f'<p class="note">🇪🇬 مصر — {UNAVAILABLE_TODAY}: '
                     'لا توجد جرائد بتاريخ اليوم بعد.</p>')
    elif not egypt:
        parts.append(f'<p class="note">🇪🇬 مصر — {UNAVAILABLE_TODAY} — '
                     'جرائد من دول أخرى بالأسفل.</p>')
    else:
        parts.append("<h3>🇪🇬 مصر</h3>")
        morning, evening = _split_editions(egypt)
        if morning:
            parts.append(_entries_ul(morning, lambda e: e["date"]))
        if evening:
            parts.append("<h3>🌙 المسائية</h3>")
            parts.append(_entries_ul(evening, lambda e: e["date"]))
    others = [c for c in (data.get("countries") or []) if c["code"] != "EG"]
    if others:
        links = " · ".join(
            '<a href="/newspapers/#country-{code}">{flag} {name} ({count})</a>'.format(
                code=html.escape(c["code"], quote=True),
                flag=html.escape(c["flag"]),
                name=html.escape(c["name"]),
                count=c["count"],
            )
            for c in others
        )
        parts.append(f'<p class="links">{links}</p>')
    return "\n".join(parts)


def render_other_section(data: dict) -> str:
    """Static fragment for /newspapers/: sub-link nav with counts, then
    one anchored section per country, Egypt first, each under its own
    unmistakable country header ("🇪🇬 مصر", "🇸🇦 السعودية", ...), each
    split into a morning list and — when present — a separate
    "المسائية" group. Papers with no country go under their own
    labelled "🌍 غير محدد" section, never mixed into مصر or any other
    country. No JavaScript."""
    all_entries = (data.get("egypt") or []) + (data.get("other") or [])
    unavailable = data.get("unavailable_countries") or [
        {"code": code, "name": COUNTRIES[code]["name"],
         "flag": COUNTRIES[code]["flag"]}
        for code in COUNTRY_ORDER
        if code not in {e.get("country") for e in all_entries}
    ]
    if not all_entries:
        parts = [f'<p class="note">{UNAVAILABLE_TODAY} — '
                 'لا توجد جرائد بتاريخ اليوم بعد.</p>']
        for c in unavailable:
            parts.append(
                '<h2 id="country-{code}">{flag} {name}</h2>'
                '<p class="note">{note}</p>'.format(
                    code=html.escape(c["code"], quote=True),
                    flag=html.escape(c["flag"]),
                    name=html.escape(c["name"]),
                    note=UNAVAILABLE_TODAY))
        return "\n".join(parts)
    countries = data.get("countries") or []
    parts: list[str] = []
    nav = " · ".join(
        '<a href="#country-{code}">{flag} {name} ({count})</a>'.format(
            code=html.escape(c["code"], quote=True),
            flag=html.escape(c["flag"]),
            name=html.escape(c["name"]),
            count=c["count"],
        )
        for c in countries
    )
    parts.append(f'<p class="note">{nav}</p>')
    for c in countries:
        group = [e for e in all_entries if e["country"] == c["code"]]
        if not group:
            continue
        parts.append(
            '<h2 id="country-{code}">{flag} {name}</h2>'.format(
                code=html.escape(c["code"], quote=True),
                flag=html.escape(c["flag"]),
                name=html.escape(c["name"]),
            )
        )
        morning, evening = _split_editions(group)
        if morning:
            parts.append(_entries_ul(morning, lambda e: f'{e["country_name"]} — {e["date"]}'))
        if evening:
            parts.append("<h3>🌙 المسائية</h3>")
            parts.append(_entries_ul(evening, lambda e: f'{e["country_name"]} — {e["date"]}'))
    for c in unavailable:
        parts.append(
            '<h2 id="country-{code}">{flag} {name}</h2>'
            '<p class="note">{note}</p>'.format(
                code=html.escape(c["code"], quote=True),
                flag=html.escape(c["flag"]),
                name=html.escape(c["name"]),
                note=UNAVAILABLE_TODAY))
    return "\n".join(parts)


def _atomic_write_text(path: Path, text: str) -> None:
    """Write text atomically (tmp + replace), like :func:`write_data`."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def write_pages(data: dict, pages_root, *, warn=print) -> list[Path]:
    """Bake the day's papers into the two HTML pages as static HTML.

    ``pages_root`` is the repo root (``index.html`` at its top,
    ``site/newspapers/index.html`` under it). Each page must carry the
    STATIC_BEGIN / STATIC_END markers; only the fragment between them
    is replaced. A page that is missing or has no markers is skipped
    with a warning — the JSON output is unaffected. Returns the pages
    actually written.
    """
    root = Path(pages_root)
    targets = [
        (root / "index.html", render_home_section(data)),
        (root / "site" / "newspapers" / "index.html", render_other_section(data)),
    ]
    written: list[Path] = []
    for path, fragment in targets:
        if not path.exists():
            warn(f"newspapers pages: {path} not found — skipped")
            continue
        text = path.read_text(encoding="utf-8")
        if STATIC_BEGIN not in text or STATIC_END not in text:
            warn(f"newspapers pages: {path} has no static markers — skipped")
            continue
        start = text.index(STATIC_BEGIN) + len(STATIC_BEGIN)
        end = text.index(STATIC_END)
        _atomic_write_text(path, text[:start] + "\n" + fragment + "\n" + text[end:])
        written.append(path)
    return written


def _parse_date_arg(value: str) -> date:
    try:
        return date.fromisoformat(value)
    except ValueError:
        raise argparse.ArgumentTypeError(f"not a YYYY-MM-DD date: {value!r}")


def _print_source_reports(data: dict) -> None:
    """Per-source status lines, shared by the write path and the
    keep-previous-files path so both logs show what was read."""
    for rep in data["sources"]:
        print(f"  {rep['key']}: {rep['status']} (posts {rep['posts_seen']}, entries {rep['entries']})"
              + (f" — {rep['detail']}" if rep.get("detail") else ""))
    if data["unmatched"]:
        print(f"  unmatched names (country unknown, listed under 'other'): {', '.join(data['unmatched'])}")
    if data.get("dropped"):
        print(f"  dropped junk titles ({len(data['dropped'])}): "
              + ", ".join(f"{d['name']} ({d['reason']})" for d in data["dropped"]))


def _acquire_news_lease():
    """Claim the DO lease for this newspapers run (sync-fix v2).

    Returns (store, run_id, held). The lease is what makes the
    transition fallback safe: while TELEGRAM_SESSION_STRING_NEWS
    does not exist yet and newspapers shares the realtime session,
    the lease refuses to start while a realtime run holds it (and
    vice versa). When LIVE_SYNC_TOKEN is absent (local runs) there
    is no DO to lease from — returns (None, None, False) and the
    run proceeds unguarded. Raises LeaseHeld when the lease
    is live (caller exits 0 — a quiet skip) or SessionRefused
    when both session secrets hold the same value (caller exits
    3). A Worker that answers 400 (companion patch
    not deployed yet) only warns — the dispatcher stagger +
    workflow in_progress checks still apply.
    """
    from .api_history import SESSION_ENV_NEWS
    from .live import LiveStateClient
    from .session_guard import (
        SessionRefused,
        acquire_lease,
        check_sessions_distinct,
    )

    if not (os.environ.get("LIVE_SYNC_TOKEN") or "").strip():
        return None, None, False
    session_env = check_sessions_distinct(os.environ)  # raises if same value
    holder = (
        "newspapers-news"
        if session_env == SESSION_ENV_NEWS
        else "newspapers-shared"
    )
    run_id = (
        os.environ.get("GITHUB_RUN_ID") or "local"
    ) + "-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    store = LiveStateClient()
    try:
        acquire_lease(store, holder, run_id)
    except SessionRefused:
        raise
    except Exception as exc:
        print(
            f"::warning::newspapers lease unavailable ({exc}) — "
            "proceeding without the DO lease; dispatcher + workflow "
            "guards apply",
            flush=True,
        )
        return store, run_id, False
    print(f"newspapers lease acquired ({holder}, {run_id})", flush=True)
    return store, run_id, True


def main(argv=None) -> int:
    """Newspapers entry point — wraps _main_inner with the DO
    lease (sync-fix v2). Exit 0 = lease-held skip (quiet success,
    the next tick retries); exit 3 = refused to start because
    both session secrets hold the same value. The lease is
    released on every exit path, including the early returns
    inside _main_inner."""
    from .session_guard import (
        EXIT_REFUSED,
        EXIT_SKIPPED,
        LeaseHeartbeat,
        LeaseHeld,
        SessionRefused,
        release_lease,
    )

    try:
        store, run_id, held = _acquire_news_lease()
    except LeaseHeld as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return EXIT_SKIPPED
    except SessionRefused as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return EXIT_REFUSED
    # Heartbeat (radical fix, 2026-11-28): renew the lease every
    # 5 min so a slow newspapers run never outlives its TTL.
    heartbeat = None
    if held and store is not None:
        heartbeat = LeaseHeartbeat(store, run_id)
        heartbeat.start()
    try:
        return _main_inner(argv)
    finally:
        if heartbeat is not None:
            heartbeat.stop()
        if held and store is not None:
            release_lease(store, run_id)


def _main_inner(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="Generate site/newspapers.json and bake the day's papers as static HTML "
                    "into index.html and site/newspapers/index.html (no fetch — Kindle browser)."
    )
    parser.add_argument("--out", default=None,
                        help="output file (default: <repo-root>/site/newspapers.json)")
    parser.add_argument("--date", type=_parse_date_arg, default=None,
                        help="Cairo date to collect for, YYYY-MM-DD (default: today)")
    parser.add_argument("--no-api", action="store_true",
                        help="do not use the Telegram API path (preview only)")
    parser.add_argument("--max-pages", type=int, default=3,
                        help="preview pages to walk per username source (default 3)")
    parser.add_argument("--write-empty", action="store_true",
                        help="write an empty-day file without reading any source "
                             "(manual bootstrap only — the workflow never uses it; "
                             "the guard still applies)")
    parser.add_argument("--watch", action="store_true",
                        help="watch mode: publish only if the hub/fallback have new "
                             "papers vs the published file (API-only, 15 recent "
                             "messages each); exit 0 without writing when nothing "
                             "is new. --no-api is ignored in this mode.")
    parser.add_argument("--force", action="store_true",
                        help="backstop mode: full regenerate; the guard still applies "
                             "(an honest empty day is published only here). "
                             "This is also the default when no mode flag is given.")
    parser.add_argument("--pages-root", default=None,
                        help="repo root holding index.html and site/newspapers/index.html "
                             "(default: the repo root this module lives in)")
    parser.add_argument("--no-pages", action="store_true",
                        help="do not bake the static HTML pages (JSON only)")
    args = parser.parse_args(argv)

    repo_root = Path(__file__).resolve().parent.parent.parent
    out = Path(args.out) if args.out else repo_root / "site" / "newspapers.json"
    pages_root = Path(args.pages_root) if args.pages_root else repo_root
    today = args.date or datetime.now(CAIRO_TZ).date()
    old = _load_published(out)

    if args.watch:
        # Watch mode: without credentials there is nothing to watch —
        # skip quietly (the backstop still runs on schedule).
        if not _api_credentials_available():
            print("newspapers watch unavailable (no credentials) — skipping, exit 0")
            return 0
        state, new_entries, _watch_reports = watch_check(today, limit=15, out=out)
        if state == "unchanged":
            print("newspapers: no change")
            return 0
        if state == "unknown":
            print("newspapers watch: a source read failed — running full collect, guard decides")
        else:
            print(f"newspapers watch: {len(new_entries)} new paper(s) — running full collect")
        data = collect(today, use_api=not args.no_api, max_pages=args.max_pages)
        allowed, reason = guard_publish(data, old, backstop=False)
        if not allowed:
            print(f"newspapers: publish blocked ({reason}) — keeping previous files")
            return 0
    elif args.write_empty:
        data = empty_data(today, detail="--write-empty fallback (manual bootstrap only)")
        allowed, reason = guard_publish(data, old, backstop=True)
        if not allowed:
            print(f"newspapers: publish blocked ({reason}) — keeping previous files")
            return 0
    else:
        # Backstop (default and --force): full regenerate, guard still applies.
        data = collect(today, use_api=not args.no_api, max_pages=args.max_pages)
        allowed, reason = guard_publish(data, old, backstop=True)
        if not allowed:
            print(f"newspapers: publish blocked ({reason}) — keeping previous files")
            return 0
    if data["date"] != today.isoformat() and not data["empty"]:
        print(f"newspapers: no papers for {today.isoformat()} — fell back to "
              f"{data['date']} (latest day with entries)")
    if _same_ignoring_volatile(data, old):
        print("newspapers: no content change (volatile fields only) — "
              "keeping previous files, no commit")
        post_newspaper_map()  # refresh the 36h KV mapping TTL
        if not args.no_pages:
            # Rebake pages even when data is unchanged: renderer
            # changes (e.g. direct-download links, 2026-12-26) must
            # reach the live pages without waiting for a new paper.
            # Identical output produces no git diff, so no commit.
            write_pages(data, pages_root)
        return 0
    write_data(data, out)
    post_newspaper_map()
    if not args.no_pages:
        written = write_pages(data, pages_root)
        for path in written:
            print(f"baked static page {path}")
    n_eg = len(data["egypt"])
    n_other = len(data["other"])
    print(f"newspapers {data['date']}: {n_eg} Egyptian, {n_other} other"
          + (" — EMPTY DAY (غير متوفر اليوم)" if data["empty"] else ""))
    _print_source_reports(data)
    print(f"wrote {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
