# Dashaj Kenya — Station Dashboard

Daily fuel station management for Dashaj Kenya branches: pump meters, payments
(M-Pesa / cash / credit / card), gases & lubricants, tank dips, expenses, credit
invoices, KRA tax figures, analytics and records.

It is an **installable phone app (PWA)** backed by a small **Python server** that
keeps every branch's records in one shared SQLite database, with sign-in and
per-branch permissions.

## Project layout

```
frontend/                 the app people open on their phone or computer
  index.html              page structure
  css/styles.css          look & phone layout
  js/app.js               calculations, forms, sign-in, talking to the server
  js/i18n.js              Kiswahili translation
  manifest.webmanifest    makes it installable ("Add to Home Screen")
  sw.js                   service worker — opens offline, caches app files
  icons/                  app icons
backend/
  server.py               web server + JSON API + SQLite + accounts (Python stdlib only)
  business.py             credit accounts, alerts and email, monthly reports, photo uploads
  companies.py            the list of customer companies (each has its own database)
  tests/test_server.py    API tests
render.yaml, Procfile     hosting config (Render / Railway / Heroku-style hosts)
```

## Run it on your computer

Needs Python 3.9+. Nothing to install.

```bash
python3 backend/server.py
```

Open **http://localhost:8000**. On the very first start the server creates an
`admin` account and prints its password in the terminal — sign in with it, then
change the password under **👤 → Change Password**.

To try it on your phone over Wi-Fi, run `HOST=0.0.0.0 python3 backend/server.py`
and open `http://<your-computer's-IP>:8000` on the phone. (Installing as an app
and offline mode need HTTPS, so for those, host it online — see below.)

## Put it online (so every branch can use it)

**Render** (simplest). `render.yaml` already describes everything; Render only needs an account.

1. Sign up at [render.com](https://render.com) with your GitHub account, and allow Render to see
   this repository.
2. **New → Blueprint**, pick this repository and the branch to run (the one with this code).
3. Render shows the settings from `render.yaml` and asks for the secret ones:
   - `PK_ADMIN_PASSWORD` — the owner's first password: 8+ characters, not a common password,
     and not containing the word "admin". If it's refused, the deploy log says why.
   - `PK_SMTP_HOST`, `PK_SMTP_USER`, `PK_SMTP_PASSWORD` — for alert and backup emails
     (Gmail: `smtp.gmail.com`, your address, and an app password — see *Alert emails* below).
     They can be left empty now and added later under the service's *Environment*.
4. **Apply.** The first deploy takes a few minutes. Your address is
   `https://petrokenya.onrender.com` (or similar), shown at the top of the service page.
5. Open it, sign in as `admin` with the password from step 3, then under **👤**:
   change the password, add each branch's users, and add a **backup email** address.

Cost: the *Starter* instance plus the 1 GB disk (about US$7–8 a month). The disk is what
keeps the database between deploys; Render's free instance has no disk, so its data would
be wiped on every restart. Each push to the chosen branch redeploys automatically.

**Railway** also works: create a service from the repo (it uses the `Procfile`),
add a volume mounted at `/data`, and set `PK_DB=/data/petrokenya.sqlite3`,
`PK_ADMIN_USER`, `PK_ADMIN_PASSWORD`, `PK_SECURE_COOKIE=1` and `PK_TRUST_PROXY=1`.

## Attendants and their pumps

**Who works which pump is decided by the branch manager or an admin.** On **💳 Payments → 👷 Cash
per Attendant → ⛽ Pump Assignments** they type a name against each pump and tap **💾 Save Pump
Assignments**. The list stays in force until they change it, and each new day starts from it. Staff see
it but can't change it — and the server enforces that: a staff save takes the pumps from the day's saved
assignments (or the branch's list), and an assigned attendant left off the day is put back with nothing
handed in, so their shortage still shows. A manager or admin can correct a particular day by changing
the assignments and saving that day; days already saved keep the assignments they were saved with.

Each attendant's sales are worked out from their pumps' meters (less fuel returned to tank), less the
credit invoices they served (the invoice form's **Served by**). Staff type only what each attendant
handed in (cash, M-Pesa, card) in their row. A pump that sold fuel without an attendant is pointed out.
Someone without pumps (a helper) can still be added by hand with a typed sales figure.

## Fuelling now, paying later (credit customers)

1. **The day they fuel:** add a **credit invoice** for the customer (Expenses page). The fuel counts as
   sold, the amount goes in **Credit Sales**, and that day's money check doesn't expect cash for it.
   **One-time customers:** leave the account box on *One-time customer* and type their name (and phone).
   Saving the day makes a **one-time account** for them, so every credit invoice is owed by someone —
   a credit sale to a made-up name can't vanish. The same name and phone on a later day joins the same
   account. One-time customers drop off the accounts list once they've paid in full.
2. **The day they pay:** open the customer on **💳 Credit → Record a Payment**. Their balance drops,
   and a payment by **cash, M-Pesa or card** at the station is counted in *that* day's money check for
   the branch on screen, so the extra money in the till doesn't show as "over". The Payments page shows
   "Paid on credit accounts today". Bank transfers and cheques never reach the till, so they aren't counted.
   This happens even when the payment is recorded after the day was saved: the day updates itself
   (shown in its change history as "Payments received updated" by *system*), and so does a payment
   Safaricom reports late to the M-Pesa check.
3. **⏰ Unpaid Invoices** (top of the 💳 Credit page) lists every credit invoice not yet paid, oldest first,
   with the car, phone, who issued it and how many days it's been. Payments clear each customer's oldest
   invoices first. An invoice still unpaid after **7 days** (Alert Settings; 0 switches it off) raises a
   **Credit invoice overdue** alert for the admin and the branch manager, checked every half hour; it
   clears itself once the invoice is paid.

**Closing a credit account** (admin): open the customer and tap **🔒 Close Account**. It only works
once the balance is zero. A closed account leaves the account list and the invoice picker and takes no
new invoices or payments, but it's never deleted — its invoices and payments stay part of the records.
**Show closed accounts** on the Credit page lists them, and **🔓 Reopen Account** brings one back.

## KRA: VAT and eTIMS

- **VAT payable = output VAT − input VAT.** Output VAT is worked out from sales (prices include VAT).
  Input VAT comes from fuel deliveries that carry the supplier's **eTIMS invoice number** (enter the
  invoice amount, and its VAT if known, with the delivery). Deliveries without an eTIMS invoice are
  shown as **input VAT at risk**, since KRA may refuse to let you claim it.
- **eTIMS check:** each day, enter the total declared on eTIMS (ETR daily Z report + eTIMS portal
  invoices). The KRA page compares it with sales from the pumps, and a shortfall of more than
  KES 500 (Tax Rates) raises an **eTIMS sales declared short** alert.
- **📥 Import eTIMS report** (KRA page, managers and admins): instead of typing the total, upload
  the sales report from the station's eTIMS fuel system — Excel (.xlsx) or CSV, a day or a month.
  KRA requires each station's pumps to send every sale to eTIMS through a KRA-certified eTIMS fuel
  system; Dashaj Kenya doesn't replace that, it checks it. The report is read like this:
  - The heading row is found even with a title above it. The date, amount, litres, product, branch
    and invoice columns are picked from their headings (eTIMS field names such as `salesDt` and
    `totAmt` included) and can be changed by hand.
  - Dates may be day-first (Kenya) or month-first, compact (`20261201`) or Excel dates.
  - Total rows, cancelled invoices and future dates are left out; credit notes count against sales.
  - Branch names are matched loosely ("NGERIA" → Ngeria Branch). Names that don't match are listed,
    so you can choose their branch. A manager only imports their own branch.
  - Each day's eTIMS total is shown next to the pump sales before anything is saved. Saving
    sets each day's eTIMS figure (locked on the day, with where it came from) and raises the
    shortfall alert. Approved days are left alone. A day saved later takes the imported figure,
    and removing an import clears the figure again.
  - Old .xls files and PDFs are refused with a note to export Excel (.xlsx) or CSV instead.
- **Reports → 🧾 VAT for iTax:** the month per branch (output VAT, input VAT, VAT payable or credit
  to carry forward, eTIMS declared, days with no eTIMS figure), with a download for copying into the
  iTax VAT return. iTax has no public interface for filing, so the return itself is filed on iTax.
- Rates are set by the admin under **👤 → 🧾 Tax Rates**; each saved day keeps the rates it used.
  Staff never see input VAT, VAT payable or supplier invoice amounts (they reveal buying prices).

Confirm the figures with your accountant before filing.

## M-Pesa (Safaricom Daraja)

Safaricom reports every payment to a branch's till or paybill to the app the moment it's made.
The **💳 Payments** page then shows that day's payments and total, fills in the M-Pesa amount when
it's blank, and **Use this total** copies it in. Saving a day whose typed M-Pesa total differs from
Safaricom's by more than the alert setting (default KES 100) raises an **M-Pesa doesn't match** alert.

**Set it up**

1. Create an account at [developer.safaricom.co.ke](https://developer.safaricom.co.ke), create an
   app with the M-Pesa products, and copy its **Consumer Key** and **Consumer Secret**.
2. On Render → Environment, set `PK_MPESA_CONSUMER_KEY`, `PK_MPESA_CONSUMER_SECRET` and
   `PK_MPESA_ENV=sandbox`, then save.
3. In the app, **👤 → 🏪 Branches → 📲 M-Pesa** for each branch: enter its till or paybill number
   (for testing, the sandbox shortcode from the Daraja portal), **Save**, then
   **🔗 Connect to Safaricom**. In the sandbox, **🧪 Test payment** sends a pretend KES 10.
4. When testing works, apply for **Go Live** on the Daraja portal with your real tills. Once
   Safaricom approves, put the live app's key and secret on Render, set `PK_MPESA_ENV=production`,
   enter the real numbers and **Connect** each branch again.

Safaricom reports payments to `https://<your site>/api/c2b/<secret>/confirm`. Safaricom doesn't
sign these messages, so the address contains a random secret (made on first use, or set
`PK_MPESA_CALLBACK_SECRET`); a message to any other address is ignored. Each M-Pesa code is
stored once, however often Safaricom repeats it. Payments to a number not yet given to a branch
are kept and join that branch as soon as its number is entered.

## Backups

- **Every night** the server writes a backup zip (the database and receipt photos) into a
  `backups` folder next to the database — on Render, on the same disk. The latest 14 are kept.
- **Off the server:** add addresses under **👤 → 💾 Backups**, and each night's database is
  also emailed there (photos are left out to keep the email small). This copy survives even
  if the server or its disk is lost. Needs the `PK_SMTP_*` mail settings.
- **Two files per backup:** a **📄 PDF** anyone can open and read (every saved day per branch, with
  branch totals and the users), and the **⬇️ Restore file** (.zip) the app is restored from, which
  isn't meant to be opened. The backup email carries both.
- **On demand:** **⬇️ Back Up Now** makes a backup and downloads its PDF; earlier ones can be
  downloaded from the list. **✉️ Email a Backup Now** sends one straight away.
- From a terminal: `python3 backend/server.py backup`.

**Restoring** (stop the app first):

```bash
python3 backend/server.py restore dashaj-kenya-backup-2026-11-14_2300.zip
```

It checks the zip holds a sound Dashaj Kenya database, keeps the database it replaces as
`backups/before-restore-….sqlite3` (so a restore can be undone), then puts the backup and its
photos in place. On Render: open the service's **Shell** tab, put the zip in `/var/data`
(for example with `curl -o /var/data/restore.zip <link to the file>`), run
`python3 backend/server.py restore /var/data/restore.zip`, then use **Manual Deploy → Restart
service** so the app reopens the restored database. Ask for help the first time — a restore
replaces what's there now.

## Install on a phone

1. Open your app's `https://` address in the phone's browser and sign in.
2. **Android (Chrome):** tap **📲 Install** in the header, or ⋮ → *Install app*.
   **iPhone (Safari):** Share → *Add to Home Screen*.
3. It opens full-screen from its own icon. Without internet it still opens, shows the
   records from the last sync, and keeps new saves on the phone until it reconnects.

## Many companies on one server

Dashaj Kenya can serve many fuel-station companies from one server. **Each company has its
own database, receipt photos and backups**, in its own folder, so no company can see
another's records, users or settings.

- **The home company** is the one the server was first set up for. It keeps the original
  database (`PK_DB`) and its people can sign in without typing a company code.
- **Every other company** signs in with its **company code** (e.g. `kimutai-petroleum`) as well
  as username and password. The phone remembers the code after the first sign-in, and the
  admin sees it under 👤 Account → 🏢 Company.
- **Usernames are per company:** two companies can each have a user called `admin`.
- **Where it's kept:** the list of companies is `platform.sqlite3` next to the main database;
  other companies' folders are under `companies/` next to it (`PK_PLATFORM_DB` and
  `PK_COMPANIES_DIR` change these).
- **Command line:** add `--company CODE` to any command (`create-user`, `reset-password`,
  `add-branch`, `backup`, `restore`) to work on that company; `list-companies` lists them.
- **Nightly backups and overdue-invoice checks** run for every company.
- **M-Pesa:** Safaricom reports each company's payments to its own address
  (`/api/c2b/<company code>/<secret>/…`).

## Selling it: sign-up, free trial and subscriptions

- **Website:** `/welcome` explains Dashaj Kenya and its price, and has the sign-up form.
  `/terms` and `/privacy` are the terms of service and privacy notice. The sign-in
  screen links to the website.
- **Sign-up:** a station owner enters their company name, a company code (suggested
  from the name), their first branch, and their own details and password. That makes
  the company with them as its admin and starts the **free trial**. Sign-ups from one
  connection are limited to 3 a day, and a hidden box catches robots.
- **Price:** set per branch per month. A company's monthly amount is its number of
  branches × the price; a year costs 10 months' price (12 for 10). The trial length,
  grace days, price, paybill and whether sign-ups are open are the owner's settings.
- **Subscription status:** admins see it on the main page as the end of the trial or of
  the paid time comes near, and under 👤 Account → 💳 Subscription, with how to pay
  (paybill, account = company code).
- **Not paid:** when the trial or paid time ends, the app keeps working for the grace
  days (7), then becomes **read-only**. Everyone can still sign in, see and download
  records and backups, but not save, until it's paid. A company the owner pauses is
  read-only too. The home company is free and never limited.
- **Getting paid by M-Pesa:** customers pay your paybill with their **company code as the
  account number**. Once the paybill is connected (owner dashboard → Billing), Safaricom
  reports each payment and the app adds the paid time straight away:
  - a month's price buys 30 days and a year's price buys 365, in proportion for other
    amounts. Time is added from the end of the trial or paid time (or from today if it
    lapsed more than the grace days ago), so paying early loses nothing.
  - a payment with an account number that isn't a company code waits on the owner
    dashboard to be given to the right company. A full phone number that matches a
    company's contact number is matched automatically (Safaricom usually hides it).
  - the company's admins get a thank-you email, and the owner an email for every payment.
  - admins download a **PDF receipt** for each payment under Account → Subscription.
    It is a receipt, not a KRA tax invoice.
- **Reminders:** admins are emailed 7, 3 and 1 days before the trial or paid time ends, the
  day after it ends and when it becomes read-only (the last three also by SMS when SMS is
  set up). Each is sent once.
- **Who runs the service:** the admins of the home company (or only the usernames in
  `PK_OWNERS`). The list of companies and payments (`platform.sqlite3`) goes into the home
  company's nightly backup.

### The owner dashboard (`/owner`)

Signed in to the home company as an admin, open 👤 Account → 🏢 Company → **Owner dashboard**
(or go to `/owner`). It shows:
- **Totals:** customers and branches, monthly income from paying companies, companies on
  trial (and what they'd pay), those needing attention (overdue, read-only, paused), and
  money received this month and in all.
- **Payments to match:** M-Pesa payments that didn't name a company code, each with a
  company to give it to.
- **Every company:** status, trial end or paid-until date, branches, users, monthly
  amount, total paid, when it was last used and its last saved day, contact phone and
  email. Filter by status or search.
- **Manage a company:**
  - record a cash, bank or M-Pesa payment by hand
  - extend the trial (+7, +14, +30 days) or set the paid-until date
  - give it its own price, or make it free
  - pause it (read-only, with a reason they see) and resume it
  - keep notes, see its payments and download receipts
- **Add a company:** for a pilot station or a customer you set up yourself, with its own
  trial length, or free.
- **Price & billing:** the price per branch, trial and grace days, the yearly discount, your
  paybill (or till), your email for sign-up and payment notices, the sales phone shown on
  the website, whether anyone can sign up, and **Connect the paybill to M-Pesa** (uses the
  server's Daraja keys; Safaricom must have approved the paybill for Go Live).

## Accounts & permissions

| Role | Can do |
|------|--------|
| **admin** | Everything: all branches, any date, the bin, add/remove users, reset passwords, sign users out |
| **manager** (always tied to a branch) | That branch: any earlier day, approve days, bin records |
| **staff** with a branch | Only that branch — see its records; save or bin today's and yesterday's |
| **staff** without a branch | All branches, same date limit, no bulk moves and no user management |

**Keeping records honest**

- Every save keeps a full copy of the record. A record's details show its change
  history: who changed what, from what to what, and when.
- Deleting moves a record to the **🗑️ Bin** (Records page). Only admins can restore it
  or delete it for good; its history is kept even then.
- Staff can only change today's and yesterday's records; older days are locked. Only branch
  managers and admins can move a day to the bin, so staff see no delete buttons.
- Staff never see cost prices, margins or profit — not on screen, in reports or downloads, nor in what the
  server sends them. When they save a day the cost prices come from the owner's prices (or the day before).
  Nobody can save a future date.

**Daily workflow**

- **Branch managers** (role *manager*, tied to one branch) can change any earlier
  day of their branch and **approve** a day from the KRA Filing page or the
  record's details. An approved day is locked for everyone until an admin reopens it.
- **💲 Fuel Prices** (menu): admins set selling and cost prices per branch from a
  date. Those prices fill in automatically and can't be typed over; the server
  applies them on every save. Fuels without a set price can still be typed.
- **Pumps:** three petrol (P1–P3), three diesel (D1–D3) and one kerosene (K1). Each pump has
  its own litres and sales (KES) meters; a fuel's litres and sales are the sum over its pumps.
  The list is `PUMPS` in `backend/server.py` and `frontend/js/app.js` (and `preview/mock-api.js`).
- **RTT (return to tank):** each pump has a box for litres pumped during a test or a Weights &
  Measures calibration and poured back. They're taken off that pump's litres sold and off its sales
  meter (at the day's price), and stay in the tank for the dip check. A reason box appears when
  there's RTT, and more than 20 L on one pump in a day (Alert Settings) raises an alert, since RTT can
  hide fuel that was really sold. RTT shows in a day's details, the monthly report and the PDF.
- **Opening readings** (each pump's meters and the dips) are filled from the previous saved day's
  closing readings. If someone changes them, the page warns before saving and the
  record is flagged ⚠️ in Records and in its details.
- **🚚 Fuel Deliveries** (Dips page): log supplier, delivery note, truck, litres
  ordered and received, and tank dips before and after. Received litres fill the
  deliveries boxes; short deliveries and dip differences are shown.

**Money and stock checks**

- **👷 Cash per Attendant** (Payments page): for each attendant, the sales on their
  pumps against the cash and M-Pesa they handed in; shortages are shown per person.
- **🧾 Credit Accounts** (menu): customer accounts with credit limits (set by managers
  or admins), balances, payments and printable statements. Pick the account on the
  invoice form (Expenses page); the app warns before an invoice goes over the limit.
  Admins can void a wrongly entered payment; the voided payment is kept on record.
- **🔔 Alerts** (managers and admins): raised automatically when a saved day shows a
  tank shortage, low tank stock, a cash shortage, an attendant shortage, changed
  opening readings or a short delivery. They clear themselves when the day is
  corrected. Admins set the limits and the alert email addresses under
  **👤 → Alert Settings**.
- **📈 Monthly Report** (menu): one month's totals for each branch side by side, a
  day-by-day list, **Print / PDF** and **Download for Excel**.

- **📷 Receipt Photos** (Expenses page): take or choose a photo of a receipt or delivery
  note; it is shrunk on the phone and kept with the day. Tap a photo to open it full size.
  Photos are stored in an `uploads` folder next to the database (on Render, on the
  same disk) and only people who can see that branch can open them.

**Saving without internet**

Saving with no connection keeps the day on the phone ("⏳ Waiting to send" in Records,
and the status pill shows how many are waiting). They are sent automatically when the
connection returns or the app is opened again. If the server refuses one — for example
the day was approved meanwhile — it stays listed with the reason and can be discarded.
Photos, prices, alerts and credit accounts need a connection.

**Kiswahili**

Choose **English** or **Kiswahili** on the sign-in screen or under **👤 → Lugha / Language**;
the choice is remembered on that phone. Menus, labels, buttons, messages and dates
switch language; names and anything people type are never changed, and official KRA
tax terms stay in English. The translations live in `frontend/js/i18n.js` — have a
fluent speaker on your team read through them and adjust any wording to how your
staff talk.

**Alert emails** need a mail account on the server. With Gmail, turn on 2-step
verification, create an *app password*, and set on the server:
`PK_SMTP_HOST=smtp.gmail.com`, `PK_SMTP_PORT=587`, `PK_SMTP_USER=you@gmail.com`,
`PK_SMTP_PASSWORD=<the app password>` (keep it secret: set it as a secret on Render,
never in the code). Then use **Send Test Email** in Alert Settings.

**Forgotten passwords:** **Forgot password?** on the sign-in screen sends a 6-digit code that works
once, for 15 minutes (5 wrong tries and it stops working). It goes to the account's own email; if it
has none, by SMS to its phone; if it has neither, to the admins' emails, so an admin can pass it on in
person. Everyone sets their email and phone under **👤 → Your Email & Phone**; admins can set them for
any user (📇). The reply never says whether a username exists, and requests are limited (3 per
account and 5 per device every 15 minutes). Every password box has a 👁 button to show what's typed.

**SMS** uses [Africa's Talking](https://africastalking.com): create an account, buy SMS credit, and
set `PK_SMS_USERNAME` and `PK_SMS_API_KEY` on the server (and `PK_SMS_SENDER` if you have an approved
sender name). Without them, codes go by email only.

**Sign-in safety**

- A sign-in lasts 7 days and ends after 8 hours without use.
- After 5 wrong passwords from one device, or 10 for one account from any devices,
  sign-in pauses for 15 minutes.
- Passwords need 8+ characters and can't be a common password or contain the username.
- **👤 → Sign out other devices** ends your other sign-ins; admins can sign any user
  out everywhere (⎋ next to the user).

**Company name:** the admin sets it under **👤 → 🏢 Company**. It replaces the Dashaj Kenya
wordmark at the top of the app and on the sign-in screen (with "Powered by Dashaj Kenya" beneath),
names the browser tab, heads the PDF backup report, and fills the KRA business name when that's
left blank. Leave it empty to show Dashaj Kenya.

**Branches** are added by the admin under **👤 → 🏪 Branches**; a new install starts with none,
and nothing can be recorded until the first branch exists. Every branch picker (Fuel Entry,
users, prices, records filter) uses that list. A branch can only be removed while no saved days
or users belong to it. **✏️ Rename** changes a branch's name everywhere at once: its saved days
(and their history), users, prices, alerts, credit payments and photos. (A database from before branches were managed keeps the branches its
users and records already use.)

Admins manage users in the app under **👤**. From a terminal you can also run:

```bash
python3 backend/server.py add-branch "Moiben Branch"
python3 backend/server.py create-user mary --role staff --station "Moiben Branch"
python3 backend/server.py reset-password mary
```

## Settings

| Env var | Default | Purpose |
|---------|---------|---------|
| `PORT` | `8000` | Port to listen on |
| `HOST` | `127.0.0.1` | `0.0.0.0` to accept connections from other devices / when hosted |
| `PK_DB` | `backend/petrokenya.sqlite3` | Database file |
| `PK_UPLOADS` | `uploads` next to the database | Folder for receipt photos |
| `PK_BACKUPS` | `backups` next to the database | Folder for the nightly backups |
| `PK_ADMIN_USER`, `PK_ADMIN_PASSWORD` | — | Admin created on first start (otherwise `admin` + random password) |
| `PK_SECURE_COOKIE` | auto | `1` forces the Secure cookie flag (auto when behind an HTTPS proxy) |
| `PK_SMTP_HOST`, `PK_SMTP_PORT`, `PK_SMTP_USER`, `PK_SMTP_PASSWORD`, `PK_SMTP_FROM` | — | Mail account for alert and backup emails (port 587 uses STARTTLS, 465 uses SSL) |
| `PK_SMS_USERNAME`, `PK_SMS_API_KEY`, `PK_SMS_SENDER` | — | Africa's Talking account for password reset codes by SMS (`sandbox` as the username uses their test system) |
| `PK_MPESA_CONSUMER_KEY`, `PK_MPESA_CONSUMER_SECRET`, `PK_MPESA_ENV` | — / `sandbox` | Safaricom Daraja app, for M-Pesa payments (`production` after Go Live) |
| `PK_PUBLIC_URL` | from the request | The site's https address, given to Safaricom when connecting a till |
| `PK_TRUST_PROXY` | off | `1` reads the visitor's address from `X-Forwarded-For`. Set it **only** behind a proxy you control (Render, Railway); never when the server faces the internet directly |

## API

JSON in and out. Everything except `/api/health` and `/api/login` needs a
signed-in session (cookie). The server recomputes all figures — litres, revenue,
profit, VAT, dip and pump variances — whenever a record is saved.

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/login` `{company, username, password}`, `/api/logout` | Sign in / out (no company code = the home company) |
| GET | `/api/me` · POST `/api/me/password` | Current user and company · change own password |
| GET | `/api/stations` | Branches this user may use |
| POST | `/api/compute` | Compute figures without saving |
| GET | `/api/records?station=&date=&from=&to=&limit=` | List records |
| POST | `/api/records` | Save (updates the existing date + branch record) |
| GET · PUT · DELETE | `/api/records/{id}` | One record |
| DELETE | `/api/records?station=` | Erase records (admin) |
| GET | `/api/analytics?station=` | Last 7 days + all-time totals |
| GET | `/api/export.csv?station=` | CSV download |
| GET · POST | `/api/users` | List / add users (admin) |
| DELETE | `/api/users/{id}` · POST `/api/users/{id}/password` | Remove user · reset password (admin) |

## Website preview

`python3 preview/build_preview.py` builds one self-contained page of the app that runs
with no server: `preview/mock-api.js` stands in for the backend inside the browser, with
the same rules and marked example data, and one-tap sign-ins for owner, branch manager
and pump staff. It's for showing the app; everything entered stays in that browser.
Printing, CSV downloads and email don't work there.

## Tests

```bash
python3 -m unittest discover -s backend/tests
```
