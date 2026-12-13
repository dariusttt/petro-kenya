"""Importing the sales report from a station's eTIMS system (Excel or CSV)."""

import base64
import io
import os
import sys
import unittest
import zipfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import etims  # noqa: E402
from test_server import SAMPLE, Client, ServerCase  # noqa: E402

STATIONS = ["Ngeria Branch", "Himaki Branch", "Moiben Branch"]

# A typical export: a title, the business name and period above the headings, a branch column,
# a cancelled invoice, a credit note, a totals row, and a branch the company doesn't have
REPORT = b"""Kimutai Petroleum Ltd
eTIMS sales report 13/10/2026 - 14/10/2026

Invoice No,Date,Branch,Product,Qty (L),Unit Price,Tax Amount,Total Amount,Status
INV001,13/10/2026 08:12,Ngeria,PMS,100,189.50,"2,613.79","18,950.00",Paid
INV002,14/10/2026 09:30,Ngeria,AGO,50,172.00,"1,186.21","8,600.00",Paid
INV003,14/10/2026 10:00,Ngeria,Super Petrol,100,189.50,"2,613.79","18,950.00",Paid
INV004,14/10/2026 11:00,Ngeria,PMS,5,189.50,130.69,947.50,Cancelled
CN001,14/10/2026 12:00,Ngeria,PMS,10,189.50,261.38,"1,895.00",Credit Note
INV005,14/10/2026 13:00,Moiben Branch,Diesel,20,172,474.48,"3,440.00",Paid
INV006,14/10/2026 13:30,Kisumu,PMS,2,189.5,52.28,379,Paid
INV007,16/10/2026 08:00,Ngeria,PMS,1,189.5,26.14,189.5,Paid
,,,,,,,TOTAL,"48,861.00"
"""


def xlsx(rows):
    """A minimal Excel workbook: text in shared strings, numbers as numbers."""
    strings, sheet_rows = [], []
    for r, row in enumerate(rows, 1):
        cells = []
        for c, value in enumerate(row):
            ref = "%s%d" % (chr(65 + c), r)
            if isinstance(value, (int, float)):
                cells.append('<c r="%s"><v>%s</v></c>' % (ref, value))
            else:
                strings.append(value)
                cells.append('<c r="%s" t="s"><v>%d</v></c>' % (ref, len(strings) - 1))
        sheet_rows.append('<row r="%d">%s</row>' % (r, "".join(cells)))
    ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
    rel_ns = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        z.writestr("[Content_Types].xml", "<Types/>")
        z.writestr("xl/workbook.xml", '<workbook %s %s><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/>'
                   '</sheets></workbook>' % (ns, rel_ns))
        z.writestr("xl/_rels/workbook.xml.rels",
                   '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   '<Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>')
        z.writestr("xl/sharedStrings.xml", "<sst %s>%s</sst>" % (ns, "".join(
            "<si><t>%s</t></si>" % s.replace("&", "&amp;").replace("<", "&lt;") for s in strings)))
        z.writestr("xl/worksheets/sheet1.xml", "<worksheet %s><sheetData>%s</sheetData></worksheet>"
                   % (ns, "".join(sheet_rows)))
    return out.getvalue()


class ReadingReportsTest(unittest.TestCase):
    def test_a_typical_csv_export(self):
        rep = etims.read_report("sales.csv", REPORT, STATIONS, "2026-10-15")
        self.assertIsNone(rep["error"])
        self.assertEqual(rep["header_row"], 2)
        self.assertEqual(rep["mapping"], {"date": 1, "amount": 7, "litres": 4, "product": 3, "branch": 2,
                                          "invoice": 0})
        days = {(d["station"], d["date"]): d for d in rep["days"]}
        self.assertEqual(sorted(days), [("Moiben Branch", "2026-10-14"), ("Ngeria Branch", "2026-10-13"),
                                        ("Ngeria Branch", "2026-10-14")])
        ngeria = days[("Ngeria Branch", "2026-10-14")]
        # Two sales less the credit note; the cancelled invoice isn't counted
        self.assertEqual(ngeria["amount"], 8600 + 18950 - 1895)
        self.assertEqual(ngeria["invoices"], 3)
        self.assertEqual(ngeria["litres"], 50 + 100 - 10)
        self.assertEqual(ngeria["fuel_litres"], {"diesel": 50, "petrol": 90})
        self.assertEqual(rep["left_out"], {"totals": 1, "cancelled": 1, "future": 1, "branch": 1})
        self.assertEqual(rep["unknown_branches"], {"Kisumu": 1})

    def test_etims_style_headings_semicolons_and_compact_dates(self):
        data = b"invcNo;salesDt;itemNm;qty;prc;taxAmt;totAmt\n1;20261013;Super Petrol;10;180;248;1800\n" \
               b"2;20261013;Diesel;5;170;117;850\n3;20261014;Kerosene;2;150;41;300\n"
        rep = etims.read_report("x.csv", data, ["Ngeria Branch"], "2026-10-15")
        self.assertEqual(rep["mapping"], {"date": 1, "amount": 6, "litres": 3, "product": 2, "branch": None,
                                          "invoice": 0})
        self.assertEqual([(d["date"], d["amount"], d["fuel_litres"]) for d in rep["days"]],
                         [("2026-10-13", 2650, {"petrol": 10, "diesel": 5}), ("2026-10-14", 300, {"kero": 2})])

    def test_month_first_dates_are_recognised(self):
        rep = etims.read_report("x.csv", b"Date,Amount\n10/13/2026,100\n10/02/2026,50\n", ["A"], "2026-10-15")
        self.assertEqual([d["date"] for d in rep["days"]], ["2026-10-02", "2026-10-13"])
        rep = etims.read_report("x.csv", b"Date,Amount\n13/10/2026,100\n02/10/2026,50\n", ["A"], "2026-10-15")
        self.assertEqual([d["date"] for d in rep["days"]], ["2026-10-02", "2026-10-13"])

    def test_an_excel_workbook(self):
        data = xlsx([["Daily sales summary"], [],
                     ["Date", "Station", "Fuel", "Litres", "Amount (KES)"],
                     [46308, "Ngeria Branch", "PMS", 100, 18950],      # 46308 is 13 Oct 2026
                     [46308, "Ngeria Branch", "AGO", 50, 8600],
                     ["14 Oct 2026", "Ngeria Branch", "PMS", 10, 1895.5],
                     ["Grand total", "", "", 160, 29445.5]])
        rep = etims.read_report("sales.xlsx", data, STATIONS, "2026-10-15")
        self.assertEqual([(d["date"], d["amount"], d["litres"]) for d in rep["days"]],
                         [("2026-10-13", 27550, 150), ("2026-10-14", 1895.5, 10)])

    def test_files_that_cant_be_read_say_what_to_do(self):
        for data, words in [(b"%PDF-1.4 ...", "PDF"), (b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 50, ".xls"),
                            (b"", "empty"), (b"PK\x03\x04broken", "Excel")]:
            with self.assertRaises(etims.FileError) as e:
                etims.read_report("f", data, STATIONS, "2026-10-15")
            self.assertIn(words, str(e.exception))
        rep = etims.read_report("x.csv", b"Name,Phone\nA,1\n", STATIONS, "2026-10-15")
        self.assertIn("Choose the Date and Amount columns", rep["error"])
        rep = etims.read_report("x.csv", b"Date,Amount\n13/10/2026,5\n", STATIONS, "2026-10-15")
        self.assertIn("choose the branch", rep["error"])

    def test_branch_names_are_matched_loosely_but_never_guessed(self):
        self.assertEqual(etims.match_branch("NGERIA", STATIONS), "Ngeria Branch")
        self.assertEqual(etims.match_branch("Ngeria Petrol Station", STATIONS), "Ngeria Branch")
        self.assertIsNone(etims.match_branch("Kisumu", STATIONS))
        self.assertIsNone(etims.match_branch("Branch", STATIONS))
        self.assertIsNone(etims.match_branch("Eldoret", ["Eldoret Town", "Eldoret West"]))

    def test_amounts_in_kenyan_formats(self):
        for text, value in [("KES 1,234.50", 1234.5), ("Ksh.900", 900), ("(250.00)", -250), ("1 500", 1500),
                            ("300/=", 300), ("75-", -75), ("abc", None), ("", None)]:
            self.assertEqual(etims.parse_amount(text), value, text)


class ImportingTest(ServerCase):
    def setUp(self):
        super().setUp()
        conn = self.httpd.RequestHandlerClass.store.conn
        conn.execute("DELETE FROM etims_days")
        conn.commit()

    def post(self, client, data=REPORT, **body):
        body = {"filename": "sales.csv", "data": base64.b64encode(data).decode(), **body}
        return client.req("POST", "/api/etims/import", body)

    def record(self, date="2026-10-14", station="Ngeria Branch"):
        found = self.admin.req("GET", "/api/records?station=%s&date=%s" % (station.replace(" ", "%20"), date))[1]
        return found["records"][0] if found["records"] else None

    def test_preview_then_save_sets_each_days_etims_figure(self):
        rec = self.admin.req("POST", "/api/records", SAMPLE)[1]["record"]
        status, rep, _ = self.post(self.admin)
        self.assertEqual(status, 200)
        self.assertEqual(rep["saved"], 0)
        day = next(d for d in rep["days"] if d["date"] == "2026-10-14" and d["station"] == "Ngeria Branch")
        self.assertEqual((day["pump_sales"], day["current"], day["approved"]), (rec["gross_revenue"], 0, False))
        self.assertEqual(self.record()["etims_sales"], 0)                 # a preview changes nothing

        status, rep, _ = self.post(self.admin, save=True)
        self.assertEqual((status, rep["saved"]), (200, 3))
        rec = self.record()
        self.assertEqual(rec["etims_sales"], 25655)
        self.assertEqual(rec["etims_import"]["file"], "sales.csv")
        self.assertEqual(rec["etims_import"]["invoices"], 3)
        self.assertEqual(rec["etims_gap"], round(rec["gross_revenue"] - 25655, 2))
        # The pumps sold more than eTIMS shows, so the shortfall alert is raised
        alerts = [a for a in self.admin.req("GET", "/api/alerts")[1]["alerts"] if a["kind"] == "etims_short"]
        self.assertEqual(len(alerts), 1)
        history = self.admin.req("GET", "/api/records/%d/history" % rec["id"])[1]["history"]
        self.assertEqual(history[-1]["action"], "etims")
        self.assertIn("etims_sales", [c["field"] for c in history[-1]["changes"]])

    def test_a_day_saved_after_the_import_takes_the_imported_figure(self):
        self.post(self.admin, save=True)
        rec = self.admin.req("POST", "/api/records", {**SAMPLE, "etims_sales": 99})[1]["record"]
        self.assertEqual(rec["etims_sales"], 25655)
        self.assertEqual(rec["etims_import"]["by"], "boss")
        # Importing again replaces the figure
        again = REPORT.replace(b'"18,950.00",Paid\nINV004', b'"18,000.00",Paid\nINV004')
        self.post(self.admin, data=again, save=True)
        self.assertEqual(self.record()["etims_sales"], 25655 - 950)

    def test_approved_days_are_left_alone(self):
        rec = self.admin.req("POST", "/api/records", SAMPLE)[1]["record"]
        self.admin.req("POST", "/api/records/%d/approve" % rec["id"], {})
        rep = self.post(self.admin, save=True)[1]
        self.assertTrue(next(d for d in rep["days"] if d["date"] == "2026-10-14"
                             and d["station"] == "Ngeria Branch")["approved"])
        self.assertEqual(rep["saved"], 2)
        self.assertEqual(self.record()["etims_sales"], 0)

    def test_unknown_branch_names_can_be_given_a_branch(self):
        rep = self.post(self.admin, branch_map={"Kisumu": "Himaki Branch"})[1]
        self.assertEqual(rep["unknown_branches"], {})
        self.assertIn(("Himaki Branch", "2026-10-14"), [(d["station"], d["date"]) for d in rep["days"]])
        # …or the whole file put in one branch, whatever its branch column says
        rep = self.post(self.admin, station="Himaki Branch")[1]
        self.assertEqual({d["station"] for d in rep["days"]}, {"Himaki Branch"})

    def test_columns_can_be_chosen_by_hand(self):
        rep = self.post(self.admin)[1]
        mapping = {**rep["mapping"], "header_row": rep["header_row"], "amount": 6}      # the tax column
        rep = self.post(self.admin, mapping=mapping)[1]
        self.assertEqual(rep["mapping"]["amount"], 6)
        self.assertEqual(next(d for d in rep["days"] if d["date"] == "2026-10-13")["amount"], 2613.79)
        self.assertEqual([c["heading"] for c in rep["columns"]][:3], ["Invoice No", "Date", "Branch"])

    def test_staff_cant_and_managers_only_import_their_branch(self):
        staff = Client(self.base).login("kisumu")
        self.assertEqual(self.post(staff)[0], 403)
        self.assertEqual(staff.req("GET", "/api/etims/days")[0], 403)
        manager = Client(self.base).login("kmanager")
        rep = self.post(manager, station="Ngeria Branch", save=True)[1]
        self.assertEqual([(d["station"], d["amount"]) for d in rep["days"]], [("Moiben Branch", 3440)])
        self.assertEqual(rep["saved"], 1)
        # A file with no branch column is the manager's own branch
        rep = self.post(manager, data=b"Date,Amount\n14/10/2026,500\n", save=True)[1]
        self.assertEqual([(d["station"], d["amount"]) for d in rep["days"]], [("Moiben Branch", 500)])
        days = manager.req("GET", "/api/etims/days")[1]["days"]
        self.assertEqual({d["station"] for d in days}, {"Moiben Branch"})
        self.assertEqual(manager.req("GET", "/api/etims/days?station=Ngeria%20Branch")[0], 403)

    def test_removing_an_import_clears_the_days_figure(self):
        self.admin.req("POST", "/api/records", SAMPLE)
        self.post(self.admin, save=True)
        days = self.admin.req("GET", "/api/etims/days?from=2026-10-14&to=2026-10-14")[1]["days"]
        self.assertEqual(len(days), 2)
        ngeria = next(d for d in days if d["station"] == "Ngeria Branch")
        manager = Client(self.base).login("kmanager")
        self.assertEqual(manager.req("DELETE", "/api/etims/days/%d" % ngeria["id"])[0], 403)
        self.assertEqual(self.admin.req("DELETE", "/api/etims/days/%d" % ngeria["id"])[0], 200)
        rec = self.record()
        self.assertEqual(rec["etims_sales"], 0)
        self.assertNotIn("etims_import", rec)
        self.assertEqual(self.admin.req("DELETE", "/api/etims/days/%d" % ngeria["id"])[0], 404)

    def test_bad_files_are_refused_with_a_reason(self):
        status, body, _ = self.post(self.admin, data=b"%PDF-1.7 report")
        self.assertEqual(status, 400)
        self.assertIn("PDF", body["error"])
        status, body, _ = self.post(self.admin, data=b"Name,Phone\nA,1\n", save=True)
        self.assertEqual(status, 400)
        self.assertIn("Choose the Date and Amount columns", body["error"])

    def test_renaming_a_branch_keeps_its_imports(self):
        self.post(self.admin, save=True)
        store = self.httpd.RequestHandlerClass.store
        store.rename_station("Himaki Branch", "Himaki Town")
        try:
            store.rename_station("Ngeria Branch", "Ngeria Town")
            stations = {d["station"] for d in self.admin.req("GET", "/api/etims/days")[1]["days"]}
            self.assertEqual(stations, {"Ngeria Town", "Moiben Branch"})
        finally:
            store.rename_station("Ngeria Town", "Ngeria Branch")
            store.rename_station("Himaki Town", "Himaki Branch")


if __name__ == "__main__":
    unittest.main()
