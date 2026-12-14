"""Tests for backend/server.py — run from the repo root with:

    python3 -m unittest discover -s backend/tests
"""

import http.client
import json
import os
import re
import shutil
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timedelta
from http.cookiejar import CookieJar
from urllib.error import HTTPError
from urllib.request import HTTPCookieProcessor, Request, build_opener

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import server  # noqa: E402

# Freeze "today" so the fixed dates below stay inside the staff edit window
TODAY = "2026-10-15"
server.today = lambda: TODAY

SAMPLE = {
    "report_date": "2026-10-14",
    "station": "Ngeria Branch",
    "petrol_open": 1000, "petrol_close": 1100, "petrol_price": 189.5, "petrol_cost": 174,
    "diesel_open": 500, "diesel_close": 550, "diesel_price": 172, "diesel_cost": 157,
    "mpesa_amount": 20000, "cash_amount": 7550,
    "exp_wages": 1000,
    "misc_items": [{"name": "Tip", "amount": 200}],
    "gas_items": [{"name": "6kg LPG", "category": "Gas", "qty": 2, "price": 1000}],
}
PASSWORD = "correct-horse"


class Client:
    """Tiny HTTP client that keeps its own session cookie."""

    def __init__(self, base):
        self.base = base
        self.opener = build_opener(HTTPCookieProcessor(CookieJar()))

    def req(self, method, path, body=None, ctype="application/json"):
        data = json.dumps(body).encode() if body is not None else None
        headers = {"Content-Type": ctype} if data is not None else {}
        r = Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with self.opener.open(r) as resp:
                raw = resp.read()
                is_json = "json" in resp.headers.get("Content-Type", "")
                return resp.status, (json.loads(raw) if is_json else raw.decode(errors="replace")), resp.headers
        except HTTPError as e:
            return e.code, json.loads(e.read()), e.headers

    def login(self, username, password=PASSWORD):
        status, body, _ = self.req("POST", "/api/login", {"username": username, "password": password})
        assert status == 200, body
        return self


class ServerCase(unittest.TestCase):
    """Starts one test server per test class; each test begins with an empty database."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.httpd = server.make_server("127.0.0.1", 0, os.path.join(cls.tmp.name, "t.sqlite3"),
                                       bootstrap=False)
        cls.httpd.RequestHandlerClass.log_message = lambda *args: None
        cls.port = cls.httpd.server_address[1]
        cls.base = "http://127.0.0.1:%d" % cls.port
        auth = cls.httpd.RequestHandlerClass.auth
        for name in ("Ngeria Branch", "Himaki Branch", "Moiben Branch"):
            cls.httpd.RequestHandlerClass.store.add_station(name, "test")
        auth.create("boss", PASSWORD, "admin")
        auth.create("kisumu", PASSWORD, "staff", "Moiben Branch")
        auth.create("roamer", PASSWORD, "staff")
        auth.create("kmanager", PASSWORD, "manager", "Moiben Branch")
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.httpd.RequestHandlerClass.store.conn.close()
        cls.tmp.cleanup()

    def setUp(self):
        self.httpd.RequestHandlerClass.auth.fails.clear()
        self.httpd.RequestHandlerClass.auth.account_fails.clear()
        conn = self.httpd.RequestHandlerClass.store.conn
        for table in ("records", "record_versions", "prices", "alerts", "alert_reads", "customers",
                      "credit_payments", "settings"):
            conn.execute("DELETE FROM %s" % table)
        conn.commit()
        self.admin = Client(self.base).login("boss")

    def raw_get(self, path):
        conn = http.client.HTTPConnection("127.0.0.1", self.port)
        conn.request("GET", path)
        resp = conn.getresponse()
        resp.read()
        conn.close()
        return resp.status


class ServerTest(ServerCase):
    # ── App files ──
    def test_serves_frontend_files(self):
        anon = Client(self.base)
        status, html, _ = anon.req("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn('href="manifest.webmanifest"', html)
        self.assertIn('src="js/app.js?v=', html)
        for path, ctype in [("/css/styles.css", "text/css"), ("/js/app.js", "javascript"),
                            ("/sw.js", "javascript"), ("/manifest.webmanifest", "manifest+json"),
                            ("/icons/icon-192.png", "image/png")]:
            r = anon.opener.open(self.base + path)
            self.assertEqual(r.status, 200, path)
            self.assertIn(ctype, r.headers["Content-Type"], path)
        js = anon.opener.open(self.base + "/js/app.js?v=2")
        self.assertEqual(js.headers["Cache-Control"], "no-cache")   # updates must reach browsers
        self.assertEqual(self.raw_get("/nope.html"), 404)
        self.assertEqual(self.raw_get("/../backend/server.py"), 404)
        self.assertEqual(self.raw_get("/%2e%2e/backend/server.py"), 404)

    # ── Sign-in ──
    def test_api_requires_login(self):
        anon = Client(self.base)
        self.assertEqual(anon.req("GET", "/api/health")[0], 200)
        self.assertEqual(anon.req("GET", "/api/records")[0], 401)
        self.assertEqual(anon.req("POST", "/api/compute", SAMPLE)[0], 401)

    def test_login_logout_and_cookie_flags(self):
        c = Client(self.base)
        status, body, headers = c.req("POST", "/api/login", {"username": "BOSS", "password": PASSWORD})
        self.assertEqual(status, 200)
        self.assertEqual(body["user"]["role"], "admin")
        cookie = headers["Set-Cookie"]
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=Lax", cookie)
        self.assertNotIn("pw_hash", json.dumps(body))
        self.assertEqual(c.req("GET", "/api/me")[1]["user"]["username"], "boss")
        c.req("POST", "/api/logout", {})
        self.assertEqual(c.req("GET", "/api/me")[0], 401)

    def test_wrong_password_and_throttle(self):
        c = Client(self.base)
        for _ in range(server.LOGIN_MAX_FAILS):
            self.assertEqual(c.req("POST", "/api/login", {"username": "boss", "password": "nope"})[0], 401)
        self.assertEqual(c.req("POST", "/api/login", {"username": "boss", "password": PASSWORD})[0], 429)

    def test_change_own_password(self):
        auth = self.httpd.RequestHandlerClass.auth
        auth.create("temp", PASSWORD, "staff")
        c = Client(self.base).login("temp")
        status, body, _ = c.req("POST", "/api/me/password",
                                {"current_password": "wrong", "new_password": "new-password-1"})
        self.assertEqual(status, 400)
        status, _, _ = c.req("POST", "/api/me/password",
                             {"current_password": PASSWORD, "new_password": "new-password-1"})
        self.assertEqual(status, 200)
        self.assertEqual(c.req("GET", "/api/me")[0], 200)  # re-issued session still works
        Client(self.base).login("temp", "new-password-1")
        auth.delete(auth.find("temp")["id"])

    def test_requires_json_content_type(self):
        status, _, _ = self.admin.req("POST", "/api/records", SAMPLE, ctype="text/plain")
        self.assertEqual(status, 415)

    # ── Records ──
    def test_compute_matches_dashboard_formulas(self):
        status, c, _ = self.admin.req("POST", "/api/compute", SAMPLE)
        self.assertEqual(status, 200)
        self.assertEqual(c["petrol_litres"], 100)
        self.assertEqual(c["diesel_litres"], 50)
        self.assertEqual(c["gas_lube_revenue"], 2000)
        self.assertEqual(c["gross_revenue"], 18950 + 8600 + 2000)
        self.assertEqual(c["total_expenses"], 1200)            # wages + misc items
        self.assertEqual(c["net_profit"], 29550 - (17400 + 7850) - 1200)
        self.assertEqual(c["output_vat"], round(29550 - round(29550 / 1.16, 2), 2))
        self.assertEqual(c["collection_variance"], 29550 - 27550)

    def test_create_upsert_get_delete(self):
        status, res, _ = self.admin.req("POST", "/api/records", SAMPLE)
        self.assertEqual(status, 201)
        rid = res["record"]["id"]
        self.assertEqual(res["record"]["net_profit"], 3100)
        self.assertEqual(res["record"]["saved_by"], "boss")

        status, res, _ = self.admin.req("POST", "/api/records", {**SAMPLE, "exp_wages": 2000})
        self.assertEqual(status, 200)
        self.assertFalse(res["created"])
        self.assertEqual(res["record"]["id"], rid)
        self.assertEqual(res["record"]["net_profit"], 2100)

        self.assertEqual(self.admin.req("GET", "/api/records")[1]["count"], 1)
        self.assertEqual(self.admin.req("GET", "/api/records/%d" % rid)[0], 200)
        self.assertEqual(self.admin.req("DELETE", "/api/records/%d" % rid)[0], 200)
        self.assertEqual(self.admin.req("GET", "/api/records/%d" % rid)[0], 404)

    def test_filters_analytics_and_export(self):
        self.admin.req("POST", "/api/records", SAMPLE)
        self.admin.req("POST", "/api/records", {**SAMPLE, "report_date": "2026-10-13"})
        self.admin.req("POST", "/api/records", {**SAMPLE, "station": "Moiben Branch"})

        self.assertEqual(self.admin.req("GET", "/api/records?station=Moiben%20Branch")[1]["count"], 1)
        self.assertEqual(self.admin.req("GET", "/api/records?date=2026-10-14")[1]["count"], 2)
        a = self.admin.req("GET", "/api/analytics?station=Ngeria%20Branch")[1]
        self.assertEqual(a["totals"]["days"], 2)
        self.assertEqual([d["report_date"] for d in a["last_7"]], ["2026-10-13", "2026-10-14"])
        status, csv_text, _ = self.admin.req("GET", "/api/export.csv")
        self.assertEqual(status, 200)
        self.assertEqual(len(csv_text.strip().splitlines()), 4)
        self.assertEqual(self.admin.req("DELETE", "/api/records?station=Moiben%20Branch")[1]["deleted"], 1)

    def test_csv_export_neutralises_formulas(self):
        self.admin.req("POST", "/api/records", {**SAMPLE, "kra_business": "=HYPERLINK(\"http://x\")"})
        csv_text = self.admin.req("GET", "/api/export.csv")[1]
        self.assertIn("'=HYPERLINK", csv_text)
        self.assertNotIn(",=HYPERLINK", csv_text)

    def test_operator_is_the_signed_in_users_name(self):
        auth = self.httpd.RequestHandlerClass.auth
        auth.create("mary", PASSWORD, "staff", full_name="  Mary   Wanjiku ")
        mary = Client(self.base).login("mary")
        me = mary.req("GET", "/api/me")[1]["user"]
        self.assertEqual((me["full_name"], me["display_name"]), ("Mary Wanjiku", "Mary Wanjiku"))

        rec = mary.req("POST", "/api/records", {**SAMPLE, "operator": "Someone Else"})[1]["record"]
        self.assertEqual(rec["operator"], "Mary Wanjiku")   # typed value is ignored

        # Someone else correcting the day keeps Mary as that day's operator
        fixed = self.admin.req("POST", "/api/records", {**SAMPLE, "exp_wages": 1500})[1]["record"]
        self.assertEqual((fixed["operator"], fixed["last_edited_by"]), ("Mary Wanjiku", "boss"))
        put = self.admin.req("PUT", "/api/records/%d" % rec["id"], SAMPLE)[1]["record"]
        self.assertEqual(put["operator"], "Mary Wanjiku")
        # A new day is recorded under whoever saves it first
        other = self.admin.req("POST", "/api/records", {**SAMPLE, "report_date": "2026-10-15"})[1]["record"]
        self.assertEqual(other["operator"], "boss")
        self.assertIn(",Mary Wanjiku,", self.admin.req("GET", "/api/export.csv")[1])

        updated = mary.req("POST", "/api/me/name", {"full_name": "Mary W. Kamau"})[1]["user"]
        self.assertEqual(updated["display_name"], "Mary W. Kamau")
        self.assertEqual(mary.req("POST", "/api/me/name", {"full_name": "x" * 61})[0], 400)
        cleared = mary.req("POST", "/api/me/name", {"full_name": ""})[1]["user"]
        self.assertEqual(cleared["display_name"], "mary")   # falls back to the username
        auth.delete(auth.find("mary")["id"])

    def test_put_conflict(self):
        a = self.admin.req("POST", "/api/records", SAMPLE)[1]
        self.admin.req("POST", "/api/records", {**SAMPLE, "report_date": "2026-10-13"})
        status, err, _ = self.admin.req("PUT", "/api/records/%d" % a["record"]["id"],
                                        {**SAMPLE, "report_date": "2026-10-13"})
        self.assertEqual(status, 409)

    def test_validation_and_item_cleaning(self):
        self.assertEqual(self.admin.req("POST", "/api/records", {"station": "X"})[0], 400)
        self.assertEqual(self.admin.req("POST", "/api/records", {**SAMPLE, "report_date": "2026-13-40"})[0], 400)
        self.assertEqual(self.admin.req("POST", "/api/records", {**SAMPLE, "gas_items": "nope"})[0], 400)
        body = {**SAMPLE, "invoices": [{"id": "1); alert(1", "customer": "<b>x</b>", "amount": "50"}]}
        inv = self.admin.req("POST", "/api/records", body)[1]["record"]["invoices"][0]
        self.assertEqual(inv["id"], 0)          # non-numeric id cannot reach an onclick handler
        self.assertEqual(inv["amount"], 50)
        self.assertEqual(inv["customer"], "<b>x</b>")  # stored as text; the page escapes it

    # ── Permissions ──
    def test_branch_staff_are_limited_to_their_branch(self):
        self.admin.req("POST", "/api/records", SAMPLE)
        other_id = self.admin.req("GET", "/api/records")[1]["records"][0]["id"]
        staff = Client(self.base).login("kisumu")

        self.assertEqual(staff.req("GET", "/api/records")[1]["count"], 0)
        self.assertEqual(staff.req("GET", "/api/records?station=Ngeria%20Branch")[0], 403)
        self.assertEqual(staff.req("POST", "/api/records", SAMPLE)[0], 403)
        self.assertEqual(staff.req("GET", "/api/records/%d" % other_id)[0], 404)
        self.assertEqual(staff.req("DELETE", "/api/records/%d" % other_id)[0], 404)
        self.assertEqual(staff.req("PUT", "/api/records/%d" % other_id,
                                   {**SAMPLE, "station": "Moiben Branch"})[0], 404)

        status, res, _ = staff.req("POST", "/api/records", {**SAMPLE, "station": "Moiben Branch"})
        self.assertEqual(status, 201)
        self.assertEqual(staff.req("GET", "/api/records")[1]["count"], 1)
        self.assertEqual(staff.req("GET", "/api/stations")[1]["stations"], ["Moiben Branch"])
        self.assertEqual(staff.req("DELETE", "/api/records/%d" % res["record"]["id"])[0], 403)   # staff never delete
        self.assertEqual(staff.req("GET", "/api/records")[1]["count"], 1)
        self.assertEqual(staff.req("DELETE", "/api/records")[0], 403)
        self.assertEqual(staff.req("GET", "/api/users")[0], 403)

    def test_unassigned_staff_see_all_branches_but_cannot_bulk_delete(self):
        self.admin.req("POST", "/api/records", SAMPLE)
        roamer = Client(self.base).login("roamer")
        self.assertEqual(roamer.req("GET", "/api/records")[1]["count"], 1)
        self.assertEqual(roamer.req("POST", "/api/records", {**SAMPLE, "station": "Himaki Branch"})[0], 201)
        self.assertEqual(roamer.req("DELETE", "/api/records")[0], 403)

    def test_admin_user_management(self):
        status, res, _ = self.admin.req("POST", "/api/users", {
            "username": "nakuru", "password": PASSWORD, "role": "staff", "station": "Himaki Branch"})
        self.assertEqual(status, 201)
        uid = res["user"]["id"]
        self.assertEqual(self.admin.req("POST", "/api/users", {"username": "nakuru", "password": PASSWORD})[0], 409)
        self.assertEqual(self.admin.req("POST", "/api/users", {"username": "x", "password": PASSWORD})[0], 400)
        self.assertEqual(self.admin.req("POST", "/api/users", {"username": "shorty", "password": "short"})[0], 400)
        self.assertEqual(self.admin.req("POST", "/api/users",
                                        {"username": "badbranch", "password": PASSWORD, "station": "Moon"})[0], 400)
        names = [u["username"] for u in self.admin.req("GET", "/api/users")[1]["users"]]
        self.assertIn("nakuru", names)

        self.assertEqual(self.admin.req("POST", "/api/users/%d/password" % uid, {"password": "brand-new-pw"})[0], 200)
        Client(self.base).login("nakuru", "brand-new-pw")
        self.assertEqual(self.admin.req("DELETE", "/api/users/%d" % uid)[0], 200)
        me = self.admin.req("GET", "/api/me")[1]["user"]["id"]
        self.assertEqual(self.admin.req("DELETE", "/api/users/%d" % me)[0], 400)


class SecurityTest(ServerCase):
    """Login limits, sessions, passwords, change history, the bin and edit locks."""

    def test_faked_forwarded_address_does_not_dodge_the_login_limit(self):
        def attempt(fake_ip):
            conn = http.client.HTTPConnection("127.0.0.1", self.port)
            conn.request("POST", "/api/login", json.dumps({"username": "boss", "password": "nope"}),
                         {"Content-Type": "application/json", "X-Forwarded-For": fake_ip})
            return conn.getresponse().status
        codes = [attempt("10.0.0.%d" % i) for i in range(server.LOGIN_MAX_FAILS + 2)]
        self.assertEqual(codes[-1], 429)

    def test_account_pauses_after_wrong_passwords_from_many_devices(self):
        auth = self.httpd.RequestHandlerClass.auth
        for i in range(server.ACCOUNT_MAX_FAILS):
            with self.assertRaises(server.ApiError):
                auth.login("roamer", "wrong-guess", "10.1.0.%d" % i)
        with self.assertRaises(server.ApiError) as err:
            auth.login("roamer", PASSWORD, "10.2.0.1")       # right password, new device
        self.assertEqual(err.exception.status, 429)

    def test_idle_and_expired_sessions_end(self):
        c = Client(self.base).login("roamer")
        conn = self.httpd.RequestHandlerClass.store.conn
        conn.execute("UPDATE sessions SET last_seen = ?", (server.time.time() - server.IDLE_HOURS * 3600 - 5,))
        conn.commit()
        self.assertEqual(c.req("GET", "/api/me")[0], 401)
        c = Client(self.base).login("roamer")
        conn.execute("UPDATE sessions SET expires_at = ?", (server.time.time() - 1,))
        conn.commit()
        self.assertEqual(c.req("GET", "/api/me")[0], 401)

    def test_sign_out_everywhere(self):
        phone, laptop = Client(self.base).login("roamer"), Client(self.base).login("roamer")
        self.assertEqual(phone.req("POST", "/api/me/logout-all", {})[1]["signed_out"], 1)
        self.assertEqual(phone.req("GET", "/api/me")[0], 200)     # this device stays signed in
        self.assertEqual(laptop.req("GET", "/api/me")[0], 401)
        uid = phone.req("GET", "/api/me")[1]["user"]["id"]
        self.assertEqual(self.admin.req("POST", "/api/users/%d/logout" % uid, {})[0], 200)
        self.assertEqual(phone.req("GET", "/api/me")[0], 401)
        self.assertEqual(self.admin.req("POST", "/api/users/99999/logout", {})[0], 404)

    def test_weak_passwords_are_refused(self):
        for pw in ("password123", "12345678", "aaaaaaaa", "Safaricom", "xx-weakuser-1"):
            status, body, _ = self.admin.req("POST", "/api/users",
                                             {"username": "weakuser", "password": pw})
            self.assertEqual(status, 400, pw)
        self.assertEqual(self.admin.req("POST", "/api/users",
                                        {"username": "stronguser", "password": "Mango-Tree-42"})[0], 201)

    def test_hsts_only_over_https(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port)
        conn.request("GET", "/api/health", headers={"X-Forwarded-Proto": "https"})
        self.assertIn("max-age", conn.getresponse().getheader("Strict-Transport-Security") or "")
        conn = http.client.HTTPConnection("127.0.0.1", self.port)
        conn.request("GET", "/api/health")
        self.assertIsNone(conn.getresponse().getheader("Strict-Transport-Security"))

    def test_every_change_is_kept_in_history(self):
        rid = self.admin.req("POST", "/api/records", SAMPLE)[1]["record"]["id"]
        self.admin.req("POST", "/api/records", {**SAMPLE, "cash_amount": 5000})
        hist = self.admin.req("GET", "/api/records/%d/history" % rid)[1]["history"]
        self.assertEqual([h["action"] for h in hist], ["create", "update"])
        self.assertEqual(hist[1]["by"], "boss")
        self.assertEqual(hist[1]["changes"], [{"field": "cash_amount", "before": 7550, "after": 5000}])

    def test_delete_moves_to_bin_and_admin_can_restore_or_purge(self):
        rid = self.admin.req("POST", "/api/records", SAMPLE)[1]["record"]["id"]
        roamer = Client(self.base).login("roamer")
        self.assertEqual(roamer.req("DELETE", "/api/records/%d" % rid)[0], 403)        # staff can't
        self.assertEqual(self.admin.req("DELETE", "/api/records/%d" % rid)[0], 200)
        self.assertEqual(self.admin.req("GET", "/api/records")[1]["count"], 0)
        self.assertEqual(roamer.req("GET", "/api/bin")[0], 403)
        binned = self.admin.req("GET", "/api/bin")[1]["records"]
        self.assertEqual([(r["id"], r["deleted_by"]) for r in binned], [(rid, "boss")])

        self.assertEqual(self.admin.req("POST", "/api/bin/%d/restore" % rid, {})[0], 200)
        self.assertEqual(self.admin.req("GET", "/api/records")[1]["count"], 1)

        self.admin.req("DELETE", "/api/records/%d" % rid)
        self.assertEqual(self.admin.req("DELETE", "/api/bin/%d" % rid)[0], 200)
        self.assertEqual(self.admin.req("GET", "/api/bin")[1]["count"], 0)
        hist = self.admin.req("GET", "/api/records/%d/history" % rid)
        self.assertEqual(hist[0], 404)          # record is gone, but the versions table keeps it
        actions = [r["action"] for r in self.httpd.RequestHandlerClass.store.conn.execute(
            "SELECT action FROM record_versions WHERE record_id = ? ORDER BY id", (rid,))]
        self.assertEqual(actions, ["create", "delete", "restore", "delete", "purge"])

    def test_saving_a_binned_day_brings_it_back(self):
        rid = self.admin.req("POST", "/api/records", SAMPLE)[1]["record"]["id"]
        self.admin.req("DELETE", "/api/records/%d" % rid)
        status, res, _ = self.admin.req("POST", "/api/records", SAMPLE)
        self.assertEqual((status, res["record"]["id"]), (201, rid))
        self.assertEqual(self.admin.req("GET", "/api/bin")[1]["count"], 0)

    def test_staff_can_only_change_today_and_yesterday(self):
        old = {**SAMPLE, "station": "Moiben Branch", "report_date": "2026-10-13"}
        staff = Client(self.base).login("kisumu")
        self.assertEqual(staff.req("POST", "/api/records", old)[0], 403)
        rid = self.admin.req("POST", "/api/records", old)[1]["record"]["id"]   # admins can
        self.assertEqual(staff.req("PUT", "/api/records/%d" % rid, {**old, "report_date": TODAY})[0], 403)
        self.assertEqual(staff.req("DELETE", "/api/records/%d" % rid)[0], 403)
        self.assertEqual(staff.req("POST", "/api/records", {**old, "report_date": "2026-10-14"})[0], 201)
        self.assertEqual(self.admin.req("POST", "/api/records", {**SAMPLE, "report_date": "2026-10-16"})[0], 400)


class WorkflowTest(ServerCase):
    """Branch managers, day approval, owner-set prices, opening checks and deliveries."""
    KISUMU = {**SAMPLE, "station": "Moiben Branch"}

    def test_manager_needs_a_branch_and_is_limited_to_it(self):
        self.assertEqual(self.admin.req("POST", "/api/users", {"username": "nobranch", "password": "Mango-Tree-42",
                                                               "role": "manager"})[0], 400)
        mgr = Client(self.base).login("kmanager")
        self.assertEqual(mgr.req("POST", "/api/records", SAMPLE)[0], 403)               # Ngeria
        old = {**self.KISUMU, "report_date": "2026-10-01"}
        self.assertEqual(mgr.req("POST", "/api/records", old)[0], 201)                  # older days OK
        self.assertEqual(mgr.req("GET", "/api/users")[0], 403)

    def test_pumps_add_up_and_their_openings_are_checked(self):
        mgr = Client(self.base).login("kmanager")
        day = {"report_date": "2026-10-13", "station": "Moiben Branch", "petrol_price": 200, "diesel_price": 170,
               "pump_p1_open": 1000, "pump_p1_close": 1100, "pump_p1_sales_open": 5000, "pump_p1_sales_close": 25000,
               "pump_p2_open": 2000, "pump_p2_close": 2050, "pump_p2_sales_open": 100, "pump_p2_sales_close": 10100,
               "pump_p3_open": 300,                            # closing not read yet: counts as nothing sold
               "pump_d1_open": 10, "pump_d1_close": 40}
        rec = mgr.req("POST", "/api/records", day)[1]["record"]
        self.assertEqual((rec["petrol_litres"], rec["diesel_litres"], rec["kero_litres"]), (150, 30, 0))
        self.assertEqual(rec["petrol_pump_sales"], 30000)
        self.assertEqual(rec["petrol_revenue"], 30000)
        self.assertEqual((rec["petrol_open"], rec["petrol_close"]), (3300, 3150))   # totals kept for reports
        nxt = {**day, "report_date": "2026-10-14", "pump_p1_open": 1100, "pump_p1_close": 1200,
               "pump_p1_sales_open": 25000, "pump_p1_sales_close": 45000,
               "pump_p2_open": 2049, "pump_p2_close": 2100, "pump_d1_open": 40, "pump_d1_close": 45}
        mism = mgr.req("POST", "/api/records", nxt)[1]["record"]["opening_mismatches"]
        self.assertEqual([(m["field"], m["expected"]) for m in mism],
                         [("pump_p2_open", 2050), ("pump_p2_sales_open", 10100)])

    def test_fuel_returned_to_tank_is_not_sold(self):
        mgr = Client(self.base).login("kmanager")
        day = {"report_date": "2026-10-13", "station": "Moiben Branch", "petrol_price": 200,
               "pump_p1_open": 1000, "pump_p1_close": 1120, "pump_p1_sales_open": 0, "pump_p1_sales_close": 24000,
               "pump_p1_rtt": 20, "pump_p2_open": 500, "pump_p2_close": 510, "pump_p2_rtt": 30,
               "petrol_dip_open": 5000, "petrol_dip_close": 4900, "rtt_note": "W&M calibration"}
        rec = mgr.req("POST", "/api/records", day)[1]["record"]
        self.assertEqual(rec["petrol_litres"], 100)                  # (120 − 20) + nothing from P2 (10 − 30)
        self.assertEqual((rec["petrol_rtt"], rec["total_rtt"]), (50, 50))
        self.assertEqual(rec["petrol_revenue"], 20000)
        self.assertEqual(rec["petrol_pump_sales"], 20000)            # 24,000 on the meter − 20 L × 200
        self.assertEqual(rec["petrol_pump_variance"], 0)
        self.assertEqual(rec["petrol_expected_stock"], 4900)         # the returned litres are back in the tank
        self.assertEqual(rec["rtt_note"], "W&M calibration")
        alerts = [a for a in self.admin.req("GET", "/api/alerts")[1]["alerts"] if a["kind"] == "rtt"]
        self.assertEqual([a["message"].split(":")[0] for a in alerts], ["Pump P2"])   # 30 L > 20 L; 20 L isn't
        self.assertIn("W&M calibration", alerts[0]["message"])
        mgr.req("POST", "/api/records", {**day, "pump_p2_rtt": 0})
        self.assertFalse([a for a in self.admin.req("GET", "/api/alerts")[1]["alerts"] if a["kind"] == "rtt"])

    def test_staff_never_see_the_till_number(self):
        h = self.httpd.RequestHandlerClass
        h.store.conn.execute("DELETE FROM mpesa_payments")
        h.store.conn.commit()
        self.admin.req("PUT", "/api/stations/Moiben%20Branch/mpesa", {"shortcode": "5123456"})
        Client(self.base).req("POST", "/api/c2b/%s/confirm" % h.mpesa.callback_secret(), {
            "TransID": "RZ1", "TransTime": "20261015081500", "TransAmount": "100", "BusinessShortCode": "5123456"})
        staff, mgr = Client(self.base).login("kisumu"), Client(self.base).login("kmanager")
        day = {**self.KISUMU, "report_date": "2026-10-15"}
        rec = staff.req("POST", "/api/records", {**day, "mpesa_till": "9999999"})[1]["record"]
        self.assertNotIn("mpesa_till", rec)
        self.assertEqual(mgr.req("GET", "/api/records/%d" % rec["id"])[1]["mpesa_till"], "5123456")  # the branch's own
        pays = staff.req("GET", "/api/mpesa/payments?date=2026-10-15")[1]
        self.assertEqual(pays["count"], 1)
        self.assertNotIn("shortcode", pays["payments"][0])
        self.assertEqual(mgr.req("GET", "/api/mpesa/payments?date=2026-10-15")[1]["payments"][0]["shortcode"], "5123456")
        mgr.req("POST", "/api/records", {**day, "mpesa_till": "5123456", "cash_amount": 1})
        staff.req("POST", "/api/records", {**day, "cash_amount": 2})            # staff save keeps it
        self.assertEqual(mgr.req("GET", "/api/records/%d" % rec["id"])[1]["mpesa_till"], "5123456")
        h.store.conn.execute("UPDATE stations SET mpesa_shortcode = NULL")
        h.store.conn.commit()

    def test_staff_never_see_cost_margin_or_profit(self):
        staff, mgr = Client(self.base).login("kisumu"), Client(self.base).login("kmanager")
        day1 = {**self.KISUMU, "report_date": "2026-10-14"}
        rid = mgr.req("POST", "/api/records", day1)[1]["record"]["id"]
        hidden = ("petrol_cost", "diesel_cost", "petrol_margin", "total_fuel_cost", "total_cost",
                  "net_profit", "profit_margin", "profit_per_litre")
        rec = staff.req("GET", "/api/records/%d" % rid)[1]
        self.assertTrue(rec["gross_revenue"] > 0)
        self.assertFalse([k for k in hidden if k in rec])
        self.assertIn("net_profit", mgr.req("GET", "/api/records/%d" % rid)[1])
        # Staff save today's day without cost prices: the previous day's costs carry on,
        # so the owner's profit figures stay right
        status, res, _ = staff.req("POST", "/api/records", {**self.KISUMU, "report_date": "2026-10-15",
                                                            "petrol_cost": 1, "diesel_cost": 1})
        self.assertEqual(status, 201)
        self.assertNotIn("petrol_cost", res["record"])
        full = mgr.req("GET", "/api/records/%d" % res["record"]["id"])[1]
        self.assertEqual((full["petrol_cost"], full["diesel_cost"]), (174, 157))
        self.assertNotIn("net_profit", staff.req("GET", "/api/records")[1]["records"][0])
        self.assertNotIn("net_profit", staff.req("GET", "/api/analytics")[1]["totals"])
        report = staff.req("GET", "/api/reports/monthly?month=2026-10")[1]
        self.assertNotIn("net_profit", [f["key"] for f in report["fields"]])
        self.assertNotIn("net_profit", report["totals"])
        self.assertNotIn("net_profit", staff.req("GET", "/api/export.csv")[1].splitlines()[0])
        self.assertNotIn("net_profit", staff.req("GET", "/api/reports/monthly.csv?month=2026-10")[1])
        self.admin.req("POST", "/api/prices", {"stations": ["Moiben Branch"], "effective_from": "2026-10-01",
                                               "petrol_sell": 190, "petrol_cost": 175})
        prices = staff.req("GET", "/api/prices?station=Moiben+Branch")[1]["prices"]
        self.assertEqual(prices["petrol"].get("sell"), 190)
        self.assertNotIn("cost", prices["petrol"])
        self.assertFalse(any("cost" in p for p in staff.req("GET", "/api/prices/history")[1]["prices"]))
        mgr.req("POST", "/api/records", {**day1, "exp_wages": 5})
        changes = [c["field"] for h in staff.req("GET", "/api/records/%d/history" % rid)[1]["history"]
                   for c in h["changes"]]
        self.assertIn("exp_wages", changes)
        self.assertFalse([c for c in changes if c in hidden])

    def test_approved_day_is_locked_until_an_admin_reopens_it(self):
        staff, mgr = Client(self.base).login("kisumu"), Client(self.base).login("kmanager")
        rid = staff.req("POST", "/api/records", self.KISUMU)[1]["record"]["id"]
        self.assertEqual(staff.req("POST", "/api/records/%d/approve" % rid, {})[0], 403)
        status, res, _ = mgr.req("POST", "/api/records/%d/approve" % rid, {})
        self.assertEqual((status, res["record"]["approved_by"]), (200, "kmanager"))
        self.assertEqual(mgr.req("POST", "/api/records/%d/approve" % rid, {})[0], 409)
        for client in (staff, mgr, self.admin):                                         # nobody edits it
            self.assertEqual(client.req("POST", "/api/records", {**self.KISUMU, "cash_amount": 1})[0], 409)
        self.assertEqual(staff.req("DELETE", "/api/records/%d" % rid)[0], 403)
        self.assertEqual(mgr.req("DELETE", "/api/records/%d" % rid)[0], 409)
        self.assertEqual(mgr.req("POST", "/api/records/%d/reopen" % rid, {})[0], 403)
        self.assertEqual(self.admin.req("POST", "/api/records/%d/reopen" % rid, {})[0], 200)
        self.assertEqual(staff.req("POST", "/api/records", {**self.KISUMU, "cash_amount": 1})[0], 200)
        actions = [h["action"] for h in self.admin.req("GET", "/api/records/%d/history" % rid)[1]["history"]]
        self.assertEqual(actions, ["create", "approve", "reopen", "update"])
        other = self.admin.req("POST", "/api/records", SAMPLE)[1]["record"]["id"]
        self.assertEqual(mgr.req("POST", "/api/records/%d/approve" % other, {})[0], 404)  # other branch

    def test_binned_approved_day_cannot_be_overwritten(self):
        mgr, staff = Client(self.base).login("kmanager"), Client(self.base).login("kisumu")
        rid = staff.req("POST", "/api/records", self.KISUMU)[1]["record"]["id"]
        mgr.req("POST", "/api/records/%d/approve" % rid, {})
        self.assertEqual(self.admin.req("DELETE", "/api/records?station=Moiben%20Branch")[1]["deleted"], 1)
        self.assertEqual(staff.req("POST", "/api/records", {**self.KISUMU, "cash_amount": 1})[0], 409)
        self.assertEqual(self.admin.req("POST", "/api/bin/%d/restore" % rid, {})[0], 200)
        self.assertEqual(self.admin.req("GET", "/api/records/%d" % rid)[1]["cash_amount"], 7550)

    def test_owner_prices_override_typed_prices(self):
        staff = Client(self.base).login("kisumu")
        body = {"stations": ["Moiben Branch", "Himaki Branch"], "effective_from": "2026-10-14",
                "petrol_sell": 190.5, "petrol_cost": 175}
        self.assertEqual(staff.req("POST", "/api/prices", body)[0], 403)
        self.assertEqual(self.admin.req("POST", "/api/prices", body)[1]["saved"], 2)
        self.assertEqual(self.admin.req("POST", "/api/prices", {**body, "petrol_cost": 999})[0], 400)
        self.assertEqual(self.admin.req("POST", "/api/prices", {**body, "stations": ["Moon"]})[0], 400)
        prices = staff.req("GET", "/api/prices?date=2026-10-14")[1]["prices"]
        self.assertEqual(prices["petrol"]["sell"], 190.5)
        self.assertNotIn("diesel", prices)                    # diesel left blank, not set
        self.assertEqual(staff.req("GET", "/api/prices?date=2026-10-13")[1]["prices"], {})
        rec = staff.req("POST", "/api/records", {**self.KISUMU, "petrol_price": 100})[1]["record"]
        self.assertEqual(rec["petrol_price"], 190.5)
        self.assertEqual(self.admin.req("GET", "/api/records/%d" % rec["id"])[1]["petrol_cost"], 175)
        self.assertEqual(rec["diesel_price"], 172)            # typed price kept where none is set
        self.assertEqual(rec["prices_set_by_owner"], ["petrol"])
        self.assertEqual(rec["gross_revenue"], round(100 * 190.5 + 50 * 172 + 2000, 2))

    def test_openings_are_checked_against_the_previous_day(self):
        yday = {**SAMPLE, "report_date": "2026-10-13", "petrol_dip_close": 5000}
        self.admin.req("POST", "/api/records", yday)
        prev = self.admin.req("GET", "/api/records/previous?station=Ngeria%20Branch&date=2026-10-14")[1]
        self.assertEqual(prev["record"]["report_date"], "2026-10-13")
        good = {**SAMPLE, "petrol_open": 1100, "petrol_close": 1200, "diesel_open": 550, "diesel_close": 600,
                "petrol_dip_open": 5000}
        self.assertEqual(self.admin.req("POST", "/api/records", good)[1]["record"]["opening_mismatches"], [])
        bad = {**good, "petrol_open": 1080}
        mism = self.admin.req("POST", "/api/records", bad)[1]["record"]["opening_mismatches"]
        self.assertEqual(mism, [{"field": "petrol_open", "expected": 1100, "entered": 1080,
                                 "from_date": "2026-10-13"}])

    def test_deliveries_set_received_litres(self):
        body = {**SAMPLE, "petrol_delivered": 1,  "deliveries": [
            {"fuel": "petrol", "supplier": "Vivo", "note_no": "DN-1", "truck_reg": "KCA 111A",
             "litres_ordered": 10000, "litres_received": 9950, "dip_before": 2000, "dip_after": 11940},
            {"fuel": "petrol", "litres_ordered": 5000, "litres_received": 5000},
            {"fuel": "jetfuel", "litres_received": 99}]}
        rec = self.admin.req("POST", "/api/records", body)[1]["record"]
        self.assertEqual(rec["petrol_delivered"], 14950)
        self.assertEqual(rec["diesel_delivered"], 0)
        self.assertEqual(len(rec["deliveries"]), 2)            # unknown fuel dropped
        self.assertEqual(rec["delivery_shortfall_litres"], 50)

    def test_old_databases_gain_the_manager_role(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "old.sqlite3")
            import sqlite3
            conn = sqlite3.connect(path)
            conn.executescript("""
                CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                    pw_hash TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin', 'staff')), station TEXT,
                    created_at TEXT NOT NULL, full_name TEXT);
                INSERT INTO users VALUES (7, 'mary', 'x', 'staff', 'Moiben Branch', '2026-01-01', 'Mary W');
            """)
            conn.close()
            store = server.Store(path)
            auth = server.Auth(store)
            self.assertEqual(auth.get(7)["display_name"], "Mary W")
            self.assertEqual(auth.create("boss2", "Mango-Tree-42", "manager", "Moiben Branch")["role"], "manager")
            store.conn.close()


class FakeMailer:
    configured = True

    def __init__(self):
        self.sent = []

    def send(self, to, subject, body):
        if to:
            self.sent.append((to, subject, body))
        return bool(to)

    def send_now(self, to, subject, body, attachments=()):
        self.send(to, subject, body)
        self.attachments = list(attachments)


class BusinessTest(ServerCase):
    """Cash per attendant, alerts, credit accounts and the monthly report."""

    def setUp(self):
        super().setUp()
        self.mail = FakeMailer()
        handler = self.httpd.RequestHandlerClass
        handler.mailer = self.mail
        handler.alerts.mailer = self.mail

    def test_attendant_shortages_are_totalled(self):
        body = {**SAMPLE, "attendants": [
            {"name": "Otieno", "expected": 10000, "cash": 4000, "mpesa": 5200},   # short 800
            {"name": "Wanjiru", "expected": 8000, "cash": 3000, "mpesa": 5100}]}  # over 100
        rec = self.admin.req("POST", "/api/records", body)[1]["record"]
        self.assertEqual((rec["attendant_shortage_total"], rec["attendant_excess_total"]), (800, 100))

    def test_alerts_are_raised_scoped_emailed_and_cleared(self):
        self.admin.req("PUT", "/api/settings", {"alert_emails": "owner@example.com, boss@example.com"})
        bad = {**SAMPLE, "station": "Moiben Branch", "petrol_dip_open": 5000, "petrol_dip_close": 2000,
               "cash_amount": 0, "attendants": [{"name": "Otieno", "expected": 9000, "cash": 1000}]}
        rid = self.admin.req("POST", "/api/records", bad)[1]["record"]["id"]
        self.admin.req("POST", "/api/records", {**SAMPLE, "cash_amount": 0})          # Ngeria: cash short
        alerts = self.admin.req("GET", "/api/alerts")[1]
        kinds = sorted((a["station"][:7], a["kind"]) for a in alerts["alerts"])
        self.assertEqual(kinds, [("Moiben ", "attendant_shortage"), ("Moiben ", "cash_shortage"),
                                 ("Moiben ", "dip_shortage"), ("Moiben ", "low_stock"),
                                 ("Ngeria ", "cash_shortage")])
        self.assertEqual(alerts["unread"], 5)
        self.assertEqual(len(self.mail.sent), 2)                                     # one email per save
        self.assertEqual(self.mail.sent[0][0], ["owner@example.com", "boss@example.com"])
        self.assertIn("Moiben Branch", self.mail.sent[0][1])

        mgr = Client(self.base).login("kmanager")
        self.assertEqual({a["station"] for a in mgr.req("GET", "/api/alerts")[1]["alerts"]}, {"Moiben Branch"})
        self.assertEqual(Client(self.base).login("kisumu").req("GET", "/api/alerts")[0], 403)
        self.assertEqual(mgr.req("POST", "/api/alerts/read", {"all": True})[1]["marked"], 4)
        self.assertEqual(mgr.req("GET", "/api/alerts")[1]["unread"], 0)
        self.assertEqual(self.admin.req("GET", "/api/alerts")[1]["unread"], 5)      # read is per person

        fixed = {**bad, "petrol_dip_close": 4900, "cash_amount": 9550, "attendants": []}   # sales fully collected
        self.admin.req("POST", "/api/records", fixed)                                # same day, corrected
        left = [a["kind"] for a in self.admin.req("GET", "/api/alerts")[1]["alerts"] if a["record_id"] == rid]
        self.assertEqual(left, [])
        self.assertEqual(len(self.mail.sent), 2)                                     # clearing sends nothing
        everything = self.admin.req("GET", "/api/alerts?all=1")[1]["alerts"]
        self.assertTrue(all(a["cleared_at"] for a in everything if a["record_id"] == rid))

    def test_alert_settings_are_admin_only_and_validated(self):
        self.assertEqual(Client(self.base).login("kmanager").req("GET", "/api/settings")[0], 403)
        self.assertEqual(self.admin.req("PUT", "/api/settings", {"alert_emails": "not an email"})[0], 400)
        self.assertEqual(self.admin.req("PUT", "/api/settings", {"low_stock_kero": -5})[0], 400)
        res = self.admin.req("PUT", "/api/settings", {"low_stock_kero": 500, "unknown": 1})[1]
        self.assertEqual(res["settings"]["low_stock_kero"], 500)
        rec = {**SAMPLE, "kero_dip_open": 900, "kero_dip_close": 800}
        self.admin.req("POST", "/api/records", rec)
        self.assertEqual([a for a in self.admin.req("GET", "/api/alerts")[1]["alerts"] if a["kind"] == "low_stock"], [])
        self.assertEqual(self.admin.req("POST", "/api/settings/test-email", {})[0], 400)  # no addresses yet

    def test_fuel_on_credit_one_day_and_paid_off_another(self):
        staff = Client(self.base).login("kisumu")                                  # Moiben Branch
        cid = staff.req("POST", "/api/customers", {"name": "Jane Wambui"})[1]["customer"]["id"]
        sales = 29550                                                               # SAMPLE's sales
        # Day 1: fuels KES 9,000 on credit — the till holds the rest
        day1 = {**SAMPLE, "station": "Moiben Branch", "report_date": "2026-10-14", "credit_amount": 9000,
                "mpesa_amount": 20000, "cash_amount": sales - 20000 - 9000,
                "invoices": [{"customer": "Jane Wambui", "customer_id": cid, "amount": 9000, "invoiceNo": "INV-9"}]}
        self.assertEqual(staff.req("POST", "/api/records", day1)[1]["record"]["collection_variance"], 0)
        # Day 2: pays KES 5,000 cash at the pump (plus a bank transfer and a payment at another branch,
        # which never reach this till)
        pay = lambda amt, method, **kw: staff.req("POST", "/api/customers/%d/payments" % cid,
                                                  {"amount": amt, "method": method, "paid_on": "2026-10-15", **kw})
        cash_pid = pay(5000, "Cash")[1]["payment_id"]
        pay(3000, "Bank transfer")
        self.admin.req("POST", "/api/customers/%d/payments" % cid,
                       {"amount": 2000, "method": "M-Pesa", "paid_on": "2026-10-15", "station": "Ngeria Branch"})
        got = staff.req("GET", "/api/credit/received?date=2026-10-15")[1]
        self.assertEqual((got["total"], got["count"], got["payments"][0]["customer"]), (5000, 1, "Jane Wambui"))
        day2 = {**SAMPLE, "station": "Moiben Branch", "report_date": "2026-10-15",
                "mpesa_amount": 20000, "cash_amount": sales - 20000 + 5000}           # the till has the 5,000 too
        rec = staff.req("POST", "/api/records", day2)[1]["record"]
        self.assertEqual((rec["debt_collected"], rec["debt_collected_count"], rec["collection_variance"]), (5000, 1, 0))
        # if that payment is voided, the extra 5,000 in the till shows as over
        self.admin.req("POST", "/api/payments/%d/void" % cash_pid, {})
        rec = staff.req("POST", "/api/records", day2)[1]["record"]
        self.assertEqual((rec["debt_collected"], rec["collection_variance"]), (0, -5000))

    def test_credit_accounts_balance_from_invoices_and_payments(self):
        staff = Client(self.base).login("kisumu")
        cust = staff.req("POST", "/api/customers", {"name": "Peter Otieno", "company": "Matatu Sacco",
                                                   "credit_limit": 50000})[1]["customer"]
        self.assertEqual(cust["credit_limit"], 0)                       # staff can't set a limit
        self.assertEqual(staff.req("PUT", "/api/customers/%d" % cust["id"], {"credit_limit": 1})[0], 403)
        self.assertEqual(self.admin.req("PUT", "/api/customers/%d" % cust["id"],
                                        {"credit_limit": 15000})[1]["customer"]["credit_limit"], 15000)
        self.assertEqual(staff.req("POST", "/api/customers", {"name": "  "})[0], 400)
        self.assertEqual(self.admin.req("PUT", "/api/customers/%d" % cust["id"], {"name": ""})[0], 400)
        self.assertEqual(staff.req("POST", "/api/customers/%d/payments" % cust["id"],
                                   {"amount": 1, "paid_on": "2026-13-99"})[0], 400)
        inv = lambda amt, no: {"customer": "Peter Otieno", "customer_id": cust["id"], "amount": amt,
                               "invoiceNo": no, "fuelType": "Diesel", "carReg": "KDA 123X"}
        day1 = {**SAMPLE, "station": "Moiben Branch", "report_date": "2026-10-14", "invoices": [inv(9000, "INV-1")]}
        day2 = {**day1, "report_date": "2026-10-15", "invoices": [inv(8000, "INV-2"), {"customer": "walk-in", "amount": 50}]}
        staff.req("POST", "/api/records", day1)
        rid2 = staff.req("POST", "/api/records", day2)[1]["record"]["id"]
        c = [x for x in staff.req("GET", "/api/customers")[1]["customers"] if x["id"] == cust["id"]][0]
        self.assertEqual((c["invoiced"], c["balance"], c["over_limit"]), (17000, 17000, True))

        self.assertEqual(staff.req("POST", "/api/customers/%d/payments" % cust["id"], {"amount": 0})[0], 400)
        self.assertEqual(staff.req("POST", "/api/customers/%d/payments" % cust["id"],
                                   {"amount": 1, "paid_on": "2026-12-01"})[0], 400)   # future date
        res = staff.req("POST", "/api/customers/%d/payments" % cust["id"],
                        {"amount": 10000, "method": "M-Pesa", "reference": "RGK7ABC", "paid_on": "2026-10-15"})[1]
        self.assertEqual(res["customer"]["balance"], 7000)
        self.assertEqual([(e["type"], e["balance"]) for e in res["entries"]],
                         [("invoice", 9000), ("invoice", 17000), ("payment", 7000)])
        pid = res["payment_id"]
        self.assertEqual(staff.req("POST", "/api/payments/%d/void" % pid, {})[0], 403)
        self.assertEqual(self.admin.req("POST", "/api/payments/%d/void" % pid, {})[0], 200)
        self.admin.req("DELETE", "/api/records/%d" % rid2)                      # binned day's invoice drops out
        stmt = self.admin.req("GET", "/api/customers/%d/statement" % cust["id"])[1]
        self.assertEqual((stmt["customer"]["balance"], len(stmt["entries"])), (9000, 1))
        self.assertEqual(self.admin.req("GET", "/api/customers/999/statement")[0], 404)

    def test_monthly_report(self):
        self.admin.req("POST", "/api/records", {**SAMPLE, "report_date": "2026-10-01"})
        self.admin.req("POST", "/api/records", SAMPLE)
        k = self.admin.req("POST", "/api/records", {**SAMPLE, "station": "Moiben Branch"})[1]["record"]["id"]
        self.admin.req("POST", "/api/records", {**SAMPLE, "report_date": "2026-09-30"})   # other month
        Client(self.base).login("kmanager").req("POST", "/api/records/%d/approve" % k, {})
        rep = self.admin.req("GET", "/api/reports/monthly?month=2026-10")[1]
        by = {b["station"]: b for b in rep["branches"]}
        self.assertEqual((by["Ngeria Branch"]["days"], by["Moiben Branch"]["approved_days"]), (2, 1))
        self.assertEqual(by["Ngeria Branch"]["petrol_litres"], 200)
        self.assertEqual(rep["totals"]["days"], 3)
        self.assertEqual(rep["totals"]["net_profit"], 3 * 3100)
        # KRA's 16% VAT is inside the sales: sales = before VAT + 16% of it
        day = rep["daily"][0]
        self.assertEqual(day["output_vat"], round(day["gross_revenue"] - round(day["gross_revenue"] / 1.16, 2), 2))
        self.assertEqual(rep["totals"]["output_vat"], round(3 * day["output_vat"], 2))
        mgr = Client(self.base).login("kmanager").req("GET", "/api/reports/monthly?month=2026-10")[1]
        self.assertEqual([b["station"] for b in mgr["branches"]], ["Moiben Branch"])
        self.assertEqual(self.admin.req("GET", "/api/reports/monthly?month=Oct")[0], 400)
        status, csv_text, headers = self.admin.req("GET", "/api/reports/monthly.csv?month=2026-10")
        self.assertEqual(status, 200)
        self.assertIn("attachment", headers["Content-Disposition"])
        self.assertEqual(len(csv_text.strip().splitlines()), 4)     # header, 2 branches, totals


class UploadTest(ServerCase):
    JPEG = b"\xff\xd8\xff\xe0" + b"0" * 200
    PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 50

    def upload(self, client, data, station="Moiben Branch"):
        import base64
        return client.req("POST", "/api/uploads", {"data": base64.b64encode(data).decode(), "station": station})

    def test_photos_are_checked_and_kept_to_their_branch(self):
        staff = Client(self.base).login("kisumu")
        status, up, _ = self.upload(staff, self.JPEG)
        self.assertEqual((status, up["mime"]), (201, "image/jpeg"))
        self.assertEqual(self.upload(staff, b"<svg onload=alert(1)>")[0], 400)          # not a photo
        self.assertEqual(self.upload(staff, self.PNG, station="Ngeria Branch")[0], 403)
        self.assertEqual(self.upload(staff, b"\xff\xd8\xff" + b"0" * (3 * 1024 * 1024))[0], 413)

        r = staff.opener.open(self.base + "/api/uploads/" + up["id"])
        self.assertEqual((r.status, r.headers["Content-Type"], r.read()[:3]), (200, "image/jpeg", b"\xff\xd8\xff"))
        self.assertEqual(self.admin.req("GET", "/api/uploads/" + up["id"])[0], 200)
        other = Client(self.base).login("roamer")                                      # no branch: all
        self.assertEqual(other.req("GET", "/api/uploads/" + up["id"])[0], 200)
        west = self.upload(self.admin, self.PNG, station="Ngeria Branch")[1]
        self.assertEqual(staff.req("GET", "/api/uploads/" + west["id"])[0], 404)
        self.assertEqual(staff.req("GET", "/api/uploads/" + "0" * 32)[0], 404)
        self.assertEqual(Client(self.base).req("GET", "/api/uploads/" + up["id"])[0], 401)

        rec = staff.req("POST", "/api/records", {**SAMPLE, "station": "Moiben Branch", "receipts": [
            {"id": 1, "label": "Electricity token", "amount": 1500, "upload_id": up["id"]},
            {"id": 2, "label": "Westlands photo", "upload_id": west["id"]},
            {"id": 3, "label": "Made up", "upload_id": "f" * 32}]})[1]["record"]
        self.assertEqual([(x["label"], x["upload_id"]) for x in rec["receipts"]], [("Electricity token", up["id"])])


class BootstrapTest(unittest.TestCase):
    def test_first_start_creates_one_admin(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = server.Store(os.path.join(tmp, "b.sqlite3"))
            auth = server.Auth(store)
            server.bootstrap_admin(auth)
            server.bootstrap_admin(auth)
            users = auth.list()
            self.assertEqual([(u["username"], u["role"]) for u in users], [("admin", "admin")])
            store.conn.close()


if __name__ == "__main__":
    unittest.main()


class BackupTest(ServerCase):
    """Backups: made by admins or the nightly schedule, kept 14 deep, emailed, and restorable."""

    def setUp(self):
        super().setUp()
        self.backups = self.httpd.RequestHandlerClass.backups
        for f in os.listdir(self.backups.folder):
            if f.startswith(("dashaj-kenya-backup-", "petrokenya-backup-")):
                os.remove(os.path.join(self.backups.folder, f))

    def test_only_admins_back_up_and_download(self):
        import io
        import zipfile
        self.admin.req("POST", "/api/records", SAMPLE)
        staff = Client(self.base).login("kisumu")
        self.assertEqual(staff.req("POST", "/api/backups", {})[0], 403)
        self.assertEqual(staff.req("GET", "/api/backups")[0], 403)
        status, res, _ = self.admin.req("POST", "/api/backups", {})
        self.assertEqual(status, 201)
        name = res["backup"]["name"]
        self.assertTrue(name.startswith("dashaj-kenya-backup-"))
        self.assertEqual([b["name"] for b in self.admin.req("GET", "/api/backups")[1]["backups"]], [name])
        # Backups made before the rename keep their old name and still show and download
        old = "petrokenya-backup-2020-01-01_0000.zip"
        shutil.copy(os.path.join(self.backups.folder, name), os.path.join(self.backups.folder, old))
        self.assertEqual([b["name"] for b in self.admin.req("GET", "/api/backups")[1]["backups"]], [name, old])
        self.assertEqual(self.admin.opener.open(self.base + "/api/backups/" + old).status, 200)
        os.remove(os.path.join(self.backups.folder, old))
        self.assertEqual(staff.req("GET", "/api/backups/" + name)[0], 403)
        self.assertEqual(self.admin.req("GET", "/api/backups/../t.sqlite3")[0], 404)
        self.assertEqual(self.admin.req("GET", "/api/backups/nope.zip")[0], 404)
        r = self.admin.opener.open(self.base + "/api/backups/" + name)
        self.assertEqual(r.headers["Content-Type"], "application/zip")
        with zipfile.ZipFile(io.BytesIO(r.read())) as z:
            self.assertIn("petrokenya.sqlite3", z.namelist())
        # …and a PDF of the same backup, to read
        pdf_name = name[:-4] + ".pdf"
        r = self.admin.opener.open(self.base + "/api/backups/" + pdf_name)
        body = r.read()
        self.assertEqual(r.headers["Content-Type"], "application/pdf")
        self.assertTrue(body.startswith(b"%PDF-") and body.rstrip().endswith(b"%%EOF"))
        self.assertEqual(staff.req("GET", "/api/backups/" + pdf_name)[0], 403)
        self.assertEqual(self.admin.req("GET", "/api/backups/../x.pdf")[0], 404)
        # a backup made before PDFs existed gets its PDF made on request
        os.remove(os.path.join(self.backups.folder, pdf_name))
        self.assertTrue(self.admin.opener.open(self.base + "/api/backups/" + pdf_name).read().startswith(b"%PDF-"))

    def test_only_the_latest_fourteen_are_kept_and_the_schedule_waits_a_day(self):
        for _ in range(16):
            self.backups.create()
        self.assertEqual(len(self.backups.list()), 14)
        self.assertEqual(len([f for f in os.listdir(self.backups.folder) if f.endswith(".pdf")]), 14)   # pruned too
        self.assertFalse(self.backups.due())
        self.assertFalse(self.backups.run_due())
        old = (datetime.now() - timedelta(hours=25)).timestamp()
        for b in self.backups.list():
            os.utime(os.path.join(self.backups.folder, b["name"]), (old, old))
        self.assertTrue(self.backups.due())

    def test_backup_email_carries_the_database(self):
        import io
        import zipfile
        handler = self.httpd.RequestHandlerClass
        real, handler.backups.mailer = handler.backups.mailer, FakeMailer()
        try:
            self.assertEqual(self.admin.req("POST", "/api/backups/email", {})[0], 400)   # no address yet
            self.assertEqual(self.admin.req("PUT", "/api/settings", {"backup_emails": "not-an-email"})[0], 400)
            self.admin.req("PUT", "/api/settings", {"backup_emails": "owner@example.com"})
            status, res, _ = self.admin.req("POST", "/api/backups/email", {})
            self.assertEqual((status, res["sent_to"]), (200, ["owner@example.com"]))
            (pdf_file, pdf_data), (filename, data) = handler.backups.mailer.attachments
            self.assertTrue(pdf_file.startswith("dashaj-kenya-report-") and pdf_data.startswith(b"%PDF-"))
            self.assertTrue(filename.startswith("dashaj-kenya-db-"))
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                self.assertEqual(z.namelist(), ["petrokenya.sqlite3"])
            self.assertTrue(self.admin.req("GET", "/api/backups")[1]["last_email"]["ok"])
        finally:
            handler.backups.mailer = real

    def test_restore_brings_a_backup_back_and_keeps_the_replaced_database(self):
        import business
        self.admin.req("POST", "/api/records", SAMPLE)
        made = self.backups.create()
        zip_path = os.path.join(self.backups.folder, made["name"])
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "live.sqlite3")
            with open(target, "w") as f:
                f.write("this will be replaced")
            done = business.restore(zip_path, target, os.path.join(tmp, "up"), os.path.join(tmp, "bk"))
            self.assertEqual(done["days"], 1)
            with open(done["saved_current_as"]) as f:                 # a damaged file is kept as it was
                self.assertEqual(f.read(), "this will be replaced")
            restored = server.Store(target)
            self.assertEqual(restored.list()[0]["report_date"], SAMPLE["report_date"])
            restored.conn.close()
            again = business.restore(zip_path, target, os.path.join(tmp, "up"), os.path.join(tmp, "bk"))
            self.assertTrue(os.path.exists(again["saved_current_as"]))
            bad = os.path.join(tmp, "bad.zip")
            with open(bad, "wb") as f:
                f.write(b"not a zip")
            with self.assertRaises(business.Error):
                business.restore(bad, target, os.path.join(tmp, "up"), os.path.join(tmp, "bk"))


class StationTest(ServerCase):
    """Branches are added by the admin; nothing can be saved to a branch that doesn't exist."""

    def test_admin_adds_and_removes_branches(self):
        staff = Client(self.base).login("kisumu")
        self.assertEqual(staff.req("POST", "/api/stations", {"name": "Eldoret Branch"})[0], 403)
        self.assertEqual(self.admin.req("POST", "/api/records", {**SAMPLE, "station": "Eldoret Branch"})[0], 400)
        self.assertEqual(self.admin.req("POST", "/api/stations", {"name": "x"})[0], 400)
        self.assertEqual(self.admin.req("POST", "/api/stations", {"name": "<b>Bad</b>"})[0], 400)
        status, res, _ = self.admin.req("POST", "/api/stations", {"name": "  Eldoret   Branch "})
        self.assertEqual((status, res["station"]), (201, "Eldoret Branch"))
        self.assertEqual(res["stations"][-1], "Eldoret Branch")
        self.assertEqual(self.admin.req("POST", "/api/stations", {"name": "eldoret branch"})[0], 409)
        self.assertEqual(staff.req("GET", "/api/stations")[1]["stations"], ["Moiben Branch"])   # own branch only
        self.assertEqual(self.admin.req("POST", "/api/records", {**SAMPLE, "station": "Eldoret Branch"})[0], 201)
        self.assertEqual(self.admin.req("DELETE", "/api/stations/Eldoret%20Branch")[0], 409)    # has a saved day
        self.admin.req("POST", "/api/stations", {"name": "Spare Branch"})
        self.assertEqual(staff.req("DELETE", "/api/stations/Spare%20Branch")[0], 403)
        status, res, _ = self.admin.req("DELETE", "/api/stations/Spare%20Branch")
        self.assertEqual(status, 200)
        self.assertNotIn("Spare Branch", res["stations"])
        self.assertEqual(self.admin.req("DELETE", "/api/stations/Nowhere")[0], 404)
        self.assertEqual(self.admin.req("POST", "/api/users", {"username": "newbie", "password": "Mango-Tree-42",
                                                               "role": "staff", "station": "Nowhere"})[0], 400)
        store = self.httpd.RequestHandlerClass.store
        store.conn.execute("DELETE FROM records WHERE station = 'Eldoret Branch'")
        store.conn.execute("DELETE FROM stations WHERE name = 'Eldoret Branch'")
        store.conn.commit()

    def test_a_new_database_starts_without_branches_and_old_ones_keep_theirs(self):
        with tempfile.TemporaryDirectory() as tmp:
            fresh = server.Store(os.path.join(tmp, "new.sqlite3"))
            self.assertEqual(fresh.stations(), [])
            fresh.conn.close()
            import sqlite3
            old_path = os.path.join(tmp, "old.sqlite3")
            old = server.Store(old_path)
            old.save({**server.clean_input({**SAMPLE, "station": "Old Town Branch"})}, by="t")
            old.conn.execute("DROP TABLE stations")          # as it was before branches were managed
            old.conn.commit()
            old.conn.close()
            again = server.Store(old_path)
            self.assertEqual(again.stations(), ["Old Town Branch"])
            again.conn.close()


class RenameStationTest(ServerCase):
    def test_renaming_a_branch_carries_everything_with_it(self):
        store = self.httpd.RequestHandlerClass.store
        self.admin.req("POST", "/api/stations", {"name": "Old Name Branch"})
        self.admin.req("POST", "/api/users", {"username": "olduser", "password": "Mango-Tree-42",
                                              "role": "staff", "station": "Old Name Branch"})
        rid = self.admin.req("POST", "/api/records", {**SAMPLE, "station": "Old Name Branch", "cash_amount": 0})[1]["record"]["id"]
        self.admin.req("POST", "/api/records", {**SAMPLE, "station": "Old Name Branch", "cash_amount": 5})
        self.admin.req("POST", "/api/prices", {"stations": ["Old Name Branch"], "effective_from": "2026-10-01",
                                               "petrol_sell": 190, "petrol_cost": 175})
        staff = Client(self.base).login("kisumu")
        self.assertEqual(staff.req("PUT", "/api/stations/Old%20Name%20Branch", {"name": "X Branch"})[0], 403)
        self.assertEqual(self.admin.req("PUT", "/api/stations/Old%20Name%20Branch", {"name": "ngeria branch"})[0], 409)
        self.assertEqual(self.admin.req("PUT", "/api/stations/Old%20Name%20Branch", {"name": "!"})[0], 400)
        self.assertEqual(self.admin.req("PUT", "/api/stations/Nowhere", {"name": "Somewhere"})[0], 404)
        status, res, _ = self.admin.req("PUT", "/api/stations/Old%20Name%20Branch", {"name": "New  Name Branch "})
        self.assertEqual((status, res["station"]), (200, "New Name Branch"))
        self.assertNotIn("Old Name Branch", res["stations"])
        rec = self.admin.req("GET", "/api/records/%d" % rid)[1]
        self.assertEqual(rec["station"], "New Name Branch")
        self.assertEqual(len(self.admin.req("GET", "/api/records?station=New%20Name%20Branch")[1]["records"]), 1)
        changes = [c["field"] for h in self.admin.req("GET", "/api/records/%d/history" % rid)[1]["history"]
                   for c in h["changes"]]
        self.assertNotIn("station", changes)                      # a rename isn't shown as an edit
        moved = Client(self.base).login("olduser", "Mango-Tree-42")
        self.assertEqual(moved.req("GET", "/api/me")[1]["user"]["station"], "New Name Branch")
        self.assertEqual(moved.req("GET", "/api/prices?station=New+Name+Branch")[1]["prices"]["petrol"]["sell"], 190)
        self.assertTrue(all(a["station"] == "New Name Branch" and "Old Name" not in a["message"]
                            for a in self.admin.req("GET", "/api/alerts")[1]["alerts"]))
        self.assertEqual(self.admin.req("PUT", "/api/stations/New%20Name%20Branch", {"name": "new name branch"})[0], 200)
        store.conn.execute("DELETE FROM records WHERE station = 'new name branch'")
        store.conn.execute("DELETE FROM users WHERE username = 'olduser'")
        store.conn.execute("DELETE FROM stations WHERE name = 'new name branch'")
        store.conn.commit()


class FakeSms:
    configured = True

    def __init__(self):
        self.sent = []

    def send(self, phone, message):
        self.sent.append((phone, message))
        return True


class PasswordResetTest(ServerCase):
    """Forgotten passwords: a code by email, SMS or via the admin; one use, 15 minutes, 5 tries."""

    def setUp(self):
        super().setUp()
        h = self.httpd.RequestHandlerClass
        self.real = (h.mailer, h.sms)
        h.mailer, h.sms = FakeMailer(), FakeSms()
        h.auth.reset_requests.clear()
        h.store.conn.execute("DELETE FROM password_resets")
        h.store.conn.execute("UPDATE users SET email = NULL, phone = NULL")
        h.store.conn.commit()

    def tearDown(self):
        h = self.httpd.RequestHandlerClass
        h.mailer, h.sms = self.real
        h.auth.set_password(h.auth.find("kisumu")["id"], PASSWORD)

    def code_from(self, text):
        import re
        return re.search(r"\b(\d{6})\b", text).group(1)

    def forgot(self, username):
        return Client(self.base).req("POST", "/api/password/forgot", {"username": username})

    def reset(self, username, code, password="Fresh-Pass-2026"):
        return Client(self.base).req("POST", "/api/password/reset",
                                     {"username": username, "code": code, "new_password": password})

    def test_contact_details_are_checked_and_cleaned(self):
        staff = Client(self.base).login("kisumu")
        self.assertEqual(staff.req("POST", "/api/me/contact", {"phone": "12"})[0], 400)
        self.assertEqual(staff.req("POST", "/api/me/contact", {"email": "nope"})[0], 400)
        res = staff.req("POST", "/api/me/contact", {"phone": "0712 345 678", "email": ""})[1]["user"]
        self.assertEqual((res["phone"], res["email"]), ("+254712345678", None))
        uid = res["id"]
        self.assertEqual(staff.req("PUT", "/api/users/%d/contact" % uid, {"phone": ""})[0], 403)
        res = self.admin.req("PUT", "/api/users/%d/contact" % uid, {"email": "k@example.com", "phone": "254112345678"})
        self.assertEqual((res[1]["user"]["email"], res[1]["user"]["phone"]), ("k@example.com", "+254112345678"))

    def test_code_by_sms_resets_the_password_once(self):
        h = self.httpd.RequestHandlerClass
        staff = Client(self.base).login("kisumu")
        staff.req("POST", "/api/me/contact", {"phone": "0712345678"})
        unknown = self.forgot("nobody-here")
        status, res, _ = self.forgot("kisumu")
        self.assertEqual(status, 200)
        self.assertEqual(unknown[1], res)                          # same answer: usernames stay private
        phone, text = h.sms.sent[-1]
        self.assertEqual(phone, "+254712345678")
        code = self.code_from(text)
        self.assertEqual(self.reset("kisumu", "000000" if code != "000000" else "111111")[0], 400)
        self.assertEqual(self.reset("kisumu", code, "short")[0], 400)         # password rules still apply
        self.assertEqual(self.reset("kisumu", code)[0], 200)
        self.assertEqual(staff.req("GET", "/api/me")[0], 401)                 # old sign-ins ended
        Client(self.base).login("kisumu", "Fresh-Pass-2026")
        self.assertEqual(self.reset("kisumu", code, "Another-Pass-2026")[0], 400)   # works only once

    def test_email_comes_first_and_admins_get_it_when_the_user_has_no_contact(self):
        h = self.httpd.RequestHandlerClass
        Client(self.base).login("kisumu").req("POST", "/api/me/contact", {"email": "k@example.com", "phone": "0712345678"})
        self.forgot("kisumu")
        self.assertEqual(h.mailer.sent[-1][0], ["k@example.com"])
        self.assertEqual(h.sms.sent, [])
        self.admin.req("POST", "/api/me/contact", {"email": "boss@example.com"})
        self.forgot("roamer")                                      # no email or phone of its own
        to, subject, body = h.mailer.sent[-1]
        self.assertEqual(to, ["boss@example.com"])
        self.assertIn("roamer", subject + body)
        self.assertEqual(self.reset("roamer", self.code_from(body))[0], 200)
        h.auth.set_password(h.auth.find("roamer")["id"], PASSWORD)

    def test_codes_stop_after_five_wrong_tries_and_requests_are_limited(self):
        h = self.httpd.RequestHandlerClass
        Client(self.base).login("kisumu").req("POST", "/api/me/contact", {"phone": "0712345678"})
        self.forgot("kisumu")
        code = self.code_from(h.sms.sent[-1][1])
        wrong = "%06d" % ((int(code) + 1) % 1000000)
        for _ in range(4):
            self.assertEqual(self.reset("kisumu", wrong)[0], 400)
        h.auth.fails.clear()                                      # (a different phone keeps trying)
        self.assertEqual(self.reset("kisumu", wrong)[0], 400)
        self.assertEqual(self.reset("kisumu", code)[0], 400)      # five wrong tries: the code is dead
        self.forgot("kisumu"); self.forgot("kisumu")
        self.assertEqual(len(h.sms.sent), 3)                      # three codes per account per 15 minutes
        self.assertEqual(self.forgot("kisumu")[0], 200)
        self.assertEqual(len(h.sms.sent), 3)
        self.forgot("x1"); self.assertEqual(self.forgot("x2")[0], 429)     # five requests per device


class MailErrorTest(unittest.TestCase):
    """A refused Gmail sign-in is reported as such, not as a confusing follow-on error."""

    def test_refused_sign_in_is_explained(self):
        import socketserver
        import smtplib
        import business

        class Refuse(socketserver.StreamRequestHandler):
            def handle(self):
                w = lambda s: self.wfile.write((s + "\r\n").encode())
                w("220 fake ESMTP")
                while True:
                    line = self.rfile.readline().decode().strip()
                    if not line:
                        return
                    cmd = line.split()[0].upper()
                    if cmd in ("EHLO", "HELO"):
                        w("250-fake\r\n250 AUTH LOGIN PLAIN")
                    elif cmd == "AUTH":                     # like Gmail: refuse, then hang up
                        w("535 5.7.8 Username and Password not accepted. BadCredentials")
                        return
                    else:
                        w("250 OK")

        srv = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Refuse)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        env = {"PK_SMTP_HOST": " smtp.gmail.com\n", "PK_SMTP_PORT": str(srv.server_address[1]),
               "PK_SMTP_USER": " me@gmail.com ", "PK_SMTP_PASSWORD": "abcd efgh ijkl mnop\n"}
        old = {k: os.environ.get(k) for k in env}
        real_starttls, real_init = smtplib.SMTP.starttls, smtplib.SMTP.__init__
        try:
            os.environ.update(env)
            mailer = business.Mailer()
            self.assertEqual((mailer.host, mailer.user, mailer.password),
                             ("smtp.gmail.com", "me@gmail.com", "abcdefghijklmnop"))
            mailer.host = "127.0.0.1"                              # talk to the stand-in instead
            smtplib.SMTP.starttls = lambda self, **k: (220, b"ok")  # (it has no TLS)
            with self.assertRaises(smtplib.SMTPAuthenticationError) as caught:
                mailer.send_now(["x@example.com"], "s", "b")
            self.assertIn("Gmail didn't accept the sign-in", business.explain_mail_error(caught.exception))
            self.assertIn("app password", business.explain_mail_error(
                smtplib.SMTPAuthenticationError(534, b"5.7.9 Application-specific password required")))
            self.assertIn("Free plan", business.explain_mail_error(TimeoutError("timed out")))
        finally:
            smtplib.SMTP.starttls, smtplib.SMTP.__init__ = real_starttls, real_init
            for k, v in old.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
            srv.shutdown()
            srv.server_close()


class MpesaTest(ServerCase):
    """Safaricom reports payments; they're filed under the branch whose till it is, and checked."""

    def setUp(self):
        super().setUp()
        h = self.httpd.RequestHandlerClass
        self.mpesa = h.mpesa
        h.store.conn.execute("DELETE FROM mpesa_payments")
        h.store.conn.execute("UPDATE stations SET mpesa_shortcode = NULL, mpesa_type = NULL, mpesa_registered_at = NULL")
        h.store.conn.commit()

    def confirm(self, trans_id, amount, shortcode="5123456", when="20261014093015", secret=None):
        body = {"TransactionType": "Buy Goods", "TransID": trans_id, "TransTime": when, "TransAmount": str(amount),
                "BusinessShortCode": shortcode, "BillRefNumber": "", "MSISDN": "2547 ***** 126",
                "FirstName": "JOHN", "MiddleName": "", "LastName": "DOE"}
        return Client(self.base).req("POST", "/api/c2b/%s/confirm" % (secret or self.mpesa.callback_secret()), body)

    def test_payments_are_filed_by_till_and_counted_once(self):
        self.assertEqual(self.confirm("RJ1", 500, secret="x" * 32)[0], 404)            # wrong secret
        status, res, _ = self.confirm("RJ1", 500)
        self.assertEqual((status, res["ResultCode"]), (200, 0))
        self.assertEqual(self.confirm("RJ1", 500)[1]["ResultCode"], 0)                  # repeat: accepted, ignored
        self.assertEqual(Client(self.base).req("POST", "/api/c2b/%s/validate" % self.mpesa.callback_secret(), {})[1]["ResultCode"], 0)
        staff = Client(self.base).login("kisumu")                                      # Moiben Branch
        self.assertEqual(staff.req("PUT", "/api/stations/Moiben%20Branch/mpesa", {"shortcode": "5123456"})[0], 403)
        self.assertEqual(self.admin.req("PUT", "/api/stations/Moiben%20Branch/mpesa", {"shortcode": "12"})[0], 400)
        status, res, _ = self.admin.req("PUT", "/api/stations/Moiben%20Branch/mpesa", {"shortcode": "512 3456", "type": "till"})
        self.assertEqual((status, res["branch"]["shortcode"]), (200, "5123456"))
        self.assertEqual(self.admin.req("PUT", "/api/stations/Ngeria%20Branch/mpesa", {"shortcode": "5123456"})[0], 409)
        self.confirm("RJ2", 250.5)
        self.confirm("RJ3", 99, when="20261015070000")                                 # next day
        day = staff.req("GET", "/api/mpesa/payments?date=2026-10-14")[1]
        self.assertEqual((day["count"], day["total"]), (2, 750.5))                     # RJ1 joined once the till was set
        self.assertEqual(day["payments"][0]["name"], "JOHN DOE")
        self.assertEqual(staff.req("GET", "/api/mpesa/payments?station=Ngeria%20Branch&date=2026-10-14")[0], 403)
        self.assertEqual(self.admin.req("GET", "/api/mpesa/status")[1]["configured"], self.mpesa.configured)

    def test_a_saved_day_is_checked_against_safaricom(self):
        self.admin.req("PUT", "/api/stations/Moiben%20Branch/mpesa", {"shortcode": "5123456"})
        self.confirm("RK1", 20000)
        day = {**SAMPLE, "station": "Moiben Branch", "mpesa_amount": 26000, "cash_amount": 1550}
        rec = self.admin.req("POST", "/api/records", day)[1]["record"]
        self.assertEqual((rec["mpesa_received"], rec["mpesa_received_count"]), (20000, 1))
        kinds = [a["kind"] for a in self.admin.req("GET", "/api/alerts")[1]["alerts"]]
        self.assertIn("mpesa_mismatch", kinds)
        self.admin.req("POST", "/api/records", {**day, "mpesa_amount": 20000, "cash_amount": 7550})
        kinds = [a["kind"] for a in self.admin.req("GET", "/api/alerts")[1]["alerts"]]
        self.assertNotIn("mpesa_mismatch", kinds)

    def test_connecting_a_till_and_test_payments_talk_to_safaricom(self):
        import socketserver
        from http.server import BaseHTTPRequestHandler
        calls = []

        class Daraja(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def reply(self, data):
                out = json.dumps(data).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(out)

            def do_GET(self):
                calls.append(("GET", self.path, self.headers.get("Authorization")))
                self.reply({"access_token": "tok123", "expires_in": "3599"})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                calls.append(("POST", self.path, self.headers.get("Authorization"), body))
                self.reply({"ResponseCode": "0", "ResponseDescription": "Success"})

        srv = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Daraja)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        saved = (self.mpesa.key, self.mpesa.secret, self.mpesa.base, self.mpesa._token, self.mpesa.env)
        try:
            self.mpesa.key, self.mpesa.secret = "key", "secret"
            self.mpesa.base, self.mpesa._token, self.mpesa.env = "http://127.0.0.1:%d" % srv.server_address[1], (None, 0), "sandbox"
            self.assertEqual(self.admin.req("POST", "/api/stations/Moiben%20Branch/mpesa/register", {})[0], 400)  # no till yet
            self.admin.req("PUT", "/api/stations/Moiben%20Branch/mpesa", {"shortcode": "600999", "type": "paybill"})
            status, res, _ = self.admin.req("POST", "/api/stations/Moiben%20Branch/mpesa/register", {})
            self.assertEqual(status, 400)                                  # the test server isn't https
            self.assertIn("https", res["error"])
            os.environ["PK_PUBLIC_URL"] = "https://petrokenya.example.com"
            status, res, _ = self.admin.req("POST", "/api/stations/Moiben%20Branch/mpesa/register", {})
            self.assertEqual(status, 200)
            self.assertTrue(res["branch"]["registered_at"])
            reg = [c for c in calls if c[0] == "POST"][-1]
            self.assertEqual(reg[1], "/mpesa/c2b/v1/registerurl")
            self.assertEqual(reg[3]["ShortCode"], "600999")
            self.assertEqual(reg[3]["ConfirmationURL"],
                             "https://petrokenya.example.com/api/c2b/%s/confirm" % self.mpesa.callback_secret())
            self.assertNotIn("mpesa", reg[3]["ConfirmationURL"].lower())
            self.assertTrue(calls[0][2].startswith("Basic ") and reg[2] == "Bearer tok123")
            status, _, _ = self.admin.req("POST", "/api/mpesa/simulate", {"station": "Moiben Branch", "amount": 150})
            sim = [c for c in calls if c[0] == "POST"][-1]
            self.assertEqual((status, sim[1], sim[3]["CommandID"], sim[3]["Amount"]),
                             (200, "/mpesa/c2b/v1/simulate", "CustomerPayBillOnline", 150))
            self.assertRegex(sim[3]["BillRefNumber"], r"^[A-Za-z0-9]{1,12}$")   # Safaricom's rule
            self.assertEqual(len([c for c in calls if c[0] == "GET"]), 1)          # token reused
        finally:
            os.environ.pop("PK_PUBLIC_URL", None)
            self.mpesa.key, self.mpesa.secret, self.mpesa.base, self.mpesa._token, self.mpesa.env = saved
            srv.shutdown()
            srv.server_close()


class TaxTest(ServerCase):
    """VAT payable = output VAT − input VAT from suppliers' eTIMS invoices; eTIMS sales are checked."""
    DAY = {"report_date": "2026-10-14", "station": "Moiben Branch", "petrol_price": 232,
           "pump_p1_open": 1000, "pump_p1_close": 1500, "cash_amount": 116000,
           "deliveries": [
               {"id": 1, "fuel": "petrol", "litres_received": 5000, "etims_invoice": "KRAINV-001", "invoice_amount": 1160000},
               {"id": 2, "fuel": "petrol", "litres_received": 1000, "invoice_amount": 232000}]}

    def test_vat_payable_and_eTIMS_check(self):
        mgr = Client(self.base).login("kmanager")
        rec = mgr.req("POST", "/api/records", {**self.DAY, "etims_sales": 100000})[1]["record"]
        self.assertEqual(rec["gross_revenue"], 116000)                       # 500 L × 232
        self.assertEqual((rec["taxable_sales"], rec["output_vat"]), (100000, 16000))
        self.assertEqual(rec["input_vat"], 160000)                            # only the eTIMS-invoiced delivery
        self.assertEqual(rec["input_vat_at_risk"], 32000)
        self.assertEqual(rec["vat_payable"], -144000)                         # a credit this day
        self.assertEqual(rec["total_tax"], rec["vat_payable"])                # VAT only
        self.assertNotIn("total_excise", rec)
        self.assertEqual(rec["etims_gap"], 16000)
        alerts = [a["message"] for a in self.admin.req("GET", "/api/alerts")[1]["alerts"] if a["kind"] == "etims_short"]
        self.assertEqual(len(alerts), 1)
        self.assertIn("16,000.00 less", alerts[0])
        # the admin's rates are used and kept with the day
        self.admin.req("PUT", "/api/settings", {"vat_rate_pct": 8})
        rec = mgr.req("POST", "/api/records", {**self.DAY, "etims_sales": 116000})[1]["record"]
        self.assertEqual((rec["vat_rate"], rec["output_vat"]), (0.08, round(116000 - round(116000 / 1.08, 2), 2)))
        self.assertFalse([a for a in self.admin.req("GET", "/api/alerts")[1]["alerts"] if a["kind"] == "etims_short"])
        self.assertEqual(Client(self.base).login("kisumu").req("GET", "/api/tax-rates")[1]["vat_rate_pct"], 8)

    def test_staff_dont_see_purchase_vat_and_keep_it_when_saving(self):
        mgr, staff = Client(self.base).login("kmanager"), Client(self.base).login("kisumu")
        day = {**self.DAY, "report_date": "2026-10-15"}
        rid = mgr.req("POST", "/api/records", day)[1]["record"]["id"]
        seen = staff.req("GET", "/api/records/%d" % rid)[1]
        for k in ("input_vat", "vat_payable", "total_tax", "input_vat_at_risk"):
            self.assertNotIn(k, seen)
        self.assertNotIn("invoice_amount", seen["deliveries"][0])
        self.assertEqual(seen["deliveries"][0]["etims_invoice"], "KRAINV-001")
        staff.req("POST", "/api/records", {**seen, "etims_sales": 116000})       # saving back what they saw
        full = mgr.req("GET", "/api/records/%d" % rid)[1]
        self.assertEqual([d["invoice_amount"] for d in full["deliveries"]], [1160000, 232000])
        self.assertEqual(full["input_vat"], 160000)
        self.assertEqual(staff.req("GET", "/api/reports/vat?month=2026-10")[0], 403)

    def test_monthly_vat_summary(self):
        mgr = Client(self.base).login("kmanager")
        mgr.req("POST", "/api/records", {**self.DAY, "etims_sales": 116000})
        mgr.req("POST", "/api/records", {**self.DAY, "report_date": "2026-10-13", "deliveries": []})
        rep = mgr.req("GET", "/api/reports/vat?month=2026-10")[1]
        t = rep["totals"]
        self.assertEqual((t["days"], t["output_vat"], t["input_vat"], t["vat_payable"]), (2, 32000, 160000, -128000))
        self.assertEqual(rep["missing_etims"], [{"date": "2026-10-13", "station": "Moiben Branch"}])
        csv_text = mgr.req("GET", "/api/reports/vat.csv?month=2026-10")[1]
        self.assertIn("VAT payable (KES)", csv_text)
        self.assertIn("Days with no eTIMS sales figure", csv_text)


class BrandingTest(ServerCase):
    def test_company_name_shows_before_sign_in_and_only_admins_set_it(self):
        anon = Client(self.base)
        self.assertEqual(anon.req("GET", "/api/branding")[1], {"company_name": ""})
        staff = Client(self.base).login("kisumu")
        self.assertEqual(staff.req("PUT", "/api/settings", {"company_name": "Hijack Ltd"})[0], 403)
        self.assertEqual(self.admin.req("PUT", "/api/settings", {"company_name": "<script>"})[0], 400)
        self.assertEqual(self.admin.req("PUT", "/api/settings", {"company_name": "x" * 81})[0], 400)
        self.assertEqual(self.admin.req("PUT", "/api/settings", {"company_name": "  Ngeria   Fuels Ltd "})[0], 200)
        self.assertEqual(anon.req("GET", "/api/branding")[1], {"company_name": "Ngeria Fuels Ltd"})
        backups = self.httpd.RequestHandlerClass.backups                       # …and heads the PDF report
        made = backups.create()
        with open(backups.path(made["name"][:-4] + ".pdf"), "rb") as f:
            self.assertIn(b"/Title (Ngeria Fuels Ltd backup report", f.read())


class OneTimeCreditTest(ServerCase):
    """Every credit invoice is owed by someone; unpaid ones are listed and chased when overdue."""

    def setUp(self):
        super().setUp()
        self.httpd.RequestHandlerClass.store.conn.execute("DELETE FROM customers")
        self.httpd.RequestHandlerClass.store.conn.commit()

    def day(self, date, invoices, station="Moiben Branch"):
        return {**SAMPLE, "station": station, "report_date": date, "invoices": invoices}

    def test_invoice_without_an_account_gets_a_one_time_account(self):
        staff = Client(self.base).login("kisumu")
        inv = {"id": 1, "customer": "John Kamau", "phone": "0712 345 678", "carReg": "KDA 123X", "amount": 4000,
               "invoiceNo": "INV-1", "issued_by": "Someone Else"}
        rec = staff.req("POST", "/api/records", self.day("2026-10-15", [inv]))[1]["record"]
        cid = rec["invoices"][0]["customer_id"]
        self.assertEqual(rec["invoices"][0]["issued_by"], "kisumu")              # from the account, not the phone
        john = [c for c in staff.req("GET", "/api/customers")[1]["customers"] if c["id"] == cid][0]
        self.assertEqual((john["name"], john["one_time"], john["balance"]), ("John Kamau", True, 4000))
        # saving the day again (even from a phone that never got the account id) adds no second account
        staff.req("POST", "/api/records", self.day("2026-10-15", [inv]))
        self.assertEqual(len(staff.req("GET", "/api/customers")[1]["customers"]), 1)
        # the same person, same phone, on another day joins the same account
        other = {**inv, "id": 7, "amount": 1000, "invoiceNo": "INV-2"}
        rec2 = staff.req("POST", "/api/records", self.day("2026-10-14", [other]))[1]["record"]
        self.assertEqual(rec2["invoices"][0]["customer_id"], cid)
        unpaid = staff.req("GET", "/api/credit/unpaid")[1]
        self.assertEqual([(i["invoice_no"], i["unpaid"]) for i in unpaid["invoices"]], [("INV-2", 1000), ("INV-1", 4000)])
        # paying later clears the oldest invoice first, then the rest
        staff.req("POST", "/api/customers/%d/payments" % cid, {"amount": 2500, "method": "Cash"})
        self.assertEqual([(i["invoice_no"], i["unpaid"]) for i in staff.req("GET", "/api/credit/unpaid")[1]["invoices"]],
                         [("INV-1", 2500)])
        staff.req("POST", "/api/customers/%d/payments" % cid, {"amount": 2500, "method": "M-Pesa"})
        self.assertEqual(staff.req("GET", "/api/credit/unpaid")[1]["count"], 0)

    def test_overdue_invoices_raise_an_alert_until_paid(self):
        self.admin.req("PUT", "/api/settings", {"credit_overdue_days": 3})
        inv = {"id": 1, "customer": "Ali Hassan", "carReg": "KCB 456T", "amount": 6000, "invoiceNo": "INV-5"}
        rec = self.admin.req("POST", "/api/records", self.day("2026-10-10", [inv]))[1]["record"]   # 5 days ago
        self.admin.req("POST", "/api/records", self.day("2026-10-14", [{**inv, "id": 2, "invoiceNo": "INV-6",
                                                                         "customer": "Fresh Debt"}]))  # 1 day: not yet
        overdue = lambda: [a for a in self.admin.req("GET", "/api/alerts")[1]["alerts"] if a["kind"] == "credit_overdue"]
        alerts = overdue()
        self.assertEqual(len(alerts), 1)
        self.assertIn("Ali Hassan (KCB 456T) owes KES 6,000.00 of invoice INV-5", alerts[0]["message"])
        self.assertIn("5 days unpaid; issued by boss", alerts[0]["message"])
        mgr = Client(self.base).login("kmanager")
        self.assertEqual(len([a for a in mgr.req("GET", "/api/alerts")[1]["alerts"] if a["kind"] == "credit_overdue"]), 1)
        self.admin.req("POST", "/api/records", self.day("2026-10-10", [inv]))       # re-saving the day keeps it
        self.assertEqual(len(overdue()), 1)
        cid = rec["invoices"][0]["customer_id"]
        self.admin.req("POST", "/api/customers/%d/payments" % cid, {"amount": 6000, "method": "Cash"})
        self.assertEqual(overdue(), [])                                             # paid: cleared
        self.admin.req("PUT", "/api/settings", {"credit_overdue_days": 0})          # 0 switches it off
        self.admin.req("POST", "/api/records", self.day("2026-10-09", [{**inv, "id": 3, "customer": "Old One"}]))
        self.assertEqual(overdue(), [])


class CloseAccountTest(ServerCase):
    def test_accounts_close_only_when_settled_and_reopen(self):
        h = self.httpd.RequestHandlerClass
        h.store.conn.execute("DELETE FROM customers"); h.store.conn.commit()
        staff = Client(self.base).login("kisumu")
        cid = self.admin.req("POST", "/api/customers", {"name": "Peter Otieno"})[1]["customer"]["id"]
        inv = {"id": 1, "customer": "Peter Otieno", "customer_id": cid, "amount": 3000}
        staff.req("POST", "/api/records", {**SAMPLE, "station": "Moiben Branch", "report_date": "2026-10-15", "invoices": [inv]})
        self.assertEqual(staff.req("POST", "/api/customers/%d/close" % cid, {})[0], 403)          # admins only
        status, res, _ = self.admin.req("POST", "/api/customers/%d/close" % cid, {})
        self.assertEqual(status, 409)
        self.assertIn("still owes KES 3,000.00", res["error"])
        self.admin.req("POST", "/api/customers/%d/payments" % cid, {"amount": 3000, "method": "Cash"})
        status, res, _ = self.admin.req("POST", "/api/customers/%d/close" % cid, {})
        self.assertEqual((status, res["customer"]["closed"]), (200, True))
        self.assertEqual(staff.req("GET", "/api/customers")[1]["customers"], [])                 # hidden
        self.assertEqual(len(staff.req("GET", "/api/customers?closed=1")[1]["customers"]), 1)
        self.assertEqual(len(staff.req("GET", "/api/customers/%d/statement" % cid)[1]["entries"]), 2)  # history kept
        # no new invoices or payments on it; the day that already has its invoice still saves
        new = {"id": 2, "customer": "Peter Otieno", "customer_id": cid, "amount": 500}
        status, res, _ = staff.req("POST", "/api/records", {**SAMPLE, "station": "Moiben Branch", "report_date": "2026-10-14",
                                                            "invoices": [{"id": 9, "customer": "Someone New", "amount": 100}, new]})
        self.assertEqual(status, 409)
        self.assertIn("closed", res["error"])
        self.assertEqual(len(staff.req("GET", "/api/customers?closed=1")[1]["customers"]), 1)  # nothing half-made
        self.assertEqual(staff.req("POST", "/api/customers/%d/payments" % cid, {"amount": 1})[0], 409)
        self.assertEqual(staff.req("POST", "/api/records", {**SAMPLE, "station": "Moiben Branch",
                                                            "report_date": "2026-10-15", "invoices": [inv]})[0], 200)
        self.assertEqual(self.admin.req("POST", "/api/customers/%d/reopen" % cid, {})[1]["customer"]["closed"], False)
        self.assertEqual(len(staff.req("GET", "/api/customers")[1]["customers"]), 1)


class AttendantPumpsTest(ServerCase):
    """An attendant given pumps has their sales worked out from those pumps, not typed."""

    def test_sales_come_from_their_pumps(self):
        staff = Client(self.base).login("kmanager")                                # managers assign pumps
        day = {"report_date": "2026-10-15", "station": "Moiben Branch", "petrol_price": 200, "diesel_price": 170,
               "pump_p1_open": 1000, "pump_p1_close": 1120, "pump_p1_rtt": 20,          # 100 L sold
               "pump_d1_open": 500, "pump_d1_close": 550,                                # 50 L
               "pump_p2_open": 0, "pump_p2_close": 10,                                   # 10 L
               "invoices": [{"id": 1, "customer": "Ali", "amount": 2500, "attendant": "Brian Otieno"}],
               "attendants": [
                   {"id": 1, "name": "Brian Otieno", "pumps": "D1, p1, x9", "expected": 1, "cash": 20000, "mpesa": 5000, "card": 1000},
                   {"id": 2, "name": "Mary", "pumps": "p2", "expected": 99999, "cash": 1500},
                   {"id": 3, "name": "Typed In", "expected": 700, "cash": 700}]}
        rec = staff.req("POST", "/api/records", day)[1]["record"]
        brian, mary, typed = rec["attendants"]
        self.assertEqual((brian["pumps"], brian["expected"]), ("p1,d1", 100 * 200 + 50 * 170 - 2500))   # 26,000
        self.assertEqual(mary["expected"], 2000)                                   # typed 99,999 ignored
        self.assertEqual(typed["expected"], 700)                                   # no pumps: as typed
        self.assertEqual(rec["attendant_shortage_total"], 500)                     # Mary 2,000 − 1,500
        self.assertEqual(rec["attendant_excess_total"], 0)                         # Brian 20,000+5,000+1,000 = 26,000
        alerts = [a["message"] for a in self.admin.req("GET", "/api/alerts")[1]["alerts"] if a["kind"] == "attendant_shortage"]
        self.assertEqual(alerts, [])                                               # 500 isn't over the 500 limit
        clash = {**day, "attendants": [{"id": 1, "name": "A", "pumps": "p1"}, {"id": 2, "name": "B", "pumps": "p1,d2"}]}
        status, res, _ = staff.req("POST", "/api/records", clash)
        self.assertEqual(status, 400)
        self.assertIn("Pump P1 is given to both A and B", res["error"])


class LatePaymentsTest(ServerCase):
    """Money that arrives after a day was saved updates that day by itself."""

    def test_payments_after_saving_update_the_day(self):
        h = self.httpd.RequestHandlerClass
        h.store.conn.execute("DELETE FROM mpesa_payments"); h.store.conn.commit()
        mgr = Client(self.base).login("kmanager")
        cid = mgr.req("POST", "/api/customers", {"name": "Jane"})[1]["customer"]["id"]
        sales = 29550
        day = {**SAMPLE, "station": "Moiben Branch", "report_date": "2026-10-15",
               "mpesa_amount": 20000, "cash_amount": sales - 20000 + 5000}          # the till already holds Jane's 5,000
        rid = mgr.req("POST", "/api/records", day)[1]["record"]["id"]
        self.assertEqual(mgr.req("GET", "/api/records/%d" % rid)[1]["collection_variance"], -5000)
        mgr.req("POST", "/api/records/%d/approve" % rid, {})                       # even an approved day
        pid = mgr.req("POST", "/api/customers/%d/payments" % cid,
                      {"amount": 5000, "method": "Cash", "paid_on": "2026-10-15"})[1]["payment_id"]
        rec = mgr.req("GET", "/api/records/%d" % rid)[1]
        self.assertEqual((rec["debt_collected"], rec["collection_variance"], bool(rec["approved_at"])), (5000, 0, True))
        hist = self.admin.req("GET", "/api/records/%d/history" % rid)[1]["history"]
        self.assertEqual((hist[-1]["action"], hist[-1]["by"]), ("payments", "system"))
        self.admin.req("POST", "/api/payments/%d/void" % pid, {})
        self.assertEqual(mgr.req("GET", "/api/records/%d" % rid)[1]["collection_variance"], -5000)
        # Safaricom reports a till payment after the day was saved: the M-Pesa check runs then
        self.admin.req("PUT", "/api/stations/Moiben%20Branch/mpesa", {"shortcode": "5123456"})
        Client(self.base).req("POST", "/api/c2b/%s/confirm" % h.mpesa.callback_secret(), {
            "TransID": "LATE1", "TransTime": "20261015200000", "TransAmount": "18000", "BusinessShortCode": "5123456"})
        rec = mgr.req("GET", "/api/records/%d" % rid)[1]
        self.assertEqual((rec["mpesa_received"], rec["mpesa_received_count"]), (18000, 1))
        kinds = [a["kind"] for a in self.admin.req("GET", "/api/alerts")[1]["alerts"]]
        self.assertIn("mpesa_mismatch", kinds)                                     # typed 20,000 vs 18,000
        h.store.conn.execute("UPDATE stations SET mpesa_shortcode = NULL"); h.store.conn.commit()


class PumpRosterTest(ServerCase):
    """Managers and admins decide who works which pump; staff can't change it."""

    def setUp(self):
        super().setUp()
        self.httpd.RequestHandlerClass.store.set_roster("Moiben Branch", {}, "t")

    DAY = {"report_date": "2026-10-15", "station": "Moiben Branch", "petrol_price": 200, "diesel_price": 170,
           "pump_p1_open": 0, "pump_p1_close": 100, "pump_p2_open": 0, "pump_p2_close": 10,
           "pump_d1_open": 0, "pump_d1_close": 50}

    def test_staff_follow_the_managers_assignments(self):
        staff, mgr = Client(self.base).login("kisumu"), Client(self.base).login("kmanager")
        roster = {"p1": "Brian Otieno", "d1": "brian otieno", "p2": "Mary"}
        self.assertEqual(staff.req("PUT", "/api/roster", {"assignments": roster})[0], 403)
        self.assertEqual(mgr.req("PUT", "/api/roster", {"station": "Ngeria Branch", "assignments": roster})[0], 403)
        self.assertEqual(mgr.req("PUT", "/api/roster", {"assignments": {"x9": "A"}})[0], 400)
        res = mgr.req("PUT", "/api/roster", {"assignments": roster})[1]
        self.assertEqual((res["assignments"], res["set_by"]), (roster, "kmanager"))
        got = staff.req("GET", "/api/roster")[1]
        self.assertEqual(got["assignments"], roster)
        # Staff try to take Mary's pump and leave her off the day
        day = {**self.DAY, "attendants": [{"id": 1, "name": "Brian Otieno", "pumps": "p1,p2,d1,d2",
                                           "cash": 28500, "mpesa": 0}]}
        rec = staff.req("POST", "/api/records", day)[1]["record"]
        brian, mary = rec["attendants"]
        self.assertEqual((brian["pumps"], brian["expected"]), ("p1,d1", 100 * 200 + 50 * 170))
        self.assertEqual((mary["name"], mary["pumps"], mary["expected"], mary["cash"]), ("Mary", "p2", 2000, 0))
        self.assertEqual(rec["attendant_shortage_total"], 2000)                     # Mary's money is missing
        self.assertEqual(rec["pump_assignments"], roster)
        # A changed list doesn't rewrite a day already saved…
        mgr.req("PUT", "/api/roster", {"assignments": {"p1": "Mary", "p2": "Mary", "d1": "Mary"}})
        rec = staff.req("POST", "/api/records", day)[1]["record"]
        self.assertEqual([(a["name"], a["pumps"]) for a in rec["attendants"]], [("Brian Otieno", "p1,d1"), ("Mary", "p2")])
        # …but the manager can correct that day
        fix = {**day, "attendants": [{"id": 1, "name": "Brian Otieno", "pumps": "p1"},
                                     {"id": 2, "name": "Mary", "pumps": "p2,d1"}]}
        rec = mgr.req("POST", "/api/records", fix)[1]["record"]
        self.assertEqual(rec["pump_assignments"], {"p1": "Brian Otieno", "p2": "Mary", "d1": "Mary"})
        # and a new day starts from the current list
        rec = staff.req("POST", "/api/records", {**day, "report_date": "2026-10-14"})[1]["record"]
        self.assertEqual({a["name"]: a["pumps"] for a in rec["attendants"]}, {"Brian Otieno": "", "Mary": "p1,p2,d1"})
        # renaming the branch carries the list with it
        self.admin.req("PUT", "/api/stations/Moiben%20Branch", {"name": "Moiben Town Branch"})
        self.assertEqual(self.admin.req("GET", "/api/roster?station=Moiben%20Town%20Branch")[1]["assignments"]["p1"], "Mary")
        self.admin.req("PUT", "/api/stations/Moiben%20Town%20Branch", {"name": "Moiben Branch"})


class MultiCompanyTest(ServerCase):
    """Each company has its own private data; people pick theirs with the company code."""

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        h = cls.httpd.RequestHandlerClass
        company = h.registry.create("acme-fuels", "Acme Fuels", "test")
        cls.acme = h.tenants.get(company)
        cls.acme.store.add_station("Acme Main", "test")
        cls.acme.auth.create("boss", "acme-password-1", "admin")          # same username as the home company's
        cls.acme.auth.create("acmestaff", PASSWORD, "staff", "Acme Main")

    def acme_login(self, username="boss", password="acme-password-1", company="ACME-fuels"):
        c = Client(self.base)
        status, body, _ = c.req("POST", "/api/login", {"company": company, "username": username, "password": password})
        return c, status, body

    def test_companies_see_only_their_own_data(self):
        acme, status, body = self.acme_login()
        self.assertEqual((status, body["company"]["code"], body["company"]["home"]), (200, "acme-fuels", False))
        self.assertEqual(acme.req("GET", "/api/me")[1]["company"]["code"], "acme-fuels")
        self.assertEqual(acme.req("GET", "/api/stations")[1]["stations"], ["Acme Main"])
        self.assertEqual(self.admin.req("GET", "/api/me")[1]["company"]["home"], True)
        self.assertNotIn("Acme Main", self.admin.req("GET", "/api/stations")[1]["stations"])
        # A day saved by Acme stays in Acme's database
        status, res, _ = acme.req("POST", "/api/records", {**SAMPLE, "station": "Acme Main"})
        self.assertEqual(status, 201, res)
        self.assertEqual(len(acme.req("GET", "/api/records")[1]["records"]), 1)
        self.assertEqual(self.admin.req("GET", "/api/records")[1]["records"], [])
        self.assertEqual(acme.req("POST", "/api/records", SAMPLE)[0], 400)            # the home company's branch
        # Users are separate too
        self.assertEqual(sorted(u["username"] for u in acme.req("GET", "/api/users")[1]["users"]), ["acmestaff", "boss"])
        self.assertEqual(self.acme_login(password=PASSWORD)[1], 401)                     # home boss's password
        self.assertEqual(self.acme_login("kisumu", PASSWORD)[1], 401)                    # a home user
        self.assertEqual(self.acme_login(company="nope-fuels")[2]["error"],
                         "Unknown company code — check it with your administrator")
        # The company's name follows its name in the app
        acme.req("PUT", "/api/settings", {"company_name": "Acme Fuels Ltd"})
        self.assertEqual(self.httpd.RequestHandlerClass.registry.by_code("acme-fuels")["name"], "Acme Fuels Ltd")
        anon = Client(self.base)
        self.assertEqual(anon.req("GET", "/api/branding?company=acme-fuels")[1], {"company_name": "Acme Fuels Ltd", "found": True})
        self.assertEqual(anon.req("GET", "/api/branding?company=zzz-zz")[1], {"company_name": "", "found": False})
        self.assertEqual(anon.req("GET", "/api/branding")[1], {"company_name": ""})

    def test_session_cookies_name_their_company(self):
        h = self.httpd.RequestHandlerClass
        acme, _, _ = self.acme_login()
        cookie = next(c for c in acme.opener.handlers if hasattr(c, "cookiejar")).cookiejar
        value = next(c.value for c in cookie if c.name == "pk_session")
        self.assertTrue(value.startswith("acme-fuels."))

        def me(cookie_value):
            conn = http.client.HTTPConnection("127.0.0.1", self.port)
            conn.request("GET", "/api/me", headers={"Cookie": "pk_session=" + cookie_value})
            resp = conn.getresponse()
            body = json.loads(resp.read())
            conn.close()
            return resp.status, body

        self.assertEqual(me(value)[1]["user"]["username"], "boss")
        token = value.split(".", 1)[1]
        self.assertEqual(me("main." + token)[0], 401)             # Acme's sign-in can't open the home company
        self.assertEqual(me(token)[0], 401)                       # …nor without its code
        home_token, _ = h.auth.login("boss", PASSWORD, "127.0.0.1")
        self.assertEqual(me(home_token)[1]["company"]["home"], True)   # sign-ins from before companies still work
        self.assertEqual(me("acme-fuels." + home_token)[0], 401)
        acme.req("POST", "/api/logout")
        self.assertEqual(me(value)[0], 401)

    def test_password_reset_and_mpesa_go_to_the_right_company(self):
        h = self.httpd.RequestHandlerClass
        real = h.mailer
        h.mailer = FakeMailer()
        try:
            self.acme.auth.set_contact(self.acme.auth.find("acmestaff")["id"], "staff@acme.example", None)
            anon = Client(self.base)
            anon.req("POST", "/api/password/forgot", {"company": "acme-fuels", "username": "acmestaff"})
            self.assertEqual(h.mailer.sent[-1][0], ["staff@acme.example"])
            code = re.search(r"\b(\d{6})\b", h.mailer.sent[-1][2]).group(1)
            status, _, _ = anon.req("POST", "/api/password/reset", {"company": "acme-fuels", "username": "acmestaff",
                                                                     "code": code, "new_password": "brand-new-pass-1"})
            self.assertEqual(status, 200)
            self.assertEqual(self.acme_login("acmestaff", "brand-new-pass-1")[1], 200)
        finally:
            h.mailer = real
        # Safaricom reports Acme's till payments to Acme's own address
        acme, _, _ = self.acme_login()
        acme.req("PUT", "/api/stations/Acme%20Main/mpesa", {"shortcode": "7654321", "type": "till"})
        secret = self.acme.mpesa.callback_secret()
        self.assertNotEqual(secret, h.mpesa.callback_secret())
        pay = {"TransID": "AC1", "TransTime": "20261014093015", "TransAmount": "700", "BusinessShortCode": "7654321"}
        self.assertEqual(Client(self.base).req("POST", "/api/c2b/%s/confirm" % secret, pay)[0], 404)   # not the home one
        self.assertEqual(Client(self.base).req("POST", "/api/c2b/acme-fuels/%s/confirm" % h.mpesa.callback_secret(), pay)[0], 404)
        self.assertEqual(Client(self.base).req("POST", "/api/c2b/acme-fuels/%s/confirm" % secret, pay)[1]["ResultCode"], 0)
        self.assertEqual(acme.req("GET", "/api/mpesa/payments?station=Acme%20Main&date=2026-10-14")[1]["total"], 700)
        self.assertEqual(h.store.conn.execute("SELECT COUNT(*) FROM mpesa_payments WHERE trans_id = 'AC1'").fetchone()[0], 0)

    def test_each_company_is_backed_up_into_its_own_folder(self):
        h = self.httpd.RequestHandlerClass
        server.run_company_jobs(h.tenants, overdue=True)
        self.assertTrue(self.acme.backups.list())
        self.assertNotEqual(self.acme.backups.folder, h.backups.folder)
        self.assertTrue(self.acme.backups.folder.startswith(h.registry.data_root))


class SignupTest(ServerCase):
    """A new company signs up on the website, gets a free trial, and is read-only once it lapses."""

    SIGNUP = {"company_name": "Baraka Petroleum Ltd", "branch": "Eldoret Town", "full_name": "Grace Baraka",
              "phone": "0712 345 678", "email": "grace@baraka.example", "username": "grace",
              "password": "Baraka-Fuel-2026"}

    def setUp(self):
        super().setUp()
        h = self.httpd.RequestHandlerClass
        for c in h.registry.all():
            if not c["home"]:
                h.tenants.discard(c)
        h.registry.set_plan({"signups_open": True, "price_per_branch": 3000, "trial_days": 30, "grace_days": 7,
                             "billing_shortcode": "", "billing_type": "paybill", "sales_phone": ""})

    def signup(self, **changes):
        c = Client(self.base)
        status, body, _ = c.req("POST", "/api/signup", {**self.SIGNUP, **changes})
        return c, status, body

    def test_signing_up_makes_a_company_on_a_free_trial(self):
        anon = Client(self.base)
        status, page, _ = anon.req("GET", "/welcome")                                   # the website page
        self.assertEqual(status, 200)
        self.assertIn("Start your free trial", page)
        self.assertEqual(anon.req("GET", "/api/plan")[1],
                         {"price_per_branch": 3000, "trial_days": 30, "annual_months": 10, "signups_open": True,
                          "sales_phone": ""})
        self.assertEqual(self.signup(email="")[1], 400)                                # email is needed
        self.assertEqual(self.signup(password="password")[1], 400)
        self.assertEqual(self.signup(code="admin")[1], 400)                            # reserved
        self.assertEqual(self.signup(website="http://spam")[1], 400)                   # the robot trap
        self.assertEqual(len(self.httpd.RequestHandlerClass.registry.all()), 1)        # nothing half made
        c, status, body = self.signup()
        self.assertEqual(status, 201, body)
        self.assertEqual(body["company"], {"code": "baraka-petroleum", "name": "Baraka Petroleum Ltd", "home": False})
        sub = body["subscription"]
        self.assertEqual((sub["status"], sub["days_left"], sub["ends"], sub["monthly"]), ("trial", 30, "2026-11-14", 3000))
        me = c.req("GET", "/api/me")[1]
        self.assertEqual((me["user"]["username"], me["user"]["role"], me["user"]["phone"]), ("grace", "admin", "+254712345678"))
        self.assertEqual(c.req("GET", "/api/stations")[1]["stations"], ["Eldoret Town"])
        self.assertEqual(c.req("GET", "/api/settings")[1]["settings"]["backup_emails"], "grace@baraka.example")
        self.assertEqual(self.signup()[1], 409)                                        # code taken
        # Signing in again later needs the company code
        again = Client(self.base)
        self.assertEqual(again.req("POST", "/api/login", {"username": "grace", "password": "Baraka-Fuel-2026"})[0], 401)
        self.assertEqual(again.req("POST", "/api/login", {"company": "baraka-petroleum", "username": "grace",
                                                         "password": "Baraka-Fuel-2026"})[0], 200)
        # A second branch doubles the monthly amount
        c.req("POST", "/api/stations", {"name": "Iten Road"})
        self.assertEqual(c.req("GET", "/api/subscription")[1]["subscription"]["monthly"], 6000)

    def test_sign_ups_can_be_closed_and_are_limited_per_connection(self):
        h = self.httpd.RequestHandlerClass
        h.registry.set_plan({"signups_open": False, "sales_phone": "0700 000 000"})
        self.assertIn("0700 000 000", self.signup()[2]["error"])
        h.registry.set_plan({"signups_open": True})
        for i in range(3):
            self.assertEqual(self.signup(company_name="Co %d Fuels" % i, code="co-%d" % i)[1], 201)
        self.assertEqual(self.signup(company_name="Co 9 Fuels", code="co-9")[1], 429)

    def test_a_lapsed_company_is_read_only_until_it_pays(self):
        h = self.httpd.RequestHandlerClass
        h.registry.set_plan({"billing_shortcode": "400200"})
        c, _, body = self.signup()
        company = h.registry.by_code("baraka-petroleum")
        day = {**SAMPLE, "station": "Eldoret Town"}
        self.assertEqual(c.req("POST", "/api/records", day)[0], 201)
        # Trial over 3 days ago: still works (grace days), with the status saying so
        h.registry.update(company["id"], trial_ends="2026-10-12")
        sub = c.req("GET", "/api/subscription")[1]["subscription"]
        self.assertEqual((sub["status"], sub["days_left"], sub["grace_until"], sub["read_only"]),
                         ("overdue", -3, "2026-10-19", False))
        self.assertEqual(c.req("POST", "/api/records", day)[0], 200)
        # Past the grace days: read-only
        h.registry.update(company["id"], trial_ends="2026-10-01")
        status, res, _ = c.req("POST", "/api/records", day)
        self.assertEqual(status, 402)
        self.assertIn("paybill 400200, account baraka-petroleum", res["error"])
        self.assertEqual(c.req("GET", "/api/records")[0], 200)                         # still readable
        self.assertEqual(c.req("POST", "/api/backups")[0], 201)                        # and can take its data
        self.assertEqual(c.req("POST", "/api/me/contact", {"email": "g@baraka.example", "phone": ""})[0], 200)
        staff_view = c.req("GET", "/api/subscription")[1]["subscription"]
        self.assertEqual(staff_view["status"], "locked")
        # Paid: works again
        h.registry.update(company["id"], paid_until="2026-11-30")
        self.assertEqual(c.req("POST", "/api/records", day)[0], 200)
        self.assertEqual(c.req("GET", "/api/subscription")[1]["subscription"]["status"], "active")
        # Paused by the owner
        h.registry.update(company["id"], suspended_at="2026-10-15T00:00:00Z")
        self.assertIn("paused", c.req("POST", "/api/records", day)[1]["error"])
        # The home company is never limited
        self.assertEqual(self.admin.req("GET", "/api/subscription")[1]["subscription"]["status"], "free")
        self.assertEqual(self.admin.req("POST", "/api/records", SAMPLE)[0], 201)


class BillingCase(ServerCase):
    """A customer company on its trial, the paybill set, and email and SMS caught."""

    def setUp(self):
        super().setUp()
        h = self.httpd.RequestHandlerClass
        for c in h.registry.all():
            if not c["home"]:
                h.tenants.discard(c)
        h.registry.conn.execute("DELETE FROM billing_payments")
        h.registry.conn.execute("DELETE FROM kv WHERE key LIKE 'reminder:%'")
        h.registry.conn.commit()
        h.registry.set_plan({"signups_open": True, "price_per_branch": 3000, "trial_days": 30, "grace_days": 7,
                             "annual_months": 10, "billing_shortcode": "400200", "billing_type": "paybill",
                             "owner_emails": "owner@petrokenya.example", "sales_phone": ""})
        self.real = (h.mailer, h.sms)
        h.mailer, h.sms = FakeMailer(), FakeSms()
        self.c = Client(self.base)
        self.c.req("POST", "/api/signup", {**SignupTest.SIGNUP})               # trial ends 2026-11-14
        self.company = h.registry.by_code("baraka-petroleum")

    def tearDown(self):
        h = self.httpd.RequestHandlerClass
        h.mailer, h.sms = self.real

    def pay(self, trans_id, amount, ref="baraka-petroleum", phone="2547 ***** 678", secret=None):
        h = self.httpd.RequestHandlerClass
        body = {"TransactionType": "Pay Bill", "TransID": trans_id, "TransTime": "20261015101500",
                "TransAmount": str(amount), "BusinessShortCode": "400200", "BillRefNumber": ref, "MSISDN": phone,
                "FirstName": "GRACE", "LastName": "BARAKA"}
        return Client(self.base).req("POST", "/api/billing/c2b/%s/confirm" % (secret or server.billing_secret(h.registry)), body)



class BillingTest(BillingCase):
    """Subscription payments to the service's paybill add paid time, with receipts and reminders."""

    def test_a_payment_adds_time_from_the_end_of_the_trial(self):
        h = self.httpd.RequestHandlerClass
        self.assertEqual(self.pay("QA1", 3000, secret="y" * 32)[0], 404)
        self.assertEqual(self.pay("QA1", 3000)[1]["ResultCode"], 0)
        self.assertEqual(self.pay("QA1", 3000)[1]["ResultCode"], 0)                  # repeat: counted once
        sub = self.c.req("GET", "/api/subscription")[1]["subscription"]
        self.assertEqual((sub["paid_until"], sub["ends"], sub["status"]), ("2026-12-14", "2026-12-14", "active"))
        self.assertEqual([(p["trans_id"], p["amount"], p["days_added"]) for p in sub["payments"]], [("QA1", 3000, 30)])
        # Told: the company and the owner
        subjects = [m[1] for m in h.mailer.sent]
        self.assertIn("Dashaj Kenya: payment received — thank you", subjects)
        self.assertIn("Dashaj Kenya: Baraka Petroleum Ltd paid KES 3,000", subjects)
        # A year's price buys a year; the account number can be typed in capitals with spaces
        self.pay("QA2", 30000, ref=" BARAKA-PETROLEUM ")
        self.assertEqual(h.registry.by_code("baraka-petroleum")["paid_until"], "2027-12-14")
        # The receipt
        pid = sub["payments"][0]["id"]
        r = self.c.opener.open(self.base + "/api/subscription/receipts/%d.pdf" % pid)
        self.assertTrue(r.read().startswith(b"%PDF"))
        self.assertEqual(self.admin.req("GET", "/api/subscription/receipts/%d.pdf" % pid)[0], 404)  # not the home's

    def test_a_lapsed_company_pays_and_opens_again(self):
        h = self.httpd.RequestHandlerClass
        h.registry.update(self.company["id"], trial_ends="2026-09-01")               # long past the grace days
        self.assertEqual(self.c.req("POST", "/api/stations", {"name": "Iten Road"})[0], 402)
        self.pay("QB1", 1500)                                                        # half a month
        self.assertEqual(h.registry.by_code("baraka-petroleum")["paid_until"], "2026-10-29")   # from today
        self.assertEqual(self.c.req("POST", "/api/stations", {"name": "Iten Road"})[0], 201)

    def test_unmatched_payments_wait_for_the_owner(self):
        h = self.httpd.RequestHandlerClass
        self.pay("QC1", 3000, ref="wrong-code")
        self.assertEqual(h.registry.by_code("baraka-petroleum")["paid_until"], None)
        waiting = h.registry.payments(unmatched=True)
        self.assertEqual([(p["trans_id"], p["bill_ref"]) for p in waiting], [("QC1", "wrong-code")])
        self.assertEqual(h.mailer.sent[-1][1], "Dashaj Kenya: payment to match — KES 3,000")
        # A full phone number that is the company's contact number matches (Safaricom often hides it)
        self.pay("QC2", 3000, ref="", phone="254712345678")
        self.assertEqual(h.registry.by_code("baraka-petroleum")["paid_until"], "2026-12-14")
        # The owner assigns the first one
        pay = h.registry.apply_payment(h.registry.by_code("baraka-petroleum"), 3000, 1, server.today(), "mpesa",
                                       "boss", payment_id=waiting[0]["id"])
        self.assertEqual(pay["paid_until_after"], "2027-01-13")
        self.assertEqual(h.registry.payments(unmatched=True), [])

    def test_reminders_go_once_before_and_after_the_end(self):
        h = self.httpd.RequestHandlerClass
        send = lambda day: server.send_reminders(h.tenants, h.mailer, h.sms, day)
        self.assertEqual(send("2026-11-01"), [])
        self.assertEqual(send("2026-11-07"), [("baraka-petroleum", "before-7")])
        self.assertEqual(send("2026-11-07"), [])                                    # once
        self.assertEqual(h.mailer.sent[-1][0], ["grace@baraka.example"])
        self.assertIn("paybill 400200, account number baraka-petroleum", h.mailer.sent[-1][2])
        self.assertEqual(send("2026-11-13"), [("baraka-petroleum", "before-1")])
        self.assertEqual(send("2026-11-15"), [("baraka-petroleum", "ended")])
        self.assertEqual(send("2026-11-22"), [("baraka-petroleum", "locked")])
        self.assertIn("read-only", h.mailer.sent[-1][2])
        self.assertTrue(h.sms.sent)                                                  # the last ones by SMS too

    def test_the_home_backup_holds_the_list_of_companies(self):
        h = self.httpd.RequestHandlerClass
        made = h.backups.create()
        import zipfile
        with zipfile.ZipFile(os.path.join(h.backups.folder, made["name"])) as z:
            self.assertIn("platform.sqlite3", z.namelist())


class OwnerTest(BillingCase):
    """The owner dashboard: only the home company's admins; they run every customer's subscription."""

    def test_only_the_owner_gets_in(self):
        self.assertEqual(self.admin.req("GET", "/api/owner/overview")[0], 200)
        self.assertTrue(self.admin.req("GET", "/api/me")[1]["user"]["owner"])
        self.assertEqual(Client(self.base).login("kmanager").req("GET", "/api/owner/overview")[0], 403)
        self.assertEqual(self.c.req("GET", "/api/owner/overview")[0], 403)          # a customer's admin
        self.assertFalse(self.c.req("GET", "/api/me")[1]["user"]["owner"])
        os.environ["PK_OWNERS"] = "someone-else"
        try:
            self.assertEqual(self.admin.req("GET", "/api/owner/overview")[0], 403)
        finally:
            del os.environ["PK_OWNERS"]

    def test_the_owner_runs_customers_subscriptions(self):
        h = self.httpd.RequestHandlerClass
        cid = self.company["id"]
        ov = self.admin.req("GET", "/api/owner/overview")[1]
        self.assertEqual((ov["totals"]["customers"], ov["totals"]["trial"], ov["totals"]["trial_monthly"]), (1, 1, 3000))
        row = next(r for r in ov["companies"] if r["code"] == "baraka-petroleum")
        self.assertEqual((row["branches"], row["users"], row["subscription"]["status"]), (["Eldoret Town"], 1, "trial"))
        # A cash payment, recorded by the owner
        status, res, _ = self.admin.req("POST", "/api/owner/companies/%d/payments" % cid,
                                        {"amount": 6000, "method": "cash", "reference": "Paid at the office"})
        self.assertEqual((status, res["payment"]["days_added"], res["payment"]["paid_until_after"]), (201, 60, "2027-01-13"))
        ov = self.admin.req("GET", "/api/owner/overview")[1]
        self.assertEqual((ov["totals"]["active"], ov["totals"]["monthly_income"], ov["totals"]["received_total"]),
                         (1, 3000, 6000))
        r = self.admin.opener.open(self.base + "/api/owner/payments/%d/receipt.pdf" % res["payment"]["id"])
        self.assertTrue(r.read().startswith(b"%PDF"))
        # Its own price, a longer trial, then paused and resumed
        self.admin.req("PUT", "/api/owner/companies/%d" % cid, {"price_per_branch": 2500, "notes": "Pilot"})
        self.assertEqual(self.c.req("GET", "/api/subscription")[1]["subscription"]["monthly"], 2500)
        got = self.admin.req("PUT", "/api/owner/companies/%d" % cid, {"extend_trial_days": 14})[1]["company"]
        self.assertEqual(got["trial_ends"], "2026-11-28")
        self.admin.req("PUT", "/api/owner/companies/%d" % cid, {"suspended": True, "suspended_reason": "Asked to stop"})
        self.assertEqual(self.c.req("POST", "/api/stations", {"name": "Iten Road"})[0], 402)
        self.admin.req("PUT", "/api/owner/companies/%d" % cid, {"suspended": False})
        self.assertEqual(self.c.req("POST", "/api/stations", {"name": "Iten Road"})[0], 201)
        self.assertEqual(self.admin.req("PUT", "/api/owner/companies/%d" % h.registry.home()["id"], {"free": 0})[0], 400)
        # An unmatched M-Pesa payment, given to the right company
        self.pay("QD1", 5000, ref="BARAKA")
        pid = self.admin.req("GET", "/api/owner/overview")[1]["unmatched"][0]["id"]
        res = self.admin.req("POST", "/api/owner/payments/%d/assign" % pid, {"company_id": cid})[1]
        self.assertEqual(res["payment"]["company_id"], cid)
        self.assertEqual(self.admin.req("POST", "/api/owner/payments/%d/assign" % pid, {"company_id": cid})[0], 409)
        # The plan
        plan = self.admin.req("PUT", "/api/owner/plan", {"price_per_branch": 3500, "trial_days": 14})[1]["plan"]
        self.assertEqual((plan["price_per_branch"], plan["trial_days"]), (3500, 14))
        self.assertEqual(self.admin.req("PUT", "/api/owner/plan", {"billing_shortcode": "12"})[0], 400)
        self.assertEqual(self.admin.req("POST", "/api/owner/billing/register")[0], 400)   # not https here

    def test_the_owner_can_add_a_company_for_a_pilot(self):
        body = {**SignupTest.SIGNUP, "company_name": "Pilot Fuels", "code": "pilot-fuels", "username": "pilot",
                "trial_days": 60, "free": True}
        status, res, _ = self.admin.req("POST", "/api/owner/companies", body)
        self.assertEqual((status, res["company"]["subscription"]["status"], res["company"]["trial_ends"]),
                         (201, "free", "2026-12-14"))
        c = Client(self.base)
        self.assertEqual(c.req("POST", "/api/login", {"company": "pilot-fuels", "username": "pilot",
                                                     "password": SignupTest.SIGNUP["password"]})[0], 200)
        self.assertEqual(self.admin.req("POST", "/api/owner/companies", body)[0], 409)
