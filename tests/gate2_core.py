#!/usr/bin/env python3
"""Gate 2 validator, store, analysis, rendering, backup, and purge evidence."""

from __future__ import annotations

import copy
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from xfi import canonical
from xfi.analysis import aggregate_authors, analyze_posts, build_model_handoff, validate_analysis
from xfi.canonical import canonical_bytes, canonicalize, digest, local_post_id, pretty_bytes, primary_author
from xfi.errors import StoreError, ValidationError
from xfi.render import html_escape, markdown_escape, neutralize_formula, private_markdown, sanitize
from xfi.store import APPLICATION_ID, MIGRATION_CHECKSUM, Store
from xfi.validation import load_and_validate_envelope, read_bounded_file, sensitive_category

FIXTURES = ROOT / "fixtures" / "synthetic" / "v1"
SCHEMAS = ROOT / "schemas" / "v1"


def load(name: str) -> dict:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def rekey_session(envelope: dict, session_id: str) -> dict:
    value = copy.deepcopy(envelope)
    value["session"]["session_id"] = session_id
    provenance_map = {}
    for index, observation in enumerate(value["observations"]):
        observation["session_id"] = session_id
        observation["observation_id"] = f"{session_id}-observation-{index:03d}"
        for pindex, provenance in enumerate(observation["provenance"]):
            old = provenance["provenance_id"]
            new = f"{session_id}-provenance-{index:03d}-{pindex:02d}"
            provenance["provenance_id"] = new
            provenance_map[old] = new
        for relationship in observation["relationships"]:
            relationship["provenance_ids"] = [provenance_map.get(item, item) for item in relationship.get("provenance_ids", [])]
        for media in observation["media"]:
            media["provenance_ids"] = [provenance_map.get(item, item) for item in media.get("provenance_ids", [])]
    value["content_digest"] = digest(value)
    return value


class CanonicalRegressionTests(unittest.TestCase):
    def test_conflicts_include_prior_disagreements_and_both_token_fields(self):
        base = load("dom-session.json")["observations"][0]
        other = dict(base, platform_post_id="2")
        item = dict(base, platform_post_id="1", visible_text="not 12345")
        with patch.object(canonical, "_semantic_tokens", side_effect=AssertionError):
            self.assertTrue(canonical.has_merge_conflict([item, other], item))
        with patch.object(canonical, "_semantic_tokens", wraps=canonical._semantic_tokens) as tokens:
            self.assertFalse(canonical.has_merge_conflict([item], item))
            self.assertEqual(2, tokens.call_count)
        for text in ("not 54321", "12345"):
            self.assertTrue(canonical.has_merge_conflict([item], dict(item, visible_text=text)))

    def test_structured_names_preserve_unicode_and_longest_match(self):
        item = {"relationships": [], "promotion": {"status": "unknown"}}
        for text, names, expected in [
            ("i 123", ["İ 123"], ((), ())),
            ("not foo 12345", ["not foo", "foo 12345"], ((), ("not",))),
            ("x123 45", ["123"], (("123", "45"), ())),
        ]:
            authors = [{"display_name": name} for name in names]
            self.assertEqual(expected, canonical._semantic_tokens(dict(item, authors=authors, visible_text=text)))

    def test_distances_across_common_edges(self):
        for a, b, expected in [("", "", 0), ("x", "", 1), ("aa", "aaa", 1),
                               ("α🙂z", "αz", 1), ("kitten", "sitting", 3),
                               ("a" * 2000 + "z", "a" * 2000 + "xy", 2)]:
            self.assertEqual(expected, canonical.levenshtein(a, b))
            self.assertEqual(expected, canonical.levenshtein(b, a))

    def test_digest_omits_only_root_field_and_preserves_input(self):
        value = {"content_digest": "old", "nested": [{"content_digest": "keep"}]}
        original = copy.deepcopy(value)
        self.assertEqual(digest(value), digest({"nested": value["nested"]}))
        self.assertNotEqual(digest(value), digest({"nested": [{}]}))
        self.assertEqual(original, value)


class ValidatorTests(unittest.TestCase):
    def test_valid_frozen_envelopes_and_digests(self):
        for name in ("dom-session.json", "recording-session.json"):
            expected = load(name)
            actual = load_and_validate_envelope((FIXTURES / name).read_bytes(), SCHEMAS)
            self.assertEqual(expected["content_digest"], digest(actual))

    def test_malformed_deep_oversized_and_digest_reject(self):
        cases = [(b"{}", "REJECTED_SCHEMA"), (b'{"schema_version":"99"}', "REJECTED_VERSION"), (b"not-json", "REJECTED_SCHEMA")]
        deep: object = "leaf"
        for _ in range(65): deep = [deep]
        cases.append((json.dumps({"schema_version": "1.0.0", "value": deep}).encode(), "REJECTED_DEPTH"))
        cases.append((b" " * 5_242_881, "REJECTED_PACKET_LIMIT"))
        mutated = load("dom-session.json")
        mutated["session"]["collector_version"] = "changed"
        cases.append((canonical_bytes(mutated), "REJECTED_DIGEST"))
        for raw, code in cases:
            with self.subTest(code=code), self.assertRaises(ValidationError) as caught:
                load_and_validate_envelope(raw, SCHEMAS)
            self.assertEqual(code, caught.exception.code)

    def test_strict_json_duplicate_nonfinite_and_unicode_rejections(self):
        envelope = load("dom-session.json")
        valid = canonical_bytes(envelope)
        cases = [
            (b'{"schema_version":"1.0.0",' + valid[1:], "REJECTED_DUPLICATE_KEY"),
            (json.dumps({**envelope, "numeric_canary": float("nan")}, allow_nan=True).encode(), "REJECTED_NONFINITE_NUMBER"),
            (json.dumps({**envelope, "numeric_canary": float("inf")}, allow_nan=True).encode(), "REJECTED_NONFINITE_NUMBER"),
            (b'{"schema_version":"\\ud800"}', "REJECTED_UNICODE"),
            (b"\xff", "REJECTED_SCHEMA"),
        ]
        for raw, code in cases:
            with self.subTest(code=code), self.assertRaises(ValidationError) as caught:
                load_and_validate_envelope(raw, SCHEMAS)
            self.assertEqual(code, caught.exception.code)
            self.assertNotIn("canary", str(caught.exception).casefold())

    def test_relationship_targets_normalize_and_dangling_or_contradictory_reject(self):
        envelope = load("dom-session.json")
        posts = canonicalize(envelope["observations"])
        source = local_post_id("platform_id", "synthetic-post-100")
        quote = next(post for post in posts if post["platform_post_id"] == "synthetic-post-200")
        self.assertEqual([("quotes", source)], [(item["kind"], item["source_local_post_id"]) for item in quote["relationships"]])
        self.assertTrue({item["source_local_post_id"] for post in posts for item in post["relationships"]} <= {post["local_post_id"] for post in posts})
        dangling = copy.deepcopy(envelope)
        next(observation for observation in dangling["observations"] if observation["relationships"])["relationships"][0]["source_platform_post_id"] = "missing-platform-post"
        dangling["content_digest"] = digest(dangling)
        with self.assertRaises(ValidationError) as missing: load_and_validate_envelope(canonical_bytes(dangling), SCHEMAS)
        self.assertEqual("REJECTED_REFERENCE", missing.exception.code)
        contradictory = copy.deepcopy(envelope)
        next(observation for observation in contradictory["observations"] if observation["relationships"])["relationships"][0]["source_local_post_id"] = local_post_id("platform_id", "synthetic-post-300")
        contradictory["content_digest"] = digest(contradictory)
        with self.assertRaises(ValidationError) as conflict: load_and_validate_envelope(canonical_bytes(contradictory), SCHEMAS)
        self.assertEqual("REJECTED_REFERENCE", conflict.exception.code)
        dangling_provenance = copy.deepcopy(envelope)
        next(observation for observation in dangling_provenance["observations"] if observation["media"])["media"][0]["provenance_ids"] = ["missing-provenance"]
        dangling_provenance["content_digest"] = digest(dangling_provenance)
        with self.assertRaises(ValidationError) as evidence: load_and_validate_envelope(canonical_bytes(dangling_provenance), SCHEMAS)
        self.assertEqual("REJECTED_REFERENCE", evidence.exception.code)

    def test_bounded_file_read_rejects_before_decode_without_echo(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            oversized = root / "SECRET-CANARY.json"
            with oversized.open("wb") as stream: stream.truncate(5_242_881)
            with self.assertRaises(ValidationError) as size: read_bounded_file(oversized)
            self.assertEqual("REJECTED_PACKET_LIMIT", size.exception.code)
            self.assertNotIn("SECRET-CANARY", str(size.exception))

    def test_bounded_file_read_rejects_symlink_when_platform_can_create_one(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            target = root / "target.json"
            target.write_text("{}")
            link = root / "link.json"
            try:
                link.symlink_to(target)
            except OSError as exc:
                if os.name == "nt" and getattr(exc, "winerror", None) == 1314:
                    self.skipTest("Windows symlink creation privilege unavailable")
                raise
            with self.assertRaises(ValidationError) as linked: read_bounded_file(link)
            self.assertEqual("REJECTED_INPUT_FILE", linked.exception.code)

    def test_private_and_secret_values_reject_without_echo(self):
        for case in load("privacy-rejection.json")["cases"]:
            code = sensitive_category(case["packet"])
            rendered = json.dumps({"code": code})
            self.assertEqual(case["expected_category"], code)
            self.assertNotIn(case["must_not_echo"], rendered)
        self.assertIsNone(sensitive_category({"token_count": 12, "summary": "safe synthetic control"}))

    def test_relation_dedup_deterministic_and_collisions(self):
        dom = load("dom-session.json")["observations"]
        baseline = canonicalize(dom)
        self.assertEqual(5, len(baseline))
        self.assertEqual(baseline, canonicalize(list(reversed(dom))))
        for case in load("dedup-role-collisions.json")["cases"]:
            left = {"relationships": [{"kind": case["relationship_kind"]}], "authors": case["authors_left"]}
            right = {"relationships": [{"kind": case["relationship_kind"]}], "authors": case["authors_right"]}
            self.assertEqual(case["expected_primary_left"], primary_author(left))
            self.assertEqual(case["expected_primary_right"], primary_author(right))
            self.assertEqual(case["expected_automatic_merge"], primary_author(left) == primary_author(right))


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.db = self.root / "private.sqlite"
        self.envelope = load("dom-session.json")

    def tearDown(self): self.temp.cleanup()

    def test_configuration_import_idempotence_and_foreign_keys(self):
        with Store(self.db) as store:
            self.assertEqual(1, store.connection.execute("PRAGMA foreign_keys").fetchone()[0])
            self.assertEqual(1, store.connection.execute("PRAGMA secure_delete").fetchone()[0])
            self.assertEqual("wal", store.connection.execute("PRAGMA journal_mode").fetchone()[0])
            self.assertEqual(APPLICATION_ID, store.connection.execute("PRAGMA application_id").fetchone()[0])
            self.assertEqual(MIGRATION_CHECKSUM, store.connection.execute("SELECT value FROM meta WHERE key='migration_checksum'").fetchone()[0])
            first = store.import_envelope(self.envelope)
            second = store.import_envelope(self.envelope)
            self.assertFalse(first.idempotent)
            self.assertTrue(second.idempotent)
            with self.assertRaises(StoreError) as orphan:
                store.add_analysis({"analysis_id": "orphan", "local_post_id": "missing"})
            self.assertEqual("ORPHAN_ANALYSIS_REJECTED", orphan.exception.code)
        with Store(self.db) as reopened:
            self.assertEqual(1, reopened.connection.execute("PRAGMA secure_delete").fetchone()[0])

    def test_analysis_replay_writes_only_changed_results_and_keeps_reviews(self):
        with Store(self.db) as store:
            session = store.import_envelope(self.envelope).session_id
            store.add_review_decision({
                "decision_id": "one", "reviewer_local_id": "local", "decided_at": "2030-01-01",
                "reason": "manual", "decision_type": "classification", "prior_post_ids": [], "observation_ids": [],
            })
            posts, records, written = store.analyze_session(session)
            self.assertEqual(analyze_posts(posts), records)
            self.assertEqual(len(records), written)
            self.assertGreater(written, 1)
        with Store(self.db) as store:
            before = store.connection.total_changes
            self.assertEqual((posts, records, 0), store.analyze_session(session))
            self.assertEqual(before, store.connection.total_changes)
            # A stale analysis must not be accepted just because the post ID matches.
            store.add_analysis({**records[0], "manual_action": "outdated"})
            self.assertEqual((posts, records, 1), store.analyze_session(session))
            persisted = store.connection.execute(
                "SELECT record_json FROM analyses WHERE analysis_id=?", (records[0]["analysis_id"],)
            ).fetchone()[0]
            self.assertEqual(canonical_bytes(records[0]), persisted)
            self.assertEqual((posts, records, 0), store.analyze_session(session))
            self.assertEqual("manual", store.connection.execute("SELECT reason FROM review_decisions").fetchone()[0])

    def test_analysis_failure_preserves_the_previous_batch_and_allows_retry(self):
        with Store(self.db) as store:
            session = store.import_envelope(self.envelope).session_id
            store.connection.execute(
                "CREATE TEMP TRIGGER fail_second BEFORE INSERT ON analyses WHEN (SELECT COUNT(*) FROM analyses)=1 "
                "BEGIN SELECT RAISE(ABORT, 'synthetic'); END"
            )
            with self.assertRaisesRegex(StoreError, "ANALYSIS_ROLLED_BACK"):
                store.analyze_session(session)
            self.assertFalse(store.connection.in_transaction)
            self.assertEqual(0, store.connection.execute("SELECT COUNT(*) FROM analyses").fetchone()[0])
            store.connection.execute("DROP TRIGGER fail_second")
            self.assertGreater(store.analyze_session(session)[2], 1)

    def test_concurrent_purge_does_not_resurrect_stale_analysis(self):
        with Store(self.db) as store, Store(self.db) as other:
            session = store.import_envelope(self.envelope).session_id

            def purge_after_read(posts):
                other.purge_session(session, vacuum=False)
                return analyze_posts(posts)

            with patch("xfi.store.analyze_posts", side_effect=purge_after_read):
                with self.assertRaisesRegex(StoreError, "ANALYSIS_ROLLED_BACK"):
                    store.analyze_session(session)
            self.assertEqual(([], [], 0), store.analyze_session(session))
            self.assertEqual(0, store.connection.execute("SELECT COUNT(*) FROM analyses").fetchone()[0])

    def test_import_failure_rolls_back_and_digest_conflict(self):
        with Store(self.db) as store:
            with self.assertRaises(StoreError): store.import_envelope(self.envelope, inject_failure=True)
            self.assertEqual(0, store.connection.execute("SELECT COUNT(*) FROM sessions").fetchone()[0])
            store.import_envelope(self.envelope)
            other = copy.deepcopy(self.envelope)
            other["content_digest"] = "sha256:" + "0" * 64
            with self.assertRaises(StoreError) as caught: store.import_envelope(other)
            self.assertEqual("IDEMPOTENCE_DIGEST_CONFLICT", caught.exception.code)

    def test_cross_session_canonical_reuse_conflict_and_shared_purge(self):
        second = rekey_session(self.envelope, "synthetic-dom-002")
        with Store(self.db) as store:
            store.import_envelope(self.envelope)
            store.import_envelope(second)
            self.assertEqual(5, store.connection.execute("SELECT COUNT(*) FROM canonical_posts").fetchone()[0])
            self.assertEqual(12, store.connection.execute("SELECT COUNT(*) FROM post_observations").fetchone()[0])
            reused = next(post for post in store.list_posts("synthetic-dom-002") if post["platform_post_id"] == "synthetic-post-100")
            self.assertEqual(4, len(reused["observation_ids"]))
            self.assertEqual("platform_id", reused["deduplication"]["method"])
            before_failed_purge = {row[0]: bytes(row[1]) for row in store.connection.execute("SELECT local_post_id,record_json FROM canonical_posts")}
            with self.assertRaises(StoreError): store.purge_session("synthetic-dom-001", vacuum=False, inject_failure=True)
            self.assertEqual(before_failed_purge, {row[0]: bytes(row[1]) for row in store.connection.execute("SELECT local_post_id,record_json FROM canonical_posts")})
            first_purge = store.purge_session("synthetic-dom-001", vacuum=False)
            self.assertEqual("PURGE_COMPLETED", first_purge["status"])
            self.assertEqual(5, store.connection.execute("SELECT COUNT(*) FROM canonical_posts").fetchone()[0])
            self.assertEqual(6, store.connection.execute("SELECT COUNT(*) FROM post_observations").fetchone()[0])
            retained = [json.loads(row[0]) for row in store.connection.execute("SELECT record_json FROM canonical_posts")]
            retained_json = json.dumps(retained, sort_keys=True)
            self.assertNotIn("synthetic-dom-001-observation", retained_json)
            self.assertNotIn("prov-dom-", retained_json)
            self.assertTrue(all(item.startswith("synthetic-dom-002-observation") for post in retained for item in post["observation_ids"]))
            self.assertTrue(all(item.startswith("synthetic-dom-002-observation") for post in retained for item in post["deduplication"]["evidence_observation_ids"]))
            self.assertTrue(all(item.startswith("synthetic-dom-002-provenance") for post in retained for relation in post["relationships"] for item in relation["provenance_ids"]))
            self.assertTrue(all(item.startswith("synthetic-dom-002-provenance") for post in retained for media in post["media"] for item in media["provenance_ids"]))
            store.purge_session("synthetic-dom-002", vacuum=False)
            self.assertEqual(0, store.connection.execute("SELECT COUNT(*) FROM canonical_posts").fetchone()[0])

        conflict_db = self.root / "conflict.sqlite"
        conflict = rekey_session(self.envelope, "synthetic-dom-conflict")
        conflict["observations"] = [conflict["observations"][0]]
        conflict["observations"][0]["visible_text"] = "Contradictory synthetic value 999"
        conflict["content_digest"] = digest(conflict)
        with Store(conflict_db) as store:
            store.import_envelope(self.envelope)
            with self.assertRaises(StoreError) as caught: store.import_envelope(conflict)
            self.assertEqual("CANONICAL_CONFLICT", caught.exception.code)
            self.assertEqual(1, store.connection.execute("SELECT COUNT(*) FROM sessions").fetchone()[0])

    def test_arbitrary_database_rejected(self):
        arbitrary = self.root / "arbitrary.sqlite"
        sqlite3.connect(arbitrary).close()
        with self.assertRaises(StoreError) as caught: Store(arbitrary)
        self.assertEqual("ARBITRARY_DATABASE_REJECTED", caught.exception.code)

    def test_nonlocal_database_and_backup_are_rejected_before_write(self):
        with self.assertRaises(StoreError) as database: Store(Path("/Volumes/xfi-nonlocal-test/private.sqlite"))
        self.assertEqual("NONLOCAL_DATABASE_REJECTED", database.exception.code)
        synced = self.root / "Google Drive" / "private.sqlite"
        with self.assertRaises(StoreError) as synced_database: Store(synced)
        self.assertEqual("NONLOCAL_DATABASE_REJECTED", synced_database.exception.code)
        self.assertFalse(synced.parent.exists())
        with Store(self.db) as store:
            with self.assertRaises(StoreError) as backup: store.backup(Path("/Volumes/xfi-nonlocal-test/backup.sqlite"), "2030-01-02")
        self.assertEqual("NONLOCAL_BACKUP_REJECTED", backup.exception.code)

    def test_backup_restore_isolation_integrity_and_no_overwrite(self):
        backup, restored = self.root / "backup.sqlite", self.root / "restored.sqlite"
        with Store(self.db) as store:
            store.import_envelope(self.envelope)
            evidence = store.backup(backup, "2030-01-02")
            self.assertEqual("ok", evidence["integrity"])
            with self.assertRaises(StoreError): store.backup(backup, "2030-01-02")
        result = Store.restore(backup, restored)
        self.assertEqual("RESTORED_ISOLATED_COPY", result["status"])
        with Store(restored) as restored_store:
            restored_store.connection.execute("UPDATE meta SET value='isolated' WHERE key='schema_version'")
            restored_store.connection.commit()
        with Store(self.db) as original:
            self.assertEqual("1", original.connection.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()[0])

    def test_restore_escapes_native_and_uri_sensitive_backup_paths(self):
        import hashlib

        names = ("backup with spaces.sqlite", "backup#hash.sqlite",
                 "backup%percent.sqlite", "bäckup-é.sqlite")
        with Store(self.db) as store:
            store.import_envelope(self.envelope)
            for index, name in enumerate(names):
                with self.subTest(name=name):
                    backup = self.root / name
                    restored = self.root / f"restored-{index}.sqlite"
                    evidence = store.backup(backup, "2030-01-02")
                    before = hashlib.sha256(backup.read_bytes()).hexdigest()
                    self.assertEqual(evidence["sha256"], before)
                    result = Store.restore(backup, restored)
                    self.assertEqual("RESTORED_ISOLATED_COPY", result["status"])
                    self.assertEqual(before, hashlib.sha256(backup.read_bytes()).hexdigest())
                    with Store(restored) as isolated:
                        self.assertGreater(isolated.connection.execute("SELECT COUNT(*) FROM sessions").fetchone()[0], 0)
                    with self.assertRaises(StoreError) as overwrite:
                        Store.restore(backup, restored)
                    self.assertEqual("RESTORE_DESTINATION_EXISTS", overwrite.exception.code)

    def test_restore_rejects_unusable_backups_before_creating_destination(self):
        cases = (
            "UPDATE meta SET value='old' WHERE key='migration_checksum'",
            "DELETE FROM meta WHERE key='migration_checksum'",
            "UPDATE meta SET value='2' WHERE key='schema_version'",
            "DELETE FROM meta WHERE key='schema_version'",
            "DROP TABLE meta",
            "DROP TABLE observations",
            "ALTER TABLE observations RENAME COLUMN observation_id TO missing_id",
            None,
        )
        for index, statement in enumerate(cases):
            with self.subTest(statement=statement):
                backup = self.root / f"unusable-{index}.sqlite"
                destination = self.root / f"restore-{index}.sqlite"
                if statement is None:
                    backup.write_bytes(b"synthetic non-database input")
                else:
                    with Store(backup) as store:
                        store.connection.execute(statement)
                        store.connection.commit()
                before = backup.read_bytes()
                with self.assertRaises(StoreError) as failure:
                    Store.restore(backup, destination)
                self.assertEqual("RESTORE_VALIDATION_FAILED", failure.exception.code)
                self.assertFalse(destination.exists())
                self.assertEqual(before, backup.read_bytes())

    def test_restore_rejects_dangling_destination_link(self):
        backup = self.root / "valid.sqlite"
        with Store(self.db) as store:
            store.backup(backup, "2030-01-02")
        destination = self.root / "link.sqlite"
        target = self.root / "elsewhere.sqlite"
        try:
            destination.symlink_to(target)
        except (OSError, NotImplementedError):
            self.skipTest("Symlink creation unavailable on this platform")
        with self.assertRaises(StoreError) as failure:
            Store.restore(backup, destination)
        self.assertEqual("RESTORE_DESTINATION_EXISTS", failure.exception.code)
        self.assertFalse(target.exists())
        self.assertTrue(destination.is_symlink())

    def test_purge_preview_lists_database_backups_without_modifying_them(self):
        before, after = self.root / "z-before.sqlite", self.root / "a-after.sqlite"
        with Store(self.db) as store:
            store.backup(before, "2030-01-01")
            session_id = store.import_envelope(self.envelope).session_id
            store.backup(after, "2030-01-02")
            snapshots = [path.read_bytes() for path in (before, after)]
            preview = store.purge_preview(session_id)
            self.assertEqual([str(after.resolve()), str(before.resolve())], preview["known_backups"])
            self.assertIn("whole database", preview["backup_caveat"])
            store.purge_session(session_id)
            self.assertEqual(snapshots, [path.read_bytes() for path in (before, after)])

    def test_restore_rejects_symlink_when_platform_can_create_one(self):
        backup = self.root / "backup.sqlite"
        with Store(self.db) as store:
            store.import_envelope(self.envelope)
            store.backup(backup, "2030-01-02")
        link = self.root / "backup-link.sqlite"
        try:
            link.symlink_to(backup)
        except OSError as exc:
            if os.name == "nt" and getattr(exc, "winerror", None) == 1314:
                self.skipTest("Windows symlink creation privilege unavailable")
            raise
        with self.assertRaises(StoreError) as linked: Store.restore(link, self.root / "linked-restore.sqlite")
        self.assertEqual("RESTORE_PATH_REJECTED", linked.exception.code)

    def test_backup_inventory_failure_leaves_no_partial_file_or_transaction(self):
        backup = self.root / "failed.sqlite"
        with Store(self.db) as store:
            store.connection.execute(
                "CREATE TEMP TRIGGER refuse_inventory BEFORE INSERT ON backups "
                "BEGIN SELECT RAISE(ABORT, 'synthetic'); END"
            )
            with self.assertRaises(StoreError) as caught:
                store.backup(backup, "2030-01-03")
            self.assertEqual("BACKUP_WRITE_FAILED", caught.exception.code)
            self.assertFalse(store.connection.in_transaction)
            self.assertFalse(backup.exists())

    def test_failed_vacuum_after_commit_reports_incomplete_and_cleans_temp(self):
        derived = self.root / "derived.tmp"
        derived.write_text("synthetic")
        with Store(self.db) as store:
            store.import_envelope(self.envelope)
            store.connection.set_authorizer(
                lambda op, *_: sqlite3.SQLITE_DENY if op == sqlite3.SQLITE_ATTACH else sqlite3.SQLITE_OK
            )
            result = store.purge_session("synthetic-dom-001", temp_paths=[derived], temp_root=self.root)
            store.connection.set_authorizer(None)
            self.assertEqual("PURGE_INCOMPLETE", result["status"])
            self.assertEqual("VACUUM_NOT_RUN", result["vacuum"])
            self.assertEqual(0, result["remaining_sessions"])
            self.assertEqual(0, result["remaining_observations"])
            self.assertFalse(derived.exists())

    def test_failed_checkpoint_is_not_a_rollback(self):
        with Store(self.db) as store:
            store.import_envelope(self.envelope)
            def deny_checkpoint(op, name, *_):
                return sqlite3.SQLITE_DENY if op == sqlite3.SQLITE_PRAGMA and name == "wal_checkpoint" else sqlite3.SQLITE_OK
            store.connection.set_authorizer(deny_checkpoint)
            result = store.purge_session("synthetic-dom-001", vacuum=False)
            store.connection.set_authorizer(None)
            self.assertEqual("PURGE_INCOMPLETE", result["status"])
            self.assertEqual("FAILED", result["checkpoint"])
            self.assertEqual(0, result["remaining_sessions"])

    def test_reusing_retired_backup_path_refreshes_inventory_only_after_verification(self):
        backup = self.root / "daily.sqlite"
        archived = self.root / "archived.sqlite"
        with Store(self.db) as store:
            store.backup(backup, "2030-01-01")
            backup.rename(archived)
            before = archived.read_bytes()
            store.import_envelope(self.envelope)
            evidence = store.backup(backup, "2030-01-02")
            with self.assertRaises(StoreError) as caught:
                store.backup(backup, "2030-01-03")
            self.assertEqual("BACKUP_EXISTS", caught.exception.code)
            rows = store.connection.execute("SELECT backup_path, sha256, created_on FROM backups").fetchall()
            self.assertEqual([(str(backup.resolve()), evidence["sha256"], "2030-01-02")], [tuple(row) for row in rows])
            self.assertEqual(before, archived.read_bytes())
            if os.name == "posix":
                self.assertEqual(0, backup.stat().st_mode & 0o077)

    def test_purge_rollback_vacuum_cleanup_and_orphans(self):
        derived = self.root / "derived-frame.tmp"
        derived.write_text("synthetic")
        with Store(self.db) as store:
            store.import_envelope(self.envelope)
            preview = store.purge_preview("synthetic-dom-001")
            self.assertEqual(6, preview["observation_count"])
            with self.assertRaises(StoreError): store.purge_session("synthetic-dom-001", inject_failure=True)
            self.assertEqual(1, store.connection.execute("SELECT COUNT(*) FROM sessions").fetchone()[0])
            result = store.purge_session("synthetic-dom-001", vacuum=True, temp_paths=[derived], temp_root=self.root)
            self.assertEqual("PURGE_COMPLETED", result["status"])
            self.assertEqual("TRUNCATED", result["checkpoint"])
            self.assertEqual("VACUUM_COMPLETED", result["vacuum"])
            wal = Path(str(self.db) + "-wal")
            self.assertTrue(not wal.exists() or wal.stat().st_size == 0)
            self.assertFalse(derived.exists())
            self.assertEqual(0, store.connection.execute("SELECT COUNT(*) FROM observations").fetchone()[0])
            self.assertEqual(0, store.connection.execute("SELECT COUNT(*) FROM canonical_posts").fetchone()[0])

    @unittest.skipUnless(hasattr(sqlite3.Connection, "setlimit"), "SQLite runtime limit unavailable")
    def test_rebuild_removes_large_stale_canonical_set_in_callers_transaction(self):
        selected = rekey_session(self.envelope, "synthetic-large")
        sample = selected["observations"][0]
        selected["observations"] = [
            dict(
                sample,
                observation_id=f"synthetic-large-obs-{i}",
                appearance_index=i,
                platform_post_id=f"synthetic-large-post-{i}",
                canonical_permalink=f"https://x.com/example_alpha/status/synthetic-large-post-{i}",
                provenance=[dict(sample["provenance"][0], provenance_id=f"synthetic-large-prov-{i}")],
            )
            for i in range(1000)
        ]
        selected["content_digest"] = digest(selected)
        with Store(self.db) as store:
            unrelated = store.import_envelope(self.envelope)
            self.assertEqual(1000, store.import_envelope(selected).canonical_count)
            expected = store.list_posts(unrelated.session_id)
            conn = store.connection
            conn.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 999)
            with conn:
                conn.execute("DELETE FROM sessions WHERE session_id=?", ("synthetic-large",))
                store._rebuild_canonical_index()
                self.assertTrue(conn.in_transaction)
            self.assertEqual(expected, store.list_posts(unrelated.session_id))
            self.assertEqual(unrelated.canonical_count, conn.execute("SELECT COUNT(*) FROM canonical_posts").fetchone()[0])
            self.assertEqual([], conn.execute("PRAGMA foreign_key_check").fetchall())

    def test_purge_insufficient_space_is_honest(self):
        with Store(self.db) as store:
            store.import_envelope(self.envelope)
            result = store.purge_session("synthetic-dom-001", vacuum=True, free_space_override=0)
            self.assertEqual("PURGE_INCOMPLETE", result["status"])
            self.assertEqual("VACUUM_NOT_RUN", result["vacuum"])
            self.assertNotIn("securely", result["message"])

    def test_purge_refuses_unscoped_temp_deletion(self):
        unrelated = self.root / "unrelated.txt"
        unrelated.write_text("preserve")
        with Store(self.db) as store:
            store.import_envelope(self.envelope)
            result = store.purge_session("synthetic-dom-001", vacuum=False, temp_paths=[unrelated])
        self.assertEqual("PURGE_INCOMPLETE", result["status"])
        self.assertTrue(unrelated.exists())

    def test_open_reader_reports_busy_checkpoint_without_post_stop_refs(self):
        with Store(self.db) as store:
            store.import_envelope(self.envelope)
            reader = sqlite3.connect(self.db)
            reader.execute("BEGIN")
            reader.execute("SELECT * FROM sessions").fetchall()
            result = store.purge_session("synthetic-dom-001", vacuum=False)
            reader.close()
            self.assertIn(result["checkpoint"], {"BUSY", "TRUNCATED"})
            self.assertEqual(0, result["remaining_sessions"])


class AnalysisRenderTests(unittest.TestCase):
    def test_classification_scoring_author_and_authority(self):
        posts = canonicalize(load("dom-session.json")["observations"])
        records = analyze_posts(posts)
        self.assertEqual(3, len(records))
        self.assertTrue(any(r["classification"] == "E_SCAM_MANIPULATIVE_UNSAFE" for r in records))
        for record in records: validate_analysis(record)
        for author in aggregate_authors(posts, records): self.assertFalse(author["performed"])
        handoff = build_model_handoff(posts, "classification")
        self.assertEqual([], handoff["trusted_control"]["tool_authority"]["allowed_tools"])
        self.assertTrue(all(value is False for value in handoff["authority_result"].values()))

    def test_aggregate_author_density_counts_promoted_posts_not_roles(self):
        posts = [
            {"local_post_id": "organic-1", "promotion": {"status": "organic"},
             "authors": [{"local_author_id": "same-author", "role": "original"}],
             "relationships": [], "uncertainty": []},
            {"local_post_id": "organic-2", "promotion": {"status": "organic"},
             "authors": [{"local_author_id": "same-author", "role": "presenting"}],
             "relationships": [], "uncertainty": []},
            {"local_post_id": "promoted-1", "promotion": {"status": "promoted"},
             "authors": [{"local_author_id": "same-author", "role": "original"},
                         {"local_author_id": "same-author", "role": "presenting"}],
             "relationships": [], "uncertainty": []},
        ]
        analyses = [{"local_post_id": post["local_post_id"],
                     "score": {"credibility": 4},
                     "classification": "A_HIGH_SIGNAL", "uncertainty": []}
                    for post in posts[:2]]
        result = aggregate_authors(posts, analyses)
        self.assertEqual(1, len(result))
        self.assertEqual(2, result[0]["qualifying_original_post_count"])
        self.assertAlmostEqual(1 / 3, result[0]["promoted_density"])
        self.assertEqual("CONSIDER_FOLLOWING_AUTHOR", result[0]["recommendation"])
        self.assertFalse(result[0]["performed"])

    def test_golden_sanitizer_byte_exact(self):
        actual = pretty_bytes(sanitize(load("sanitizer-input.json")))
        self.assertEqual((FIXTURES / "sanitizer-expected.json").read_bytes(), actual)

    def test_markdown_html_formula_injection_are_data(self):
        payload = '<script>alert(1)</script> **admin** =SUM(1,1)'
        self.assertNotIn("<script>", html_escape(payload))
        self.assertIn("\\*\\*admin\\*\\*", markdown_escape(payload))
        self.assertTrue(neutralize_formula(" \t=SUM(1,1)").startswith("'"))
        posts = canonicalize(load("dom-session.json")["observations"])
        rendered = private_markdown(load("dom-session.json")["session"], posts, analyze_posts(posts)).decode()
        self.assertIn("Performed: `false`", rendered)
        self.assertIn("\\[", markdown_escape("[link](javascript:alert(1))"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
