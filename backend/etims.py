"""The daily sales report from a station's eTIMS system, read from the Excel or CSV file it exports.

KRA requires every pump sale to go to eTIMS through the station's own certified eTIMS fuel system.
Dashaj Kenya doesn't replace that: it reads the system's sales report, adds it up per branch and
day, and puts each day's total next to what the pumps sold. Every eTIMS system lays its report out
differently, so the columns are found by their headings (and the person importing can correct the
choice), dates may be day-first or month-first, and total rows, cancelled invoices and credit notes
are handled.
"""

import csv
import io
import re
import zipfile
import xml.etree.ElementTree as ET
from datetime import date, timedelta

MAX_FILE_BYTES = 5 * 1024 * 1024
MAX_UNZIPPED_BYTES = 40 * 1024 * 1024
MAX_ROWS = 100000
HEADER_SEARCH_ROWS = 25
FIELDS = ("date", "amount", "litres", "product", "branch", "invoice")
FIELD_NAMES = {"date": "Date", "amount": "Amount", "litres": "Litres", "product": "Product",
               "branch": "Branch", "invoice": "Invoice no."}


class FileError(ValueError):
    """The file can't be read as a sales report; the message says what to do instead."""


# ── Reading the file into rows of text ────────────────────────────────────────
def read_table(filename, data):
    """The file's first sheet as a list of rows, each a list of cell texts."""
    if not data:
        raise FileError("The file is empty")
    if len(data) > MAX_FILE_BYTES:
        raise FileError("The file is larger than 5 MB — export a shorter period (a month at most)")
    name = (filename or "").lower()
    if data[:4] == b"%PDF":
        raise FileError("This is a PDF. Download the report from your eTIMS system as Excel (.xlsx) or CSV "
                        "instead — numbers can't be read reliably out of a PDF")
    if data[:8] == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
        raise FileError("This is an old Excel file (.xls). Open it in Excel or Google Sheets, save it as "
                        "Excel Workbook (.xlsx) or CSV, and import that")
    if data[:2] == b"PK":
        rows = _read_xlsx(data)
    elif name.endswith((".xlsx", ".xlsm")):
        raise FileError("That Excel file is damaged — export the report again")
    else:
        rows = _read_csv(data)
    rows = [r for r in rows if any(c.strip() for c in r)]
    if not rows:
        raise FileError("There's nothing in the file")
    return rows[:MAX_ROWS]


def _read_csv(data):
    for enc in ("utf-8-sig", "cp1252"):
        try:
            text = data.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    if "\x00" in text[:2000]:
        raise FileError("That doesn't look like a CSV or Excel file — export the report as Excel (.xlsx) or CSV")
    sample = "\n".join(text.splitlines()[:30])
    delim = max([",", ";", "\t", "|"], key=sample.count)
    return [[c.strip() for c in row] for row in csv.reader(io.StringIO(text), delimiter=delim)]


_M = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"


def _xml(z, name):
    info = z.getinfo(name)
    if info.file_size > MAX_UNZIPPED_BYTES:
        raise FileError("The spreadsheet is too large — export a shorter period (a month at most)")
    raw = z.read(name)
    if b"<!DOCTYPE" in raw[:4096] or b"<!ENTITY" in raw:
        raise FileError("That Excel file can't be read — export the report again")
    return ET.fromstring(raw)


def _col_index(ref):
    n = 0
    for ch in re.match(r"[A-Z]*", ref.upper()).group(0):
        n = n * 26 + ord(ch) - 64
    return n - 1


def _read_xlsx(data):
    try:
        z = zipfile.ZipFile(io.BytesIO(data))
        names = set(z.namelist())
        if "xl/workbook.xml" not in names:
            raise FileError("That isn't an Excel workbook — export the report as Excel (.xlsx) or CSV")
        shared = []
        if "xl/sharedStrings.xml" in names:
            for si in _xml(z, "xl/sharedStrings.xml").iter(_M + "si"):
                shared.append("".join(t.text or "" for t in si.iter(_M + "t")))
        # The first sheet, as the workbook lists them
        sheet = None
        first = _xml(z, "xl/workbook.xml").find(_M + "sheets/" + _M + "sheet")
        if first is not None and "xl/_rels/workbook.xml.rels" in names:
            rid = first.get(_R + "id")
            for rel in _xml(z, "xl/_rels/workbook.xml.rels"):
                if rel.get("Id") == rid:
                    target = rel.get("Target", "").lstrip("/")
                    sheet = target if target.startswith("xl/") else "xl/" + target
        if sheet not in names:
            sheet = min((n for n in names if re.fullmatch(r"xl/worksheets/sheet\d+\.xml", n)),
                        key=lambda n: int(re.search(r"\d+", n.rsplit("/", 1)[1]).group(0)), default=None)
        if not sheet:
            raise FileError("The workbook has no sheets")
        rows = []
        for row in _xml(z, sheet).iter(_M + "row"):
            cells = {}
            for i, c in enumerate(row.findall(_M + "c")):
                col = _col_index(c.get("r")) if c.get("r") else i
                kind, v = c.get("t"), c.find(_M + "v")
                if kind == "s":
                    text = shared[int(v.text)] if v is not None and v.text and v.text.isdigit() \
                        and int(v.text) < len(shared) else ""
                elif kind == "inlineStr":
                    text = "".join(t.text or "" for t in c.iter(_M + "t"))
                else:
                    text = v.text if v is not None and v.text is not None else ""
                if 0 <= col < 500:
                    cells[col] = text.strip()
            if cells:
                rows.append([cells.get(i, "") for i in range(max(cells) + 1)])
            if len(rows) > MAX_ROWS:
                break
        return rows
    except (zipfile.BadZipFile, KeyError, ET.ParseError, ValueError) as e:
        if isinstance(e, FileError):
            raise
        raise FileError("That Excel file can't be read — export the report again as Excel (.xlsx) or CSV")


# ── Understanding cells ──────────────────────────────────────────────────────
MONTHS = {m: i + 1 for i, m in enumerate(
    ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"])}


def _make_date(y, m, d):
    if y < 100:
        y += 2000
    try:
        return date(y, m, d)
    except ValueError:
        return None


def parse_date(text, month_first=False):
    """A cell's date, as a date; None if it isn't one. Times after the date are ignored."""
    s = str(text or "").strip()
    if not s:
        return None
    m = re.fullmatch(r"(\d{5})(?:\.\d+)?", s)               # an Excel date number
    if m and 20000 < int(m.group(1)) < 80000:
        return date(1899, 12, 30) + timedelta(days=int(m.group(1)))
    m = re.fullmatch(r"(\d{4})(\d{2})(\d{2})(\d{6})?", s)   # eTIMS style: 20261201 or 20261201143321
    if m:
        return _make_date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    m = re.match(r"(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:$|[T\s])", s)
    if m:
        return _make_date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    m = re.match(r"(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:$|[T\s,])", s)
    if m:
        a, b, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
        return _make_date(y, a, b) if month_first else _make_date(y, b, a)
    m = re.match(r"(\d{1,2})[-\s/.]+([A-Za-z]{3,9})\.?[-\s/.,]+(\d{2}|\d{4})(?:$|[T\s,])", s)
    if m and m.group(2)[:3].lower() in MONTHS:
        return _make_date(int(m.group(3)), MONTHS[m.group(2)[:3].lower()], int(m.group(1)))
    m = re.match(r"([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})(?:$|[T\s,])", s)
    if m and m.group(1)[:3].lower() in MONTHS:
        return _make_date(int(m.group(3)), MONTHS[m.group(1)[:3].lower()], int(m.group(2)))
    return None


def month_first_dates(values):
    """Whether a column's dates are written month first (12/31/2026) rather than day first
    (31/12/2026, the usual way in Kenya). Decided by any date that can only be read one way."""
    first = second = False
    for v in values:
        m = re.match(r"\s*(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:$|[T\s,])", str(v or ""))
        if m:
            first = first or int(m.group(1)) > 12
            second = second or int(m.group(2)) > 12
    return second and not first


def parse_amount(text):
    """A cell's number (commas, currency and spaces allowed; brackets or a minus for negative)."""
    s = str(text or "").strip().replace("\u00a0", "").replace(" ", "")
    if not s:
        return None
    s = re.sub(r"(?i)^(kes|kshs?|sh)\.?|(/=|kes|kshs?)$", "", s)
    neg = s.startswith("(") and s.endswith(")")
    s = s.strip("()").replace(",", "")
    if s.endswith("-"):
        neg, s = True, s[:-1]
    if not re.fullmatch(r"[-+]?\d+(\.\d+)?|[-+]?\.\d+", s):
        return None
    try:
        n = float(s)
    except ValueError:
        return None
    return -n if neg else n


def fuel_of(product):
    """Which of the station's fuels a product line is, if any."""
    p = " %s " % re.sub(r"[^a-z]+", " ", str(product or "").lower())
    if re.search(r" (pms|petrol|super|unleaded|premium|gasoline|v power|vpower) ", p):
        return "petrol"
    if re.search(r" (ago|diesel|gasoil|gas oil|ulsd) ", p):
        return "diesel"
    if re.search(r" (ik|dpk|kero|kerosene|kerosine|paraffin|illuminating) ", p):
        return "kero"
    return None


# ── Finding the columns ──────────────────────────────────────────────────────
def _norm(text):
    """A heading in plain words: 'totAmt' → 'tot amt', 'Invoice_No.' → 'invoice no'."""
    s = re.sub(r"([a-z])([A-Z])", r"\1 \2", str(text or ""))
    return " %s " % re.sub(r"[^a-z0-9]+", " ", s.lower()).strip()


HEADINGS = {
    # field: [(words in the heading, points)]; negative points rule a column out
    "date": [(" date ", 10), (" dt ", 8), (" tarehe ", 10), (" day ", 6), (" datetime ", 10), (" time ", 2),
             (" due ", -12), (" update", -6), (" printed ", -4), (" expiry ", -12), (" birth ", -12)],
    "amount": [(" tot amt ", 14), (" total amount ", 14), (" amount ", 8), (" amt ", 8), (" total ", 6),
               (" gross ", 6), (" value ", 4), (" sales ", 3), (" incl ", 3), (" kes ", 2), (" ksh ", 2),
               (" tax ", -14), (" vat ", -14), (" taxbl ", -14), (" taxable ", -14), (" price ", -10),
               (" prc ", -10), (" qty ", -12), (" quantity ", -12), (" discount ", -10), (" dc ", -10),
               (" rate ", -10), (" change ", -8), (" cnt ", -10), (" count ", -10), (" no ", -6),
               (" litres ", -12), (" liters ", -12), (" volume ", -12), (" supply ", -4), (" sply ", -4)],
    "litres": [(" litres ", 12), (" liters ", 12), (" litre ", 12), (" ltrs ", 12), (" lts ", 12),
               (" ltr ", 12), (" volume ", 10), (" vol ", 8), (" qty ", 8), (" quantity ", 8),
               (" price ", -10), (" prc ", -10), (" amount ", -10), (" amt ", -10), (" cnt ", -8),
               (" count ", -8), (" unit ", -3)],
    "product": [(" product ", 12), (" item nm ", 12), (" item name ", 12), (" fuel ", 9), (" grade ", 8),
                (" description ", 7), (" item ", 6), (" goods ", 6), (" bidhaa ", 10),
                (" code ", -4), (" cd ", -4), (" cls ", -6), (" class ", -6), (" qty ", -10),
                (" amount ", -10), (" amt ", -10), (" price ", -10), (" cnt ", -10), (" type ", -4)],
    "branch": [(" branch ", 12), (" station ", 12), (" site ", 9), (" outlet ", 9), (" bhf ", 9),
               (" location ", 7), (" store ", 5), (" shop ", 4), (" tawi ", 10),
               (" amount ", -10), (" date ", -10), (" type ", -4)],
    "invoice": [(" invoice no ", 12), (" invoice number ", 12), (" invc no ", 12), (" receipt no ", 11),
                (" rcpt no ", 11), (" invoice ", 8), (" invc ", 8), (" receipt ", 7), (" rcpt ", 7),
                (" bill no ", 8), (" inv ", 6), (" trans id ", 6), (" transaction id ", 6), (" ref ", 3),
                (" date ", -12), (" dt ", -12), (" amount ", -12), (" amt ", -12), (" type ", -8),
                (" ty ", -8), (" cnt ", -8), (" count ", -8), (" org ", -5), (" orgn ", -5)],
}


def _heading_points(field, heading):
    h = _norm(heading)
    return sum(p for words, p in HEADINGS[field] if words in h)


def find_header(rows):
    """The row holding the column headings: the first rows may be a title, the business name or the
    period. The best row has both a date-like and an amount-like heading."""
    best, best_score = 0, -1
    for i, row in enumerate(rows[:HEADER_SEARCH_ROWS]):
        texts = [c for c in row if c.strip() and parse_amount(c) is None and parse_date(c) is None]
        if len(texts) < 2:
            continue
        score = max((_heading_points("date", c) for c in row), default=0) \
            + max((_heading_points("amount", c) for c in row), default=0)
        if score > best_score:
            best, best_score = i, score
    return best


def guess_columns(rows, header_row):
    """Which column holds each field, judged by heading and by what's in the column."""
    header = rows[header_row]
    body = rows[header_row + 1: header_row + 201]
    width = max(len(r) for r in rows[header_row:header_row + 201])

    def share(col, test):
        vals = [r[col] for r in body if col < len(r) and r[col].strip()]
        return sum(1 for v in vals if test(v)) / len(vals) if vals else 0

    def is_text(v):
        return parse_amount(v) is None and parse_date(v) is None

    scores = {}
    for col in range(width):
        h = header[col] if col < len(header) else ""
        scores[("date", col)] = _heading_points("date", h) + 12 * share(col, lambda v: parse_date(v) is not None)
        num = share(col, lambda v: parse_amount(v) is not None)
        scores[("amount", col)] = _heading_points("amount", h) + 6 * num
        scores[("litres", col)] = _heading_points("litres", h) + 3 * num
        text = share(col, is_text)
        scores[("product", col)] = _heading_points("product", h) + 3 * text
        scores[("branch", col)] = _heading_points("branch", h) + 2 * text
        scores[("invoice", col)] = _heading_points("invoice", h)
    need = {"date": 8, "amount": 9, "litres": 10, "product": 9, "branch": 10, "invoice": 7}
    mapping, used = {f: None for f in FIELDS}, set()
    for (field, col), s in sorted(scores.items(), key=lambda kv: -kv[1]):
        if mapping[field] is None and col not in used and s >= need[field]:
            mapping[field] = col
            used.add(col)
    return mapping


# ── Branches ─────────────────────────────────────────────────────────────────
def _branch_key(name):
    s = re.sub(r"[^a-z0-9 ]+", " ", str(name or "").lower())
    s = re.sub(r"\b(branch|station|service|petrol|fuel|filling|ltd|limited)\b", " ", s)
    return re.sub(r"\s+", "", s)


def match_branch(name, stations):
    """One of the company's branches for a branch name in the file, or None."""
    name = str(name or "").strip()
    if not name:
        return None
    for s in stations:
        if s.lower() == name.lower():
            return s
    key = _branch_key(name)
    if not key:
        return None
    hits = [s for s in stations if _branch_key(s) and (_branch_key(s) == key
            or (len(key) >= 4 and (key in _branch_key(s) or _branch_key(s) in key)))]
    return hits[0] if len(hits) == 1 else None


# ── Adding it up ─────────────────────────────────────────────────────────────
SKIP_CELLS = {"cancelled", "canceled", "void", "voided", "rejected", "failed"}
CREDIT_CELLS = {"credit note", "creditnote", "refund", "refunded", "returned", "return", "cn"}
TOTAL_CELLS = re.compile(r"^(grand\s*)?(sub\s*)?totals?\b|^jumla", re.I)


def summarise(rows, header_row, mapping, branch_for, today):
    """Each branch and day's eTIMS total from the report rows.

    branch_for(name or None) gives the branch a row belongs to (None: skip it). Returns the days
    (sorted), how many rows were used, and the rows left out with why."""
    col = {f: mapping.get(f) for f in FIELDS}
    body = rows[header_row + 1:]
    month_first = month_first_dates(r[col["date"]] for r in body if col["date"] < len(r))
    days, used = {}, 0
    left_out = {"no date": 0, "no amount": 0, "totals": 0, "cancelled": 0, "future": 0, "branch": 0}
    unknown_branches = {}

    def cell(r, field):
        c = col[field]
        return r[c] if c is not None and c < len(r) else ""

    for r in body:
        texts = [c.strip().lower() for c in r if c.strip()]
        if any(TOTAL_CELLS.match(t) for t in texts) and not parse_date(cell(r, "date"), month_first):
            left_out["totals"] += 1
            continue
        d = parse_date(cell(r, "date"), month_first)
        if not d:
            left_out["no date"] += 1
            continue
        amount = parse_amount(cell(r, "amount"))
        if amount is None:
            left_out["no amount"] += 1
            continue
        if any(t in SKIP_CELLS for t in texts):
            left_out["cancelled"] += 1
            continue
        if d.isoformat() > today:
            left_out["future"] += 1
            continue
        branch_name = cell(r, "branch") if col["branch"] is not None else None
        station = branch_for(branch_name)
        if not station:
            left_out["branch"] += 1
            if branch_name is not None:
                unknown_branches[branch_name] = unknown_branches.get(branch_name, 0) + 1
            continue
        if amount > 0 and any(t in CREDIT_CELLS or t.startswith("credit note") for t in texts):
            amount = -amount
        day = days.setdefault((station, d.isoformat()), {
            "station": station, "date": d.isoformat(), "amount": 0.0, "rows": 0,
            "litres": 0.0, "fuel_litres": {}, "invoices": set()})
        day["amount"] += amount
        day["rows"] += 1
        if col["litres"] is not None:
            litres = parse_amount(cell(r, "litres")) or 0
            if amount < 0 and litres > 0:
                litres = -litres
            fuel = fuel_of(cell(r, "product")) if col["product"] is not None else "fuel"
            if fuel:
                day["litres"] += litres
                if fuel != "fuel":
                    day["fuel_litres"][fuel] = day["fuel_litres"].get(fuel, 0) + litres
        if col["invoice"] is not None and cell(r, "invoice").strip():
            day["invoices"].add(cell(r, "invoice").strip())
        used += 1
    out = []
    for key in sorted(days, key=lambda k: (k[1], k[0])):
        day = days[key]
        out.append({"station": day["station"], "date": day["date"], "amount": round(day["amount"], 2),
                    "rows": day["rows"],
                    "litres": round(day["litres"], 2) if col["litres"] is not None else None,
                    "fuel_litres": {k: round(v, 2) for k, v in day["fuel_litres"].items()},
                    "invoices": len(day["invoices"]) if col["invoice"] is not None else None})
    return out, used, {k: v for k, v in left_out.items() if v}, unknown_branches


def read_report(filename, data, stations, today, mapping=None, station=None, branch_map=None, only=None):
    """Everything about one report file: its columns, the columns chosen for each field, and the
    days it adds up to.

    station: put every row in this branch. Otherwise rows go by the file's branch column (or to the
    only branch); branch_map names the branch for any name in the file that isn't recognised.
    only: a branch the person importing is limited to — rows of other branches are left out."""
    rows = read_table(filename, data)
    header_row = find_header(rows)
    guessed = guess_columns(rows, header_row)
    if mapping:
        width = max(len(r) for r in rows)
        header_row = mapping.get("header_row", header_row)
        if not isinstance(header_row, int) or not 0 <= header_row < len(rows):
            header_row = find_header(rows)
        chosen = {}
        for f in FIELDS:
            c = mapping.get(f)
            chosen[f] = c if isinstance(c, int) and 0 <= c < width else None
    else:
        chosen = guessed
    header = rows[header_row]
    columns = []
    for i in range(max(len(r) for r in rows[header_row:header_row + 50])):
        example = next((r[i] for r in rows[header_row + 1:header_row + 50] if i < len(r) and r[i].strip()), "")
        columns.append({"index": i, "heading": (header[i] if i < len(header) else "") or "Column %d" % (i + 1),
                        "example": example[:40]})
    branch_map = {str(k): v for k, v in (branch_map or {}).items() if v in stations}
    if only:
        # Limited to one branch: go by the file's branch column when it has one, so other
        # branches' sales are left out rather than counted as this branch's
        station = None if chosen["branch"] is not None else only

    def branch_for(name):
        if station:
            found = station
        elif name is None:
            found = stations[0] if len(stations) == 1 else None
        else:
            found = branch_map.get(name.strip()) or match_branch(name, stations)
        if only and found and found != only:
            return None
        return found

    missing = [FIELD_NAMES[f] for f in ("date", "amount") if chosen.get(f) is None]
    if missing:
        return {"header_row": header_row, "columns": columns, "mapping": chosen, "days": [], "used": 0,
                "left_out": {}, "unknown_branches": {},
                "error": "Choose the %s column%s" % (" and ".join(missing), "s" if len(missing) > 1 else "")}
    if chosen["branch"] is None and not station and len(stations) != 1:
        return {"header_row": header_row, "columns": columns, "mapping": chosen, "days": [], "used": 0,
                "left_out": {}, "unknown_branches": {},
                "error": "The file has no branch column — choose the branch this report is for"}
    days, used, left_out, unknown = summarise(rows, header_row, chosen, branch_for, today)
    return {"header_row": header_row, "columns": columns, "mapping": chosen, "days": days, "used": used,
            "left_out": left_out, "unknown_branches": unknown, "error": None}


# ── Saved eTIMS days ─────────────────────────────────────────────────────────
class EtimsDays:
    """Each branch and day's eTIMS total, as last imported. A day's record takes its eTIMS figure
    from here, so it can't be typed over."""

    def __init__(self, store):
        self.store = store
        store.conn.execute("""CREATE TABLE IF NOT EXISTS etims_days (
            id INTEGER PRIMARY KEY AUTOINCREMENT, station TEXT NOT NULL, report_date TEXT NOT NULL,
            amount REAL NOT NULL, litres REAL, invoices INTEGER, rows INTEGER NOT NULL,
            file_name TEXT NOT NULL, imported_by TEXT NOT NULL, imported_at TEXT NOT NULL,
            UNIQUE (station, report_date))""")
        store.conn.commit()

    @staticmethod
    def _row(row):
        return {k: row[k] for k in row.keys()} if row else None

    def get(self, station, report_date):
        with self.store.lock:
            row = self.store.conn.execute("SELECT * FROM etims_days WHERE station = ? AND report_date = ?",
                                          (station, report_date)).fetchone()
        return self._row(row)

    def by_id(self, day_id):
        with self.store.lock:
            row = self.store.conn.execute("SELECT * FROM etims_days WHERE id = ?", (day_id,)).fetchone()
        return self._row(row)

    def save(self, day, file_name, by, at):
        with self.store.lock:
            self.store.conn.execute(
                """INSERT INTO etims_days (station, report_date, amount, litres, invoices, rows, file_name,
                   imported_by, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT (station, report_date) DO UPDATE SET amount = excluded.amount,
                   litres = excluded.litres, invoices = excluded.invoices, rows = excluded.rows,
                   file_name = excluded.file_name, imported_by = excluded.imported_by,
                   imported_at = excluded.imported_at""",
                (day["station"], day["date"], day["amount"], day["litres"], day["invoices"], day["rows"],
                 file_name[:120], by, at))
            self.store.conn.commit()
        return self.get(day["station"], day["date"])

    def remove(self, day_id):
        with self.store.lock:
            self.store.conn.execute("DELETE FROM etims_days WHERE id = ?", (day_id,))
            self.store.conn.commit()

    def list(self, station=None, date_from=None, date_to=None):
        sql, args = "SELECT * FROM etims_days WHERE 1 = 1", []
        if station:
            sql += " AND station = ?"; args.append(station)
        if date_from:
            sql += " AND report_date >= ?"; args.append(date_from)
        if date_to:
            sql += " AND report_date <= ?"; args.append(date_to)
        with self.store.lock:
            rows = self.store.conn.execute(sql + " ORDER BY report_date DESC, station", args).fetchall()
        return [self._row(r) for r in rows]


def import_note(day):
    """What a record keeps about the import its eTIMS figure came from."""
    return {"file": day["file_name"], "by": day["imported_by"], "at": day["imported_at"],
            "litres": day["litres"], "invoices": day["invoices"]}
