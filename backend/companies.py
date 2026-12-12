"""Many companies on one Dashaj Kenya server.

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
from datetime import datetime, timedelta, timezone
from http import HTTPStatus

from business import Error

# A company code is what people type when signing in: 3–20 lower-case letters, digits or dashes
CODE_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,18}[a-z0-9]$")
RESERVED_CODES = frozenset({
    "api", "www", "admin", "owner", "owners", "app", "help", "support", "demo", "test", "petrokenya",
    "dashaj", "dashaj-kenya", "dashajkenya",
    "billing", "signup", "login", "static", "mail", "root", "system", "home", "welcome"})


# What the service costs and how billing works; the owner changes these on the owner dashboard
PLAN_DEFAULTS = {
    "price_per_branch": 3000,   # KES per branch per month
    "trial_days": 30,           # free trial for a new company
    "grace_days": 7,            # after the paid time ends, it keeps working this many days
    "annual_months": 10,        # paying for a year costs this many months (12 for the price of 10)
    "billing_shortcode": "",    # the paybill (or till) customers pay their subscription to
    "billing_type": "paybill",  # "paybill": account number = company code; "till": matched by phone
    "signups_open": True,       # anyone can sign up on the website
    "owner_emails": "",         # told about new sign-ups and payments
    "sales_phone": "",          # shown on the website and to companies that are paused
}
MONTH_DAYS = 30


def add_days(date_str, days):
    return (datetime.strptime(date_str, "%Y-%m-%d") + timedelta(days=days)).strftime("%Y-%m-%d")


def days_between(a, b):
    """Days from date a to date b (positive when b is later)."""
    return (datetime.strptime(b, "%Y-%m-%d") - datetime.strptime(a, "%Y-%m-%d")).days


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
            -- Subscription payments: M-Pesa (reported by Safaricom) or recorded by the owner.
            -- company_id is NULL for an M-Pesa payment that couldn't be matched to a company yet.
            CREATE TABLE IF NOT EXISTS billing_payments (
                id               INTEGER PRIMARY KEY AUTOINCREMENT,
                company_id       INTEGER REFERENCES companies(id),
                trans_id         TEXT UNIQUE,       -- M-Pesa code
                amount           REAL NOT NULL,
                method           TEXT NOT NULL,     -- mpesa, cash, bank, other
                reference        TEXT,
                phone            TEXT,
                payer_name       TEXT,
                bill_ref         TEXT,              -- the account number typed on M-Pesa
                paid_at          TEXT NOT NULL,
                recorded_at      TEXT NOT NULL,
                recorded_by      TEXT NOT NULL,
                branches         INTEGER,
                days_added       INTEGER,
                paid_until_after TEXT,
                raw              TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_billing_company ON billing_payments (company_id);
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

    def signups_from(self, ip, since):
        with self.lock:
            return self.conn.execute("SELECT COUNT(*) FROM companies WHERE signup_ip = ? AND created_at > ?",
                                     (ip, since)).fetchone()[0]

    # ── The plan: price, trial and billing details ──
    def plan(self):
        out = dict(PLAN_DEFAULTS)
        out.update({k: v for k, v in (self.kv_get("plan") or {}).items() if k in PLAN_DEFAULTS})
        return out

    def set_plan(self, changes):
        plan = self.plan()
        for key, val in (changes or {}).items():
            if key not in PLAN_DEFAULTS:
                continue
            if key == "signups_open":
                plan[key] = bool(val)
            elif key == "billing_type":
                plan[key] = "till" if val == "till" else "paybill"
            elif key == "billing_shortcode":
                code = re.sub(r"\s", "", str(val or ""))
                if code and not re.fullmatch(r"\d{5,7}", code):
                    raise Error(HTTPStatus.BAD_REQUEST, "A paybill or till number is 5 to 7 digits")
                plan[key] = code
            elif key in ("owner_emails", "sales_phone"):
                text = " ".join(str(val or "").split())[:200]
                if any(ch in text for ch in "<>{}"):
                    raise Error(HTTPStatus.BAD_REQUEST, "Check the %s" % key.replace("_", " "))
                plan[key] = text
            else:
                try:
                    v = float(val)
                except (TypeError, ValueError):
                    v = -1
                limits = {"price_per_branch": (0, 1_000_000), "trial_days": (0, 365), "grace_days": (0, 90),
                          "annual_months": (1, 12)}[key]
                if not limits[0] <= v <= limits[1] or v != v:
                    raise Error(HTTPStatus.BAD_REQUEST, "Check the value for %s" % key.replace("_", " "))
                plan[key] = int(v) if key != "price_per_branch" else round(v, 2)
        self.kv_set("plan", plan)
        return plan

    def price(self, company, plan=None):
        plan = plan or self.plan()
        return company["price_per_branch"] if company["price_per_branch"] is not None else plan["price_per_branch"]

    def subscription(self, company, branches, today, plan=None):
        """Where a company stands: free, trial, active, overdue (still working, in the grace days),
        locked (read-only until it pays) or suspended (paused by the owner)."""
        plan = plan or self.plan()
        price = self.price(company, plan)
        billed = max(1, int(branches or 0))
        monthly = round(price * billed)
        out = {"code": company["code"], "branches": billed, "price_per_branch": price, "monthly": monthly,
               "annual": monthly * plan["annual_months"], "annual_months": plan["annual_months"],
               "trial_ends": company["trial_ends"], "paid_until": company["paid_until"],
               "pay_to": {"shortcode": plan["billing_shortcode"], "type": plan["billing_type"],
                          "account": company["code"]},
               "sales_phone": plan["sales_phone"], "ends": None, "days_left": None, "grace_until": None,
               "read_only": False}
        if company["free"]:
            out["status"] = "free"
            return out
        ends = max(company["trial_ends"] or "", company["paid_until"] or "") or today
        out["ends"] = ends
        if company["suspended_at"]:
            out.update(status="suspended", read_only=True)
        elif today <= ends:
            in_trial = (company["trial_ends"] or "") >= today and (company["paid_until"] or "") < today
            out.update(status="trial" if in_trial else "active", days_left=days_between(today, ends))
        else:
            grace_until = add_days(ends, plan["grace_days"])
            out.update(grace_until=grace_until, days_left=-days_between(ends, today),
                       status="overdue" if today <= grace_until else "locked", read_only=today > grace_until)
        return out

    # ── Payments ──
    def days_for(self, company, amount, branches, plan=None):
        """How many days a payment buys: a month's price buys 30 days; a year's price (10 months by
        default) or more buys 365 days per year's price."""
        plan = plan or self.plan()
        monthly = self.price(company, plan) * max(1, int(branches or 0))
        if monthly <= 0 or amount <= 0:
            return 0
        annual = monthly * plan["annual_months"]
        if amount >= annual:
            return int(round(amount / annual * 365))
        return int(round(amount / monthly * MONTH_DAYS))

    def apply_payment(self, company, amount, branches, today, method, by, trans_id=None, reference=None,
                      phone=None, payer_name=None, bill_ref=None, paid_at=None, raw=None, payment_id=None):
        """Add a payment's days to a company: from the end of its trial or paid time when that hasn't
        lapsed (or is still in its grace days), otherwise from today. Returns the payment, or None
        for an M-Pesa code already counted. payment_id assigns an unmatched M-Pesa payment."""
        plan = self.plan()
        amount = round(float(amount), 2)
        days = self.days_for(company, amount, branches, plan)
        ends = max(company["trial_ends"] or "", company["paid_until"] or "")
        if ends and add_days(ends, plan["grace_days"]) >= today:
            base = ends
        else:
            base = add_days(today, -1)
        new_until = add_days(base, days) if days else company["paid_until"]
        with self.lock:
            if payment_id:
                cur = self.conn.execute(
                    "UPDATE billing_payments SET company_id = ?, branches = ?, days_added = ?, paid_until_after = ?,"
                    " recorded_by = ? WHERE id = ? AND company_id IS NULL",
                    (company["id"], branches, days, new_until, by, payment_id))
                if not cur.rowcount:
                    raise Error(HTTPStatus.CONFLICT, "That payment has already been given to a company")
                pid = payment_id
            else:
                try:
                    cur = self.conn.execute(
                        "INSERT INTO billing_payments (company_id, trans_id, amount, method, reference, phone, payer_name,"
                        " bill_ref, paid_at, recorded_at, recorded_by, branches, days_added, paid_until_after, raw)"
                        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (company["id"], trans_id, amount, method, reference, phone, payer_name, bill_ref,
                         paid_at or now_iso(), now_iso(), by, branches, days, new_until, raw))
                except sqlite3.IntegrityError:
                    return None
                pid = cur.lastrowid
            if days:
                self.conn.execute("UPDATE companies SET paid_until = ? WHERE id = ?", (new_until, company["id"]))
            self.conn.commit()
        return self.payment(pid)

    def record_unmatched(self, amount, trans_id, phone, payer_name, bill_ref, paid_at, raw):
        """An M-Pesa payment whose account number isn't a company code: kept for the owner to assign."""
        try:
            with self.lock:
                cur = self.conn.execute(
                    "INSERT INTO billing_payments (trans_id, amount, method, phone, payer_name, bill_ref, paid_at,"
                    " recorded_at, recorded_by, raw) VALUES (?, ?, 'mpesa', ?, ?, ?, ?, ?, 'safaricom', ?)",
                    (trans_id, round(float(amount), 2), phone, payer_name, bill_ref, paid_at, now_iso(), raw))
                self.conn.commit()
        except sqlite3.IntegrityError:
            return None
        return self.payment(cur.lastrowid)

    def payment(self, pid):
        row = self._one("SELECT * FROM billing_payments WHERE id = ?", (pid,))
        if row:
            row.pop("raw", None)
        return row

    def payments(self, company_id=None, unmatched=False, limit=500):
        with self.lock:
            if unmatched:
                rows = self.conn.execute("SELECT * FROM billing_payments WHERE company_id IS NULL ORDER BY paid_at DESC"
                                         " LIMIT ?", (limit,)).fetchall()
            elif company_id:
                rows = self.conn.execute("SELECT * FROM billing_payments WHERE company_id = ? ORDER BY paid_at DESC"
                                         " LIMIT ?", (company_id, limit)).fetchall()
            else:
                rows = self.conn.execute("SELECT * FROM billing_payments WHERE company_id IS NOT NULL"
                                         " ORDER BY paid_at DESC LIMIT ?", (limit,)).fetchall()
        out = [dict(r) for r in rows]
        for r in out:
            r.pop("raw", None)
        return out

    def match(self, bill_ref, phone):
        """The company an M-Pesa payment is for: its account number is the company code; failing that,
        a full phone number that is a company's contact number."""
        ref = re.sub(r"\s", "", str(bill_ref or "")).lower()
        found = self.by_code(ref) if ref else None
        if found and not found["home"]:
            return found
        digits = re.sub(r"\D", "", str(phone or ""))
        if len(digits) >= 9 and "*" not in str(phone):
            tail = digits[-9:]
            for c in self.all():
                if not c["home"] and re.sub(r"\D", "", c["phone"] or "")[-9:] == tail:
                    return c
        return None

    # ── Small stored values ──
    def kv_get(self, key, default=None):
        row = self._one("SELECT value FROM kv WHERE key = ?", (key,))
        return json.loads(row["value"]) if row else default

    def kv_set(self, key, value):
        with self.lock:
            self.conn.execute("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)", (key, json.dumps(value)))
            self.conn.commit()
