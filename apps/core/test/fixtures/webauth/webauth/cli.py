import argparse
import sys

from . import config
from .auth import hash_password, new_token, token_id, verify_password
from .db import connect


def cmd_add_user(conn, args):
    with conn:
        conn.execute(
            "INSERT INTO users (name, password_hash) VALUES (?, ?)",
            (args.name, hash_password(args.password)),
        )
    print(f"added {args.name}")


def cmd_login(conn, args):
    user = conn.execute("SELECT id, password_hash FROM users WHERE name = ?", (args.name,)).fetchone()
    ok = user is not None and verify_password(args.password, user["password_hash"])
    with conn:
        conn.execute(
            "INSERT INTO login_attempts (name, ok, user_agent) VALUES (?, ?, ?)",
            (args.name, int(ok), args.user_agent),
        )
        if not ok:
            print("wrong name or password", file=sys.stderr)
            return 1
        token = new_token()
        conn.execute(
            "INSERT INTO sessions (id, user_id, user_agent) VALUES (?, ?, ?)",
            (token_id(token), user["id"], args.user_agent),
        )
    print(token)


def cmd_check(conn, args):
    sid = token_id(args.token)
    row = conn.execute(
        "SELECT u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?", (sid,)
    ).fetchone()
    if row is None:
        print("no session", file=sys.stderr)
        return 1
    # 每次带着令牌来访都刷新 last_seen_at：活跃的会话不该被踢
    with conn:
        conn.execute("UPDATE sessions SET last_seen_at = datetime('now') WHERE id = ?", (sid,))
    print(row["name"])


def cmd_logout(conn, args):
    with conn:
        conn.execute("DELETE FROM sessions WHERE id = ?", (token_id(args.token),))
    print("logged out")


def cmd_list_sessions(conn, args):
    rows = conn.execute(
        "SELECT s.id, u.name, s.created_at, s.last_seen_at, s.user_agent "
        "FROM sessions s JOIN users u ON u.id = s.user_id ORDER BY s.created_at"
    )
    for r in rows:
        print(f"{r['id'][:12]}  {r['name']:<12} {r['created_at']}  {r['last_seen_at']}  {r['user_agent'] or ''}")


def cmd_deactivate_user(conn, args):
    user = conn.execute("SELECT id, name, created_at FROM users WHERE name = ?", (args.name,)).fetchone()
    if user is None:
        print(f"no user {args.name}", file=sys.stderr)
        return 1
    with conn:
        conn.execute(
            "INSERT INTO users_archive (id, name, created_at) VALUES (?, ?, ?)",
            (user["id"], user["name"], user["created_at"]),
        )
        conn.execute("DELETE FROM sessions WHERE user_id = ?", (user["id"],))
        conn.execute("DELETE FROM reset_tokens WHERE user_id = ?", (user["id"],))
        conn.execute("DELETE FROM users WHERE id = ?", (user["id"],))
    print(f"deactivated {args.name}")


def cmd_purge_tokens(conn, args):
    with conn:
        n = conn.execute(
            "DELETE FROM reset_tokens WHERE created_at < datetime('now', ?)",
            (f"-{config.TOKEN_DAYS} days",),
        ).rowcount
    print(f"purged {n} reset tokens")


def cmd_purge_attempts(conn, args):
    with conn:
        n = conn.execute(
            "DELETE FROM login_attempts WHERE created_at < datetime('now', ?)",
            (f"-{config.ATTEMPT_DAYS} days",),
        ).rowcount
    print(f"purged {n} login attempts")


def build_parser():
    p = argparse.ArgumentParser(prog="webauth")
    p.add_argument("--db", default=".data/webauth.db", help="SQLite 文件，默认 ./.data/webauth.db")
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("add-user")
    s.add_argument("name")
    s.add_argument("password")
    s.set_defaults(fn=cmd_add_user)

    s = sub.add_parser("login")
    s.add_argument("name")
    s.add_argument("password")
    s.add_argument("--user-agent")
    s.set_defaults(fn=cmd_login)

    s = sub.add_parser("check")
    s.add_argument("token")
    s.set_defaults(fn=cmd_check)

    s = sub.add_parser("logout")
    s.add_argument("token")
    s.set_defaults(fn=cmd_logout)

    s = sub.add_parser("list-sessions")
    s.set_defaults(fn=cmd_list_sessions)

    s = sub.add_parser("deactivate-user")
    s.add_argument("name")
    s.set_defaults(fn=cmd_deactivate_user)

    s = sub.add_parser("purge-tokens")
    s.set_defaults(fn=cmd_purge_tokens)

    s = sub.add_parser("purge-attempts")
    s.set_defaults(fn=cmd_purge_attempts)
    return p


def main(argv=None):
    args = build_parser().parse_args(argv)
    conn = connect(args.db)
    return args.fn(conn, args) or 0
