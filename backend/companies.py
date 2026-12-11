"""Many companies on one PetroKenya server.

Each customer company has its own SQLite database, receipt photos and backups in its own
folder, so one company can never see another's records. This module keeps the list of
companies in a small database of its own (platform.sqlite3, next to the main database).

The company the server was first set up for is the "home" company: it keeps the original
database (PK_DB) and folders, people sign in to it without a company code, and its admins
run the whole service (the owner dashboard).

Standard library only.
"""

import json
import os
import re
import sqlite3
import threading
from datetime import datetime, timezone
from http import HTTPStatus

from business import Error

# A company code is what people type when signing in: 3–20 lower-case letters, digits or dashes
CODE_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,18}[a-z0-9]$")
RESERVED_CODES = frozenset({
    "api", "www", "admin", "owner", "owners", "app", "help", "support", "demo", "test", "petrokenya",
    "billing", "signup", "login", "static", "mail", "root", "system", "home", "welcome"})


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def make_code(name):
    """A company code suggested from its name: "Kimutai Petroleum Ltd" -> "kimutai-petroleum"."""
    words = re.sub(r"[^a-z0-9]+", " ", (name or "").lower()).split()
    words = [w for w in words if w not in ("ltd", "limited", "co", "company", "the", "and", "enterprises")] or words
    code = ""
    for w in words:
        nxt = (code + "-" + w) if code else w
        if len(nxt) > 20:
            break
        code = nxt
    code = (code or "".join(words))[:20].strip("-")
    return code if CODE_RE.match(code) else ""


def clean_code(value):
    code = str(value or "").strip().lower()
    if not CODE_RE.match(code):
        raise Error(HTTPStatus.BAD_REQUEST,
                    "A company code is 3 to 20 letters, numbers or dashes, e.g. kimutai-petroleum")
    if code in RESERVED_CODES:
        raise Error(HTTPStatus.BAD_REQUEST, "That company code is reserved — choose another")
    return code


class Companies:
    """The list of companies, kept in its own database."""

    def __init__(self, path, data_root):
        self.path = path
        self.data_root = data_root        # other companies' folders live under here
        self.lock = threading.Lock()
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.executescript("""
            CREATE TABLE IF NOT EXISTS companies (
                id               INTEGER PRIMARY KEY AUTOINCREMENT,
                code             TEXT NOT NULL UNIQUE COLLATE NOCASE,
                name             TEXT NOT NULL,
                folder           TEXT,              -- under data_root; NULL for the home company
                home             INTEGER NOT NULL DEFAULT 0,
                created_at       TEXT NOT NULL,
                created_by       TEXT,
                contact_name     TEXT,
                phone            TEXT,
                email            TEXT,
                trial_ends       TEXT,              -- YYYY-MM-DD, last day of the free trial
                paid_until       TEXT,              -- YYYY-MM-DD, last day paid for
                price_per_branch REAL,              -- NULL = the standard price
                free             INTEGER NOT NULL DEFAULT 0,
                suspended_at     TEXT,
                suspended_reason TEXT,
                notes            TEXT,
                signup_ip        TEXT,
                last_active_at   TEXT
            );
            CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        """)
        self.conn.commit()
        os.makedirs(data_root, exist_ok=True)

    # ── Reading ──
    def _one(self, sql, args=()):
        with self.lock:
            row = self.conn.execute(sql, args).fetchone()
        return dict(row) if row else None

    def home(self):
        return self._one("SELECT * FROM companies WHERE home = 1")

    def get(self, cid):
        return self._one("SELECT * FROM companies WHERE id = ?", (cid,))

    def by_code(self, code):
        code = str(code or "").strip().lower()
        if not CODE_RE.match(code):
            return None
        return self._one("SELECT * FROM companies WHERE code = ?", (code,))

    def all(self):
        with self.lock:
            return [dict(r) for r in self.conn.execute("SELECT * FROM companies ORDER BY home DESC, id")]

    def folder(self, company):
        return os.path.join(self.data_root, company["folder"])

    # ── Changing ──
    def add_home(self, code, name):
        """The company this server was first set up for, keeping its original database."""
        code = code if CODE_RE.match(code or "") and code not in RESERVED_CODES else "main"
        with self.lock:
            self.conn.execute(
                "INSERT INTO companies (code, name, home, created_at, created_by, free) VALUES (?, ?, 1, ?, 'system', 1)",
                (code, name or "", now_iso()))
            self.conn.commit()
        return self.home()

    def create(self, code, name, by, trial_ends=None, contact_name=None, phone=None, email=None, ip=None):
        code = clean_code(code)
        name = " ".join(str(name or "").split())
        if not 2 <= len(name) <= 80 or any(ch in name for ch in "<>{}"):
            raise Error(HTTPStatus.BAD_REQUEST, "The company name must be 2 to 80 characters, without < > { }")
        with self.lock:
            if self.conn.execute("SELECT 1 FROM companies WHERE code = ?", (code,)).fetchone():
                raise Error(HTTPStatus.CONFLICT, "The company code %s is taken — choose another" % code)
            cur = self.conn.execute(
                "INSERT INTO companies (code, name, created_at, created_by, contact_name, phone, email, trial_ends,"
                " signup_ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (code, name, now_iso(), by, contact_name, phone, email, trial_ends, ip))
            cid = cur.lastrowid
            folder = "c%d-%s" % (cid, code)
            self.conn.execute("UPDATE companies SET folder = ? WHERE id = ?", (folder, cid))
            self.conn.commit()
        os.makedirs(os.path.join(self.data_root, folder), exist_ok=True)
        return self.get(cid)

    def update(self, cid, **fields):
        allowed = {"name", "contact_name", "phone", "email", "trial_ends", "paid_until", "price_per_branch",
                   "free", "suspended_at", "suspended_reason", "notes", "last_active_at"}
        fields = {k: v for k, v in fields.items() if k in allowed}
        if fields:
            with self.lock:
                self.conn.execute("UPDATE companies SET %s WHERE id = ?" % ", ".join("%s = ?" % k for k in fields),
                                  list(fields.values()) + [cid])
                self.conn.commit()
        return self.get(cid)

    def remove(self, cid):
        """Forget a company that never got going (used when a sign-up fails half way)."""
        with self.lock:
            self.conn.execute("DELETE FROM companies WHERE id = ? AND home = 0", (cid,))
            self.conn.commit()

    # ── Small stored values ──
    def kv_get(self, key, default=None):
        row = self._one("SELECT value FROM kv WHERE key = ?", (key,))
        return json.loads(row["value"]) if row else default

    def kv_set(self, key, value):
        with self.lock:
            self.conn.execute("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)", (key, json.dumps(value)))
            self.conn.commit()
