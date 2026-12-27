import contextlib
import io
import sqlite3
import tempfile
import unittest
from pathlib import Path

from webauth.cli import main


class CliTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = str(Path(self.tmp.name) / "t.db")

    def tearDown(self):
        self.tmp.cleanup()

    def run_cli(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = main(["--db", self.db, *argv])
        return code, out.getvalue().strip()

    def sql(self, q, *params):
        conn = sqlite3.connect(self.db)
        with conn:
            rows = conn.execute(q, params).fetchall()
        conn.close()
        return rows

    def test_login_check_logout(self):
        self.run_cli("add-user", "ann", "pw")
        code, token = self.run_cli("login", "ann", "pw")
        self.assertEqual(code, 0)
        self.assertEqual(self.run_cli("check", token), (0, "ann"))
        self.run_cli("logout", token)
        self.assertEqual(self.run_cli("check", token)[0], 1)

    def test_wrong_password_is_recorded(self):
        self.run_cli("add-user", "ann", "pw")
        self.assertEqual(self.run_cli("login", "ann", "nope")[0], 1)
        self.assertEqual(self.sql("SELECT name, ok FROM login_attempts"), [("ann", 0)])

    def test_check_refreshes_last_seen(self):
        self.run_cli("add-user", "ann", "pw")
        _, token = self.run_cli("login", "ann", "pw")
        self.sql("UPDATE sessions SET last_seen_at = '2020-01-01 00:00:00'")
        self.run_cli("check", token)
        (seen,), = self.sql("SELECT last_seen_at FROM sessions")
        self.assertGreater(seen, "2020-01-01 00:00:00")

    def test_deactivate_moves_user_to_archive(self):
        self.run_cli("add-user", "ann", "pw")
        self.run_cli("login", "ann", "pw")
        self.run_cli("deactivate-user", "ann")
        self.assertEqual(self.sql("SELECT count(*) FROM users"), [(0,)])
        self.assertEqual(self.sql("SELECT count(*) FROM sessions"), [(0,)])
        self.assertEqual(self.sql("SELECT name FROM users_archive"), [("ann",)])

    def test_purge_tokens_keeps_recent(self):
        self.run_cli("add-user", "ann", "pw")
        self.sql("INSERT INTO reset_tokens (id, user_id, created_at) VALUES ('old', 1, datetime('now', '-31 days'))")
        self.sql("INSERT INTO reset_tokens (id, user_id) VALUES ('new', 1)")
        self.run_cli("purge-tokens")
        self.assertEqual(self.sql("SELECT id FROM reset_tokens"), [("new",)])

    def test_purge_attempts_keeps_recent(self):
        self.run_cli("list-sessions")
        self.sql("INSERT INTO login_attempts (name, ok, created_at) VALUES ('x', 0, datetime('now', '-40 days'))")
        self.sql("INSERT INTO login_attempts (name, ok) VALUES ('y', 1)")
        self.run_cli("purge-attempts")
        self.assertEqual(self.sql("SELECT name FROM login_attempts"), [("y",)])


if __name__ == "__main__":
    unittest.main()
