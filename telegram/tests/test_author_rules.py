"""Tests for tbi.author_rules — §22 author-name fix (2026-12-06).

Mirror of the TS fixA tests (test/search.test.ts §22 describe):
the display join (join_split_name) and the junk-phrase / split-name
branches of clean_author. Python arg order is clean_author(title,
author) — the reverse of TS cleanAuthor(author, title).
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from tbi.author_rules import (  # noqa: E402
    clean_author,
    is_double_given_name,
    is_junk_phrase_author,
    is_name_like_word,
    join_split_name,
)


def test_s22_display_join_user_cases():
    # Already-indexed rows: title ends with the double given name,
    # author holds only the third word — join all three.
    assert (
        clean_author("انقلاب - القذافي - محمد - يوسف", "المقريف")
        == "محمد يوسف المقريف"
    )
    assert (
        clean_author("1384هـ - حياة - الصحابة - محمد - يوسف", "الكاندهلوي")
        == "محمد يوسف الكاندهلوي"
    )
    assert (
        clean_author("بين - الدين - والفلسفة - محمد - يوسف", "موسى")
        == "محمد يوسف موسى"
    )
    # Same signature, 2-word name at the end of the title.
    assert (
        clean_author("سافاري - 53 - الموت - الاصفر - أحمد - خالد", "توفيق")
        == "أحمد خالد توفيق"
    )


def test_s22_no_join_for_omad_rashad_othman():
    # "عماد رشاد" + "عثمان" must NOT join (it would invent
    # "عماد رشاد عثمان" — the real author is عماد راشد and عثمان
    # is junk after the name). The recovered 2-word name is used.
    assert (
        clean_author("الجلاد - تحت - جلدي - عماد - رشاد", "عثمان")
        == "عماد رشاد"
    )


def test_s22_junk_phrase_author_dropped():
    assert is_junk_phrase_author("الجزء الثاني") is True
    assert is_junk_phrase_author("الجزء") is True
    assert is_junk_phrase_author("المجلد الأول") is True
    assert is_junk_phrase_author("مكتبة نور") is True
    assert is_junk_phrase_author("محمد يوسف") is False
    assert is_junk_phrase_author("أحمد خالد توفيق") is False
    assert clean_author("حبيبي الجلاد", "الجزء الثاني") == ""
    assert clean_author("موسوعة التراث", "المجلد الأول") == ""


def test_s22_split_name_recovery_without_join():
    # A lone-word author with a recoverable 2-word name at the end
    # of the title is replaced by the recovered name.
    assert clean_author("الجلاد - تحت - جلدي - عماد - رشاد", "جلاد") == "عماد رشاد"
    # A real single-word surname is untouched when no name is
    # recoverable from the title and it is not a title fragment.
    assert clean_author("كتاب التوحيد", "البخاري") == "البخاري"
    # But "البخاري" IS a fragment of "صحيح البخاري" — the
    # pre-existing v4.8.27 fragment rule drops it (same in TS).
    assert clean_author("صحيح البخاري", "البخاري") == ""


def test_s22_negatives_stay_put():
    # "ديوان - أحمد - شوقي" stays "شوقي" (شوقي is not a first name).
    assert clean_author("ديوان - أحمد", "شوقي") == "شوقي"
    # A book titled "محمد رسول الله" never misfires.
    assert clean_author("محمد - رسول - الله - سيرة - ابن", "هشام") == "هشام"


def test_s22_swapped_shape_cannot_be_fixed_at_display():
    # Boundary, documented in code: the swapped "author - title"
    # shape as already indexed (title starts with the name, author
    # holds a title word) has no signal separating a title-word
    # author from a surname — display leaves it alone; only a
    # re-index (parse fix) repairs it.
    assert clean_author("محمد - يوسف - الصليبي - سباحة - في", "الوحل") == "الوحل"
    assert clean_author("محمد - يوسف - المقريف - إنقلاب - بقيادة", "مخبر") == "مخبر"
    assert clean_author("محمد يوسف الصليبي", "التائه") == "التائه"


def test_s22_join_split_name_null_cases():
    # No dashes in the title — nothing to join from.
    assert join_split_name("المقريف", "انقلاب القذافي محمد يوسف") is None
    # Latin author — the join is Arabic-script only.
    assert join_split_name("Smith", "انقلاب - محمد - يوسف") is None
    # No double-given-name signature.
    assert join_split_name("عثمان", "الجلاد - تحت - جلدي - عماد - رشاد") is None
    assert join_split_name("شوقي", "ديوان - أحمد") is None


def test_s22_is_double_given_name():
    assert is_double_given_name("محمد", "يوسف") is True
    assert is_double_given_name("أحمد", "خالد") is True
    assert is_double_given_name("محمد", "أحمد") is True
    assert is_double_given_name("عماد", "رشاد") is False
    assert is_double_given_name("محمد", "رسول") is False
    assert is_double_given_name("ديوان", "أحمد") is False


def test_s22_is_name_like_word():
    assert is_name_like_word("المقريف") is True
    assert is_name_like_word("توفيق") is True
    assert is_name_like_word("الجزء") is False  # junk marker
    assert is_name_like_word("في") is False  # function word
    assert is_name_like_word("مصر") is False  # denylisted
    assert is_name_like_word("53") is False  # digits
    assert is_name_like_word("أ") is False  # too short
    assert is_name_like_word("محمد يوسف") is False  # two words
