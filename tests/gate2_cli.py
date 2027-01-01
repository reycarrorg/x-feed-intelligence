#!/usr/bin/env python3
"""End-to-end CLI evidence for retention, backup/restore, report, and review surfaces."""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from threading import Event
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
PACKET = ROOT / "fixtures/synthetic/v1/dom-session.json"


class CLITests(unittest.TestCase):
    def command(self, *arguments: object, expected: int = 0) -> dict:
        environment = dict(os.environ)
        environment["PYTHONPATH"] = str(ROOT / "src")
        completed = subprocess.run([sys.executable, "-m", "xfi", *map(str, arguments)], cwd=ROOT, env=environment, capture_output=True, text=True)
        self.last_completed = completed
        self.assertEqual(expected, completed.returncode, completed.stderr or completed.stdout)
        return json.loads(completed.stdout if expected == 0 else completed.stderr)

    def test_full_local_operator_surface(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            database = root / "private.sqlite"
            backup = root / "backup.sqlite"
            restored = root / "restored.sqlite"
            report = root / "private-report.json"
            decision = root / "decision.json"
            imported = self.command("import", PACKET, "--database", database)
            session = imported["session_id"]
            initial = self.command("analyze", "--database", database, "--session", session)
            replay = self.command("analyze", "--database", database, "--session", session)
            self.assertEqual("ANALYZED", initial["status"])
            self.assertGreater(initial["analysis_count"], 0)
            self.assertEqual(initial["analysis_count"], initial["analysis_rows_written"])
            self.assertEqual({**initial, "analysis_rows_written": 0}, replay)
            report_result = self.command("report", "--database", database, "--session", session, "--output", report, "--format", "json")
            self.assertEqual("PRIVATE_REPORT_CREATED", report_result["status"])
            backup_result = self.command("backup", "--database", database, "--output", backup, "--created-on", "2030-01-02")
            self.assertEqual("BACKUP_CREATED", backup_result["status"])
            self.assertIn("separate retained copy", backup_result["caveat"])
            self.assertEqual("BACKUP_EXISTS", self.command("backup", "--database", database, "--output", backup, "--created-on", "2030-01-02", expected=2)["code"])
            restored_result = self.command("restore", backup, "--output", restored)
            self.assertEqual("RESTORED_ISOLATED_COPY", restored_result["status"])
            self.assertEqual("RESTORE_DESTINATION_EXISTS", self.command("restore", backup, "--output", restored, expected=2)["code"])
            preview = self.command("purge-preview", "--database", database, "--session", session)
            self.assertEqual(6, preview["observation_count"])
            mismatch = self.command("purge", "--database", database, "--session", session, "--confirm-session", "wrong", expected=2)
            self.assertEqual("PURGE_CONFIRMATION_MISMATCH", mismatch["code"])
            decision.write_text(json.dumps({"decision_id": "decision-001", "reviewer_local_id": "reviewer-local", "decided_at": "2030-01-02T00:00:00Z", "reason": "Synthetic evidence review", "decision_type": "classification", "prior_post_ids": [], "observation_ids": []}))
            recorded = self.command("review-decision", decision, "--database", database)
            self.assertFalse(recorded["performed_account_action"])
            purged = self.command("purge", "--database", database, "--session", session, "--confirm-session", session, "--no-vacuum")
            self.assertEqual("PURGE_COMPLETED", purged["status"])
            self.assertTrue(backup.exists() and restored.exists(), "purge must preserve separately retained backup/restore copies")

    def test_malformed_import_leaves_destination_untouched_while_valid_import_proceeds(self):
        with patch.object(sys, "path", [str(ROOT / "src"), *sys.path]):
            from xfi import cli

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            malformed = root / "malformed.json"
            malformed.write_text('{"schema_version":"1.0.0",', encoding="utf-8")
            unused_database = root / "unused" / "uninitialized.sqlite"
            rejection = self.command("import", malformed, "--database", unused_database, expected=2)
            self.assertEqual({"code": "REJECTED_SCHEMA", "status": "ERROR"}, rejection)
            self.assertFalse(unused_database.parent.exists())

            database = root / "shared.sqlite"
            validation_started, finish_validation = Event(), Event()
            load = cli.load_envelope

            def pause_before_validation(packet):
                validation_started.set()
                if not finish_validation.wait(timeout=10):
                    raise RuntimeError("synthetic validation gate timed out")
                return load(packet)

            stdout, stderr = io.StringIO(), io.StringIO()
            with (patch.object(cli, "load_envelope", side_effect=pause_before_validation),
                  redirect_stdout(stdout), redirect_stderr(stderr), ThreadPoolExecutor(max_workers=1) as pool):
                invalid = pool.submit(cli.run, ["import", str(malformed), "--database", str(database)])
                try:
                    self.assertTrue(validation_started.wait(timeout=5))
                    self.assertFalse(database.exists(), "malformed import opened SQLite during validation")
                    valid = self.command("import", PACKET, "--database", database)
                finally:
                    finish_validation.set()
                self.assertEqual(2, invalid.result(timeout=5))

            self.assertGreater(valid["canonical_count"], 0)
            self.assertEqual("", stdout.getvalue())
            self.assertEqual(rejection, json.loads(stderr.getvalue()))
            self.assertTrue(self.command("import", PACKET, "--database", database)["idempotent"])

    def test_restore_digest_error_retains_output_and_reports_safe_recovery(self):
        with patch.object(sys, "path", [str(ROOT / "src"), *sys.path]):
            from xfi.cli import run
            from xfi.store import Store

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            backup, output = root / "backup.sqlite", root / "DO-NOT-ECHO-CANARY.sqlite"
            with Store(root / "original.sqlite") as original:
                original.backup(backup, "2030-01-02")
            before = backup.read_bytes()
            stdout, stderr = io.StringIO(), io.StringIO()
            with patch("xfi.store._sha256", side_effect=OSError("DO-NOT-ECHO-CANARY")), \
                    redirect_stdout(stdout), redirect_stderr(stderr):
                code = run(["restore", str(backup), "--output", str(output)])
            self.assertEqual(2, code)
            self.assertEqual("", stdout.getvalue())
            self.assertNotIn("DO-NOT-ECHO-CANARY", stderr.getvalue())
            result = json.loads(stderr.getvalue())
            self.assertEqual("ERROR", result["status"])
            self.assertEqual("RESTORE_DIGEST_FAILED_OUTPUT_RETAINED", result["code"])
            self.assertIn("before using it", result["message"])
            self.assertIn("new output name", result["message"])
            self.assertNotIn("sha256", result)
            self.assertTrue(output.is_file())
            self.assertEqual(before, backup.read_bytes())
            with Store(output) as isolated:
                self.assertEqual("ok", isolated.connection.execute("PRAGMA integrity_check").fetchone()[0])
            self.assertEqual("RESTORE_DESTINATION_EXISTS", self.command("restore", backup, "--output", output, expected=2)["code"])

    def test_cli_rejections_do_not_echo_path_or_canary(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            oversized = root / "DO-NOT-ECHO-CANARY.json"
            with oversized.open("wb") as stream: stream.truncate(5_242_881)
            result = self.command("validate", oversized, expected=2)
            rendered = json.dumps(result)
            self.assertEqual("REJECTED_PACKET_LIMIT", result["code"])
            self.assertNotIn("DO-NOT-ECHO-CANARY", rendered)

    def test_strict_json_errors_are_category_only_without_traceback(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            cases = [
                (b'{"schema_version":"1.0.0","schema_version":"1.0.0"}', "REJECTED_DUPLICATE_KEY"),
                (b'{"schema_version":NaN}', "REJECTED_NONFINITE_NUMBER"),
                (b'{"schema_version":Infinity}', "REJECTED_NONFINITE_NUMBER"),
                (b'{"schema_version":"\\ud800"}', "REJECTED_UNICODE"),
                (b'\xff', "REJECTED_SCHEMA"),
            ]
            for index, (raw, code) in enumerate(cases):
                packet = root / f"invalid-{index}.json"
                packet.write_bytes(raw)
                with self.subTest(code=code):
                    result = self.command("validate", packet, expected=2)
                    self.assertEqual(code, result["code"])
                    self.assertNotIn("Traceback", self.last_completed.stderr)
                    self.assertEqual({"code", "status"}, set(result))


if __name__ == "__main__": unittest.main(verbosity=2)
