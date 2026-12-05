"""Tests for tbi.trust — source trust tiers (indexing priority)."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from tbi.trust import (  # noqa: E402
    TRUSTED,
    UNDER_REVIEW,
    load_trust_map,
    normalize_handle,
    sort_handles_by_trust,
    sort_targets_by_trust,
    trust_file_for_config,
    trust_of,
)


def test_normalize_handle():
    assert normalize_handle("  @EBook_Library ") == "ebook_library"
    assert normalize_handle("KindleBooksRepository") == "kindlebooksrepository"
    assert normalize_handle("") == ""
    assert normalize_handle("@") == ""


def test_trust_of_listed_is_trusted_unlisted_is_under_review():
    trusted = {"ebook_library", "kindlebooksrepository"}
    assert trust_of("EBook_Library", trusted) == TRUSTED
    assert trust_of("@KindleBooksRepository", trusted) == TRUSTED
    assert trust_of("some_new_channel", trusted) == UNDER_REVIEW
    assert trust_of("", trusted) == UNDER_REVIEW


def test_sort_handles_trusted_first_stable_within_tiers():
    handles = ["new_a", "trusted_b", "new_c", "trusted_a", "new_b"]
    trusted = {"trusted_a", "trusted_b"}
    assert sort_handles_by_trust(handles, trusted) == [
        "trusted_b",
        "trusted_a",
        "new_a",
        "new_c",
        "new_b",
    ]
    # Original list is not mutated.
    assert handles == ["new_a", "trusted_b", "new_c", "trusted_a", "new_b"]


def test_sort_handles_all_under_review_keeps_order():
    handles = ["b", "a", "c"]
    assert sort_handles_by_trust(handles, set()) == ["b", "a", "c"]
    assert sort_handles_by_trust([], {"a"}) == []


def test_sort_targets_trusted_first():
    targets = [
        ("group", "new_group", ""),
        ("channel", "trusted_chan", ""),
        ("channel", "new_chan", ""),
        ("group", "trusted_group", ""),
    ]
    trusted = {"trusted_chan", "trusted_group"}
    assert sort_targets_by_trust(targets, trusted) == [
        ("channel", "trusted_chan", ""),
        ("group", "trusted_group", ""),
        ("group", "new_group", ""),
        ("channel", "new_chan", ""),
    ]


def test_trust_file_for_config_sits_next_to_channels_yaml():
    assert trust_file_for_config("/x/y/channels.yaml").name == "source-trust.yaml"
    assert str(trust_file_for_config("/x/y/channels.yaml")) == "/x/y/source-trust.yaml"


def test_load_trust_map_missing_file_is_empty(tmp_path):
    assert load_trust_map(tmp_path / "source-trust.yaml") == set()


def test_load_trust_map_reads_trusted_list(tmp_path):
    path = tmp_path / "source-trust.yaml"
    path.write_text(
        "# comment\ntrusted:\n  - EBook_Library\n  - '@KindleBooksRepository'\n  - new_chan\n",
        encoding="utf-8",
    )
    assert load_trust_map(path) == {
        "ebook_library",
        "kindlebooksrepository",
        "new_chan",
    }


def test_load_trust_map_ignores_blank_and_non_string_entries(tmp_path):
    path = tmp_path / "source-trust.yaml"
    path.write_text("trusted:\n  - '  '\n  - 123\n  - good_handle\n", encoding="utf-8")
    assert load_trust_map(path) == {"good_handle"}


def test_load_trust_map_malformed_yaml_is_empty(tmp_path):
    path = tmp_path / "source-trust.yaml"
    path.write_text("trusted: [unclosed\n", encoding="utf-8")
    assert load_trust_map(path) == set()


def test_load_trust_map_non_mapping_or_non_list_is_empty(tmp_path):
    path = tmp_path / "source-trust.yaml"
    path.write_text("- just\n- a\n- list\n", encoding="utf-8")
    assert load_trust_map(path) == set()
    path.write_text("trusted: not-a-list\n", encoding="utf-8")
    assert load_trust_map(path) == set()
