"""Book title/author extraction from filenames and message captions.

The index stores files; this module turns a filename + caption into a
searchable (title, author) pair and a dedup key. It is heuristic by
nature — Telegram posts have no standard book format — so every rule
is conservative: when the author cannot be identified it stays empty
rather than guessing wrong.

Supported book formats (every readable book/document format found in
Telegram book shares — the Kindle workflow uses the first six, the
rest are indexed the same way and converted on the download path):
EPUB, MOBI, AZW3, AZW, KFX, KEPUB, PDF, TXT, DOC, DOCX, DJVU, DJV,
FB2, CBR, CBZ, RTF, PRC, ODT, CHM, LIT, LRF, PDB. DJVU (scanned
books) and CBR/CBZ (comics: archives of images) are books even though
a stock Kindle cannot open them natively — they need conversion, which
is a download-path concern, not an indexing reason to skip them.
Audio books (MP3/M4B), video (MP4/MKV), generic archives (ZIP/RAR),
images and HTML pages are NOT books and stay out of scope.
"""

from __future__ import annotations

import re
import unicodedata

from .author_rules import (
    clean_author,
    is_double_given_name,
    is_name_like_word,
    normalize_for_author,
    word_tokens,
)

BOOK_EXTS = {
    "azw", "azw3", "cbr", "cbz", "chm", "djv", "djvu", "doc", "docx",
    "epub", "fb2", "kepub", "kfx", "lit", "lrf", "mobi", "odt", "pdf",
    "pdb", "prc", "rtf", "txt",
}

# The six formats the indexer counted before the v0.5 expansion.
OLD_BOOK_EXTS = {"epub", "mobi", "azw3", "kfx", "pdf", "txt"}

# The sixteen formats the v0.5 expansion added. A --rescan-formats run
# re-walks the already-indexed range (oldest..newest) per source and
# recovers files in these formats that earlier runs skipped; files in
# OLD_BOOK_EXTS are re-written identically (replace, never append),
# so re-running a re-scan never duplicates a book.
NEW_FORMATS = BOOK_EXTS - OLD_BOOK_EXTS

# Noise removed from filenames/captions before parsing.
# In every alternation the longer form comes first where one extension
# is a prefix of another (azw3/azw, docx/doc, djvu/djv, kepub/epub),
# so "book.azw3" does not match as "azw" + leftover "3".
# The bare trailing-word pattern deliberately OMITS "doc" and "lit":
# both are ordinary English words, so stripping a trailing "Doc"/"Lit"
# would mangle real titles ("The Doc"); the bracket/paren forms
# ("[DOC]", "(lit)") are still stripped, since those are format tags.
_FMT_BRACKET = r"azw3|azw|cbz|cbr|chm|djvu|djv|docx|doc|kepub|epub|fb2|kfx|lit|lrf|mobi|odt|pdf|pdb|prc|rtf|txt"
_FMT_TRAIL = r"azw3|azw|cbz|cbr|chm|djvu|djv|docx|kepub|epub|fb2|kfx|lrf|mobi|odt|pdf|pdb|prc|rtf|txt"
_NOISE_RES = [
    # @channelname tokens baked into filenames by source channels —
    # they reveal the source beside the book (source-hiding).
    re.compile(r"@[A-Za-z][A-Za-z0-9_]{3,31}\b"),
    re.compile(r"\[(?:" + _FMT_BRACKET + r"|kindle|book|ebook)\]", re.IGNORECASE),
    re.compile(r"\((?:" + _FMT_BRACKET + r"|kindle|ebook)\)", re.IGNORECASE),
    re.compile(r"\b(?:" + _FMT_TRAIL + r")\b\s*$", re.IGNORECASE),
    re.compile(r"\b\d{4}\b\s*$"),  # trailing year ("Title 2019")
    re.compile(r"[\[\(]\d{4}[\]\)]"),  # parenthesised year "(2019)"
    re.compile(r"[\[\(]\s*(?:download|free|كتاب|رواية)\s*[\]\)]", re.IGNORECASE),
]
_SEPARATORS = re.compile(r"\s*[-–—_]\s*")


# Arabic diacritics (harakat, shadda, superscript alef) + tatweel.
_AR_DIACRITICS = re.compile(r"[\u064B-\u0652\u0670\u0640]")
_ALEF_MAP = str.maketrans(
    {
        "أ": "ا",
        "إ": "ا",
        "آ": "ا",
        "ٱ": "ا",
        "ة": "ه",
        "ى": "ي",
        "ؤ": "و",
        "ئ": "ي",
        "ء": None,  # deleted (None in str.maketrans = delete)
        # Persian letters folded to their Arabic look-alikes, so a
        # query with ج finds a title stored with چ (e.g. نوستالچيا).
        "چ": "ج",
        "ک": "ك",
        "گ": "ك",
        "پ": "ب",
        "ڤ": "ف",
        # NOTE: Eastern Arabic numerals (٠-٩ -> 0-9) are DEFERRED to
        # day 2 (2026-11-21 follow-up) — live books_fts still holds
        # them in 15,370 rows and today's D1 write budget is fully
        # used, so no batch rewrite was applied either. Folding the
        # query now, without the migration, would make
        # Eastern-numeral queries MISS rows they currently find.
    }
)


def normalize_arabic(text: str) -> str:
    """Search normalization for Arabic: strip tashkeel (harakat, shadda,
    superscript alef) and tatweel, unify alef forms (أ إ آ ٱ -> ا),
    ة -> ه and ى -> ي, fold hamza forms (ؤ -> و, ئ -> ي, ء removed),
    and fold Persian letters (چ -> ج, ک/گ -> ك, پ -> ب, ڤ -> ف).
    Display text is never changed — this is only for search/dedup, so
    a plain query like "متون" finds a filename stored as "مُتَوِّنُ",
    and "نوستالجيا" finds a title stored as "نوستالچيا". NEVER fold:
    س/ص, ت/ط, ذ/ز/ظ, ق/ك, ح/ه, ابن/بن — and NEVER strip a leading و:
    "وردة" stays "وردة" (the particle prefixes و/ف/بال/لل are ladder
    variants in the search endpoint only, never folds here).
    Eastern Arabic numerals (٠-٩ -> 0-9) are DEFERRED to day 2
    (2026-11-21 follow-up): live books_fts still holds them in
    15,370 rows and today's D1 write budget is fully used. Must stay
    identical to d1_sync.normalize_arabic and the JS normalizeArabic
    in functions/api/tg-search.js and src/search.ts."""
    text = unicodedata.normalize("NFKC", text or "")
    text = _AR_DIACRITICS.sub("", text)
    return text.translate(_ALEF_MAP)


def normalize_filename(name: str) -> str:
    """Unicode-normalize, strip the extension's surrounding junk, keep the
    readable name. Does NOT remove the extension."""
    name = unicodedata.normalize("NFKC", name or "")
    name = name.replace("\u00a0", " ").strip()
    return name


def _clean(raw: str) -> str:
    text = normalize_filename(raw)
    # Drop the file extension for title parsing.
    text = re.sub(
        r"\.(?:azw3|azw|cbz|cbr|chm|djvu|djv|docx|doc|kepub|epub|fb2|kfx|lit|lrf|mobi|odt|pdf|pdb|prc|rtf|txt)$",
        "",
        text,
        flags=re.IGNORECASE,
    )
    for rx in _NOISE_RES:
        text = rx.sub("", text)
    # Collapse repeated separators/spaces left by the removals.
    # NOTE: do not strip parentheses here — "(Author)" is structural
    # and the parens rule below needs the closing paren.
    text = re.sub(r"\s+", " ", text).strip(" -–—_[]")
    return text.strip()


def _looks_like_author(part: str, max_words: int = 4) -> bool:
    """A part looks like a person name: a few words, no digits, not a
    generic label. Arabic names with ibn-chains ("سعيد بن علي بن وهف
    القحطاني") run longer, so callers with an explicit author marker
    (e.g. "تأليف:") pass a larger max_words."""
    part = part.strip()
    if not part or len(part) > 60:
        return False
    if re.search(r"\d", part):
        return False
    words = part.split()
    if not (1 <= len(words) <= max_words):
        return False
    if part.lower() in {
        "download", "free", "ebook", "book", "kindle",
        "azw", "azw3", "cbr", "cbz", "chm", "djv", "djvu", "doc",
        "docx", "epub", "fb2", "kepub", "kfx", "lit", "lrf", "mobi",
        "odt", "pdf", "pdb", "prc", "rtf", "txt",
        "كتاب", "رواية", "مجانا", "تحميل",
    }:
        return False
    return True


def _finish(title: str, author: str) -> tuple[str, str]:
    """Single exit for parse_title_author: the author is cleaned by
    the self-maintaining author rules (``tbi.author_rules``) — a
    denylisted word or a fragment of the title is dropped to "" so
    the book enters the catalog clean. The title is never changed."""
    return title.strip(), clean_author(title, author)


def _find_interleaved_name_run(
    parts: list[str],
) -> tuple[str, str] | None:
    """Find a 2–3 word person's name interleaved with the title in
    a dash-split filename, and return (title, author) — or None.

    §22 (user example 2026-12-06 12:55) — THE parse fix.
    Filenames dash-separate EVERY word, so the name "محمد يوسف X"
    is split across parts and interleaved with the title, and the
    old "last part is the author" rule kept only its last word:
      "انقلاب - القذافي - محمد - يوسف - المقريف"
        → author "المقريف" (real: محمد يوسف المقريف)
      "محمد - يوسف - الصليبي - سباحة - في - الوحل"
        → author "الوحل" (real: محمد يوسف الصليبي — the file is
        "author - title", so the author is at the START)
    The name is recognised ONLY by the double-given-name
    signature (``is_double_given_name``: first two words محمد/أحمد
    + a common first name). That is what keeps "عماد رشاد" + junk
    "عثمان" from joining into a wrong 3-word name, and what keeps
    a book titled "محمد رسول الله" from misfiring (رسول is not a
    first name). The name must start AND end on a dash-part
    boundary, and a non-empty title must remain on the other side.
    Trailing run (title-first files) is tried before the leading
    run (author-first files); within each, a 3-word name before a
    2-word one. A name in the MIDDLE of the filename (title words
    after the author's name) cannot be resolved by splitting alone
    and is left to the old rules — documented limitation.
    Mirror of the TS ``findInterleavedNameRun`` in group-index.ts.
    """
    # Word list with the dash-part each word came from. ``w`` is
    # the ORIGINAL word (the author is returned in the file's own
    # spelling — never the normalized form); ``norm`` is the
    # normalized token used for the checks only.
    words: list[tuple[str, str, int]] = []
    for i, p in enumerate(parts):
        for w in p.split():
            toks = word_tokens(normalize_for_author(w))
            words.append((w, toks[0] if toks else "", i))

    def name_at(s: int, n: int) -> str | None:
        if s + n > len(words):
            return None
        ws = words[s : s + n]
        if not is_double_given_name(ws[0][1], ws[1][1]):
            return None
        if n == 3 and not is_name_like_word(ws[2][1]):
            return None
        return " ".join(x[0] for x in ws)

    def starts_on_boundary(s: int) -> bool:
        return s == 0 or words[s - 1][2] != words[s][2]

    def ends_on_boundary(e: int) -> bool:
        return e == len(words) or words[e - 1][2] != words[e][2]

    # Trailing run: the name is the last 3, then last 2, words.
    for n in (3, 2):
        if len(words) <= n:
            continue
        s = len(words) - n
        if not starts_on_boundary(s):
            continue
        author = name_at(s, n)
        if not author:
            continue
        title_parts = parts[: words[s][2]]
        if not title_parts:
            continue
        return " - ".join(title_parts), author
    # Leading run: the name is the first 3, then first 2, words.
    for n in (3, 2):
        if len(words) <= n:
            continue
        if not ends_on_boundary(n):
            continue
        author = name_at(0, n)
        if not author:
            continue
        title_parts = parts[words[n - 1][2] + 1 :]
        if not title_parts:
            continue
        return " - ".join(title_parts), author
    return None


def parse_title_author(filename: str, caption: str = "") -> tuple[str, str]:
    """Return (title, author) from a filename, falling back to the caption.

    Handles the common shapes seen in book shares:
      * "Title - Author.ext" / "Author - Title.ext"
      * "Title by Author.ext"
      * "Title (Author).ext"
      * bare "Title.ext" (author empty; caption may supply it)
    The author is the part that looks like a person name; when both
    parts look like names, the LAST part is taken as the author (the
    "Title - Author" shape is the most common in these groups).
    Before that rule, an interleaved 2–3 word person's name on the
    double-given-name signature (محمد/أحمد + a common first name)
    is recognised as the author, in either file shape (§22).
    The returned author is cleaned by ``tbi.author_rules`` (a
    denylisted word or a title fragment is dropped to "") — every
    caller (backfill, daily sync, realtime sync) gets a clean author
    with no extra work.
    """
    clean = _clean(filename)
    title, author = clean, ""
    # "Title (Author)"
    m = re.match(r"^(?P<title>.+?)\s*\((?P<author>[^()]{1,60})\)\s*$", clean)
    if m and _looks_like_author(m.group("author")):
        return _finish(m.group("title"), m.group("author"))
    # "Title by Author"
    m = re.match(
        r"^(?P<title>.+?)\s+by\s+(?P<author>.+?)\s*$", clean, flags=re.IGNORECASE
    )
    if m and _looks_like_author(m.group("author")):
        return _finish(m.group("title"), m.group("author"))
    # "A - B": first, an interleaved person's name (§22 — the
    # "محمد يوسف X" cases: the name is split across dashes and
    # interleaved with the title, so the last-part rule below takes
    # the wrong segment in both file shapes).
    parts = [p for p in _SEPARATORS.split(clean) if p.strip()]
    if len(parts) >= 2:
        run = _find_interleaved_name_run(parts)
        if run:
            return _finish(run[0], run[1])
        if _looks_like_author(parts[-1]) and not _looks_like_author(parts[0]):
            return _finish(" - ".join(parts[:-1]), parts[-1])
        if _looks_like_author(parts[-1]) and _looks_like_author(parts[0]):
            return _finish(" - ".join(parts[:-1]), parts[-1])
        if _looks_like_author(parts[0]) and not _looks_like_author(parts[-1]):
            return _finish(" - ".join(parts[1:]), parts[0])
    # Caption fallback: "author: ..." / "by ..." / "للكاتب ..."
    cap = (caption or "").strip()
    if cap:
        m = re.search(
            r"(?:author|by|للكاتب|للمؤلف|تأليف)\s*[:：]?\s*([^\n,؛]{2,60})",
            cap,
            flags=re.IGNORECASE,
        )
        if m and _looks_like_author(m.group(1), max_words=8):
            author = m.group(1).strip()
    return _finish(title, author)


def _norm_key(text: str) -> str:
    """Normalize for dedup/search: NFKC, Arabic search normalization
    (diacritics stripped, alef forms unified), lowercase, collapse
    spaces, strip punctuation that varies between shares."""
    text = normalize_arabic(text or "").lower()
    text = re.sub(r"[^\w\s\u0600-\u06FF]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def dedupe_key(title: str, author: str, size_bytes: int | None) -> str:
    """Same book shared twice (same title + author, same size) collapses
    to one key. Size is included because two different books can share
    a title; when size is unknown the key is title+author only."""
    base = f"{_norm_key(title)}|{_norm_key(author)}"
    return f"{base}|{size_bytes}" if size_bytes else base


def format_size(size_bytes: int | None) -> str | None:
    """Bytes -> the display text the preview uses ("12.3 MB", "985.7 KB").

    The inverse of :func:`tbi.scrape.parse_size`: used when a size is
    known as bytes (API messages, submitted books) but no display text
    was given. Returns None for an unknown size.
    """
    if size_bytes is None:
        return None
    size = float(size_bytes)
    for unit in ("B", "KB", "MB", "GB"):
        if size < 1024 or unit == "GB":
            text = f"{size:.1f}".rstrip("0").rstrip(".")
            return f"{text} {unit}"
        size /= 1024
    return None
