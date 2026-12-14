/* ══════════════════════════════════════════════════════════════════════════════
   Dashaj Kenya — station dashboard (browser side)
   compute() mirrors the server's engine in backend/server.py; the server is the
   source of truth and recomputes every figure on save.
   ══════════════════════════════════════════════════════════════════════════════ */

// ── Tax rates: the admin sets them (Account → Tax Rates); these are only the defaults ──
let TAX = { vat_rate_pct: 16 };

// ── Helpers ──────────────────────────────────────────────────────────────────
const $  = id => document.getElementById(id);
const num = v => { const f = parseFloat(v); return Number.isFinite(f) ? f : 0; };
const fv = id => parseFloat($(id)?.value) || 0;
const sv = id => $(id)?.value?.trim() || '';
const r2 = v  => Math.round(v * 100) / 100;
const fmt = n => Number(n||0).toLocaleString('en-KE',{minimumFractionDigits:2,maximumFractionDigits:2});
const fmtL = n => Number(n||0).toFixed(2);
// Escape text before putting it into innerHTML — records are shared between users
const esc = v => String(v ?? '').replace(/[&<>"']/g, ch =>
  ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch]));

// ── Backend API + session ─────────────────────────────────────────────────────
const CACHE_KEY = 'pk_cache_v1';   // last records seen, for read-only offline use
let ONLINE = false;
let USER = null;                   // { username, role, station }

const storeGet = key => { try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; } };
const storeSet = (key, val) => { try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* storage unavailable */ } };

async function api(method, path, body) {
  let res;
  try {
    res = await fetch('/api' + path, {
      method,
      credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    });
  } catch (e) {
    setOnline(false);
    throw new Error('No connection to the server');
  }
  setOnline(true);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') {
    USER = null;
    showLogin();
  }
  if (!res.ok) {
    const err = new Error(data.error || ('HTTP ' + res.status));
    err.status = res.status;
    throw err;
  }
  return data;
}

function setOnline(v) {
  ONLINE = v;
  const el = $('dbPill');
  if (!el) return;
  el.classList.toggle('offline', !v);
  const waiting = outbox().length;
  el.lastChild.textContent = (v ? ' Online' : ' Offline') +
    (waiting ? ` · ${waiting} waiting to send` : v ? ' · Synced' : ' · Saving on this phone');
}

// ── Saving offline: saves wait on the phone and are sent when the connection is back ─
const OUTBOX_KEY = 'pk_outbox_v1';
const outboxAll = () => storeGet(OUTBOX_KEY) || [];
const outbox = () => outboxAll().filter(o => USER && o.user === USER.username);

function queueSave(rec) {
  const others = outboxAll().filter(o => !(o.user === USER.username && o.rec.report_date === rec.report_date
    && o.rec.station === rec.station));
  others.push({ user: USER.username, rec, queued_at: new Date().toISOString(), error: '' });
  storeSet(OUTBOX_KEY, others);
  mergeOutbox();
  setOnline(ONLINE);
  loadRecs();
  toast('📴 Saved on this phone — it will be sent when you are back online');
}

// Show waiting saves in the records (replacing the server copy of the same day)
function mergeOutbox() {
  outbox().forEach(o => {
    RECS = RECS.filter(r => !(r.report_date === o.rec.report_date && r.station === o.rec.station));
    RECS.unshift({ ...o.rec, pending: true, pending_error: o.error });
  });
}

let flushing = false;
async function flushOutbox() {
  if (flushing || !ONLINE || !USER || !outbox().length) return;
  flushing = true;
  let sent = 0;
  try {
    for (const item of outbox()) {
      try {
        await api('POST', '/records', item.rec);
        storeSet(OUTBOX_KEY, outboxAll().filter(o => !(o.user === item.user && o.queued_at === item.queued_at)));
        sent++;
      } catch (e) {
        if (!ONLINE || e.status === 401 || e.status === 402) break;  // try again later (402: subscription lapsed)
        storeSet(OUTBOX_KEY, outboxAll().map(o =>
          o.user === item.user && o.queued_at === item.queued_at ? { ...o, error: e.message } : o));
        toast(`⚠️ Couldn't send ${item.rec.report_date}: ${e.message}`, true);
      }
    }
  } finally { flushing = false; }
  if (sent) {
    toast(`📤 Sent ${sent} day${sent === 1 ? '' : 's'} saved while offline`);
    await refreshRecs();
    refreshAlerts();
  }
  setOnline(ONLINE);
}

async function discardQueued(date, station) {
  const ok = await showConfirmModal('Discard this unsent save?',
    `The ${date} figures saved on this phone for ${station} will be thrown away.`);
  if (!ok) return;
  storeSet(OUTBOX_KEY, outboxAll().filter(o => !(o.user === USER.username && o.rec.report_date === date && o.rec.station === station)));
  await refreshRecs();
  setOnline(ONLINE);
}

// Retry waiting saves every minute and as soon as the phone reconnects
setInterval(() => { if (USER && outbox().length) { if (!ONLINE) api('GET', '/me').catch(() => {}); flushOutbox(); } }, 60000);

// Pull records from the server into RECS (falls back to the offline cache)
async function syncFromServer() {
  try {
    const data = await api('GET', '/records');
    RECS = Array.isArray(data.records) ? data.records : [];
    storeSet(CACHE_KEY, { user: USER && USER.username, records: RECS });
    mergeOutbox();
    return true;
  } catch (e) {
    const cache = storeGet(CACHE_KEY);
    if (!ONLINE && cache && USER && cache.user === USER.username) {
      RECS = cache.records || [];
      mergeOutbox();
      toast('📴 Offline — showing records from your last sync', true);
    } else if (ONLINE) {
      toast('⚠️ ' + e.message, true);
    }
    return false;
  }
}

async function refreshRecs() {
  await syncFromServer();
  loadRecs();
  renderAnalytics();
}

function requireOnline(action) {
  if (ONLINE) return true;
  toast('📴 You are offline — connect to the internet to ' + action, true);
  return false;
}

// ── Sign in / account ─────────────────────────────────────────────────────────
// ── 👁 Show / hide password: every password box gets an eye button ───────────
function addPasswordEyes(root) {
  (root || document).querySelectorAll('input[type="password"]').forEach(input => {
    if (input.parentElement.classList.contains('pw-wrap')) return;
    const wrap = document.createElement('span');
    wrap.className = 'pw-wrap';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const eye = document.createElement('button');
    eye.type = 'button';
    eye.className = 'pw-eye';
    eye.textContent = '👁';
    eye.title = eye.ariaLabel = 'Show password';
    eye.onclick = () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      eye.textContent = show ? '🙈' : '👁';
      eye.title = eye.ariaLabel = show ? 'Hide password' : 'Show password';
      input.focus();
    };
    wrap.appendChild(eye);
  });
}
// Typed passwords go back to dots once they've been used
function hidePasswords() {
  document.querySelectorAll('.pw-wrap input').forEach(i => { i.type = 'password'; });
  document.querySelectorAll('.pw-eye').forEach(e => { e.textContent = '👁'; e.title = e.ariaLabel = 'Show password'; });
}
addPasswordEyes();

// ── Forgot password: ask for a code, then set a new password with it ─────────
function showForgot() {
  $('loginForm').hidden = true;
  $('forgotBox').hidden = false;
  $('fpUser').value = sv('loginUser');
  showForgotStep(1);
}
function showForgotStep(n) {
  $('fpStep1').hidden = n !== 1;
  $('fpStep2').hidden = n !== 2;
  $('fpError').textContent = '';
  setTimeout(() => $(n === 1 ? 'fpUser' : 'fpCode').focus(), 50);
}
function backToLogin(msg) {
  $('forgotBox').hidden = true;
  $('loginForm').hidden = false;
  $('loginError').textContent = msg || '';
  $('loginError').classList.toggle('ok', !!msg);
  ['fpCode', 'fpNew'].forEach(id => { $(id).value = ''; });
  hidePasswords();
  setTimeout(() => $(sv('loginUser') ? 'loginPass' : 'loginUser').focus(), 50);
}
async function sendResetCode(evt) {
  if (evt) evt.preventDefault();
  if (!requireOnline('reset a password')) return;
  const btn = $('fpSendBtn');
  btn.disabled = true;
  try {
    const res = await api('POST', '/password/forgot', { company: sv('loginCompany'), username: sv('fpUser') });
    $('fpSent').textContent = '✉️ ' + res.message + (res.preview_code ? ' (Website preview — your code is ' + res.preview_code + ')' : '');
    showForgotStep(2);
  } catch (e) { $('fpError').textContent = e.message; }
  finally { btn.disabled = false; }
}
async function finishReset(evt) {
  if (evt) evt.preventDefault();
  const btn = $('fpResetBtn');
  btn.disabled = true;
  $('fpError').textContent = '';
  try {
    await api('POST', '/password/reset', { company: sv('loginCompany'), username: sv('fpUser'), code: sv('fpCode'), new_password: $('fpNew').value });
    $('loginUser').value = sv('fpUser');
    $('loginPass').value = '';
    backToLogin('✅ Password changed — sign in with your new password.');
  } catch (e) { $('fpError').textContent = e.message; }
  finally { btn.disabled = false; }
}

// ── Company code: which company's data a sign-in opens. This phone remembers it. ──
const COMPANY_KEY = 'pk_company';
let COMPANY_INFO = storeGet(COMPANY_KEY);   // { code, name, home }

function rememberCompany(c) {
  if (!c || !c.code) return;
  COMPANY_INFO = c;
  storeSet(COMPANY_KEY, c);
  if ($('loginCompany')) $('loginCompany').value = c.code;
  storeSet(BRAND_KEY, { company_name: c.name || '' });   // the name at the top is this company's
  applyBranding(c.name);
}
async function companyCodeChanged() {
  const code = sv('loginCompany').toLowerCase();
  $('loginCompany').value = code;
  $('loginCompanyHint').textContent = '';
  if (!code) return;
  try {
    const res = await api('GET', '/branding?company=' + encodeURIComponent(code));
    if (res.found === false) { $('loginCompanyHint').textContent = '⚠️ No company with that code — check it with your administrator'; return; }
    applyBranding(res.company_name);
  } catch (e) { /* offline: checked when signing in */ }
}

function showLogin(msg) {
  if (COMPANY_INFO && COMPANY_INFO.code && !sv('loginCompany')) $('loginCompany').value = COMPANY_INFO.code;
  $('loginError').textContent = msg || '';
  $('loginError').classList.remove('ok');
  $('forgotBox').hidden = true;
  $('loginForm').hidden = false;
  $('loginOverlay').classList.add('open');
  setTimeout(() => $(sv('loginCompany') ? 'loginUser' : 'loginCompany').focus(), 50);
}

async function doLogin(evt) {
  if (evt) evt.preventDefault();
  const btn = $('loginBtn');
  btn.disabled = true;
  $('loginError').textContent = '';
  try {
    const res = await api('POST', '/login', { company: sv('loginCompany'), username: sv('loginUser'), password: $('loginPass').value });
    USER = res.user;
    storeSet('pk_user', USER);
    rememberCompany(res.company);
    $('loginPass').value = '';
    hidePasswords();
    $('loginOverlay').classList.remove('open');
    await startSession();
    toast('👋 Welcome, ' + displayName(USER));
  } catch (e) {
    $('loginError').textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

async function logout() {
  const waiting = outbox().length;
  if (waiting) {
    const ok = await showConfirmModal('Some saves have not been sent',
      `${waiting} day${waiting === 1 ? '' : 's'} saved on this phone ${waiting === 1 ? 'has' : 'have'} not reached the server yet. ` +
      'They stay on this phone and are sent the next time you sign in here.\n\nSign out anyway?');
    if (!ok) return;
  }
  try { await api('POST', '/logout'); } catch (e) { /* already signed out */ }
  USER = null;
  RECS = [];
  $('fOperator').value = '';
  try { localStorage.removeItem(CACHE_KEY); localStorage.removeItem('pk_user'); } catch (e) { /* ignore */ }
  closeAccount();
  closeDetail();
  closeAlerts();
  closeStatement();
  closeBin();
  ALERTS = []; CUSTOMERS = []; STATIONS = [];
  SUB = null; renderSubBanner();
  renderStationPickers();
  $('alertBtn').hidden = true; $('alertCount').hidden = true;
  clearFormForNewEntry();
  loadRecs();
  renderAnalytics();
  // The next person to sign in starts from the menu on today's date, not where the last one left off
  delete $('fDate').dataset.userEdited;
  applyTodayDate();
  openedFromMenu = false;
  try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
  showPage(null);
  showLogin();
}

const displayName = u => (u && (u.display_name || u.full_name || u.username)) || '';

// Lock the UI to what this user is allowed to do
// Cost prices, margins and profit are for managers and admins, not pump staff
const seesProfit = () => !!USER && USER.role !== 'staff';

function applyUserToUI() {
  document.body.classList.toggle('no-profit', !seesProfit());
  // Pump staff can't move days to the bin (the server refuses too), so they get no delete buttons
  document.body.classList.toggle('is-staff', !!USER && USER.role === 'staff');
  const isAdmin = USER && USER.role === 'admin';
  const fixed = USER && (USER.role === 'staff' || USER.role === 'manager') && USER.station;
  $('userBtn').textContent = '👤 ' + (USER ? displayName(USER) : 'Sign in');
  // The operator is whoever is signed in; the server records the same name on save
  $('fOperator').value = displayName(USER);
  const sel = $('fStation');
  if (fixed) sel.value = USER.station;
  sel.disabled = !!fixed;
  $('hStation').textContent = sel.value || 'Dashaj Kenya';
  $('filterStationBtn').style.display = fixed ? 'none' : '';
  if (fixed) $('filterStation').style.display = 'none';
  $('eraseAllBtn').style.display = isAdmin ? '' : 'none';
  $('binBtn').style.display = isAdmin ? '' : 'none';
  $('alertBtn').hidden = !canApprove();
  $('ncLimit').disabled = !canApprove();
  updateLockState();
}

// ── Edit locks: staff may change today's and yesterday's records only (server enforces) ─
function dateMinus(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() - days);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

// The saved record for the date and branch on screen, if there is one
function currentRecord() {
  return RECS.find(r => r.report_date === sv('fDate') && r.station === sv('fStation')) || null;
}

const canApprove = () => USER && (USER.role === 'manager' || USER.role === 'admin');

function lockReason(date, rec = currentRecord()) {
  if (!date) return '';
  if (date > todayLocal()) return "This date is in the future, so it can't be saved yet.";
  if (rec && rec.report_date === date && rec.approved_at)
    return '✅ This day was approved by ' + rec.approved_by + ' and is locked. An admin must reopen it to make changes.';
  if (USER && USER.role === 'staff' && date < dateMinus(todayLocal(), 1))
    return '🔒 This day is locked. Staff can change today\'s and yesterday\'s records only — ask an admin to change it.';
  return '';
}

function updateLockState() {
  const reason = lockReason(sv('fDate'));
  const banner = $('lockBanner');
  if (banner) { banner.textContent = reason; banner.hidden = !reason; }
  document.querySelectorAll('[data-save-btn]').forEach(b => { b.disabled = !!reason; b.title = reason; });
  const rec = currentRecord();
  const approveBtn = $('approveDayBtn');
  if (approveBtn) approveBtn.hidden = !(rec && !rec.approved_at && canApprove());
}

// ── Day approval: a manager (own branch) or admin locks a day; only admins reopen ─
async function setApproval(id, approve) {
  if (!requireOnline(approve ? 'approve the day' : 'reopen the day')) return false;
  if (approve) {
    const ok = await showConfirmModal('Approve and lock this day?',
      'Once approved, nobody can change or delete this day until an admin reopens it.');
    if (!ok) return false;
  }
  try {
    await api('POST', '/records/' + id + '/' + (approve ? 'approve' : 'reopen'), {});
    toast(approve ? '✅ Day approved and locked' : '🔓 Day reopened');
    await refreshRecs();
    updateLockState();
    return true;
  } catch (e) { toast('⚠️ ' + e.message, true); return false; }
}

async function approveCurrentDay() {
  const rec = currentRecord();
  if (!rec) { toast('Save the day first, then approve it', true); return; }
  await setApproval(rec.id, true);
}

async function approveDetail(approve) {
  if (DETAIL_ID === null) return;
  const id = DETAIL_ID;
  if (await setApproval(id, approve)) openDetail(null, id);
}

async function logoutOtherDevices() {
  if (!requireOnline('sign out other devices')) return;
  try {
    const { signed_out } = await api('POST', '/me/logout-all', {});
    toast(signed_out ? `✅ Signed out on ${signed_out} other device${signed_out === 1 ? '' : 's'}` : 'No other devices were signed in');
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function signOutUser(id, name) {
  const ok = await showConfirmModal('Sign out ' + name + '?', name + ' will be signed out on every device and must sign in again.');
  if (!ok) return;
  try {
    await api('POST', '/users/' + id + '/logout', {});
    toast('✅ ' + name + ' signed out everywhere');
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

// ── Pumps: three petrol, three diesel and one kerosene (same list as the server) ─
const PUMPS = [['p1', 'petrol'], ['p2', 'petrol'], ['p3', 'petrol'],
               ['d1', 'diesel'], ['d2', 'diesel'], ['d3', 'diesel'], ['k1', 'kero']];
const PUMP_READINGS = ['open', 'close', 'sales_open', 'sales_close'];
const FUEL_LABEL = { petrol: 'Petrol', diesel: 'Diesel', kero: 'Kerosene' };
const pumpName = id => 'Pump ' + id.toUpperCase();
const pumpsOf = fuel => PUMPS.filter(p => p[1] === fuel).map(p => p[0]);
const pumpField = (id, reading) => `pump_${id}_${reading}`;   // also the input's id

// Each fuel box gets a block of meter inputs per pump
document.querySelectorAll('.pumps[data-fuel]').forEach(box => {
  const box_inputs = (id, reading, label) => `<div class="ig${reading === 'rtt' ? ' rtt' : ''}"><label for="${pumpField(id, reading)}">${label}</label>
    <input type="number" id="${pumpField(id, reading)}" placeholder="0.00" step="0.01" oninput="calc()"></div>`;
  box.innerHTML = pumpsOf(box.dataset.fuel).map(id => `<div class="pump">
    <div class="pump-head"><span class="pump-name">⛽ ${pumpName(id)}</span><span class="pump-sold" id="pump_${id}_sold"></span></div>
    <div class="fuel-row">
      ${box_inputs(id, 'open', 'Opening Litres Meter (L)')}${box_inputs(id, 'close', 'Closing Litres Meter (L)')}
      ${box_inputs(id, 'sales_open', 'Opening Sales Meter (KES)')}${box_inputs(id, 'sales_close', 'Closing Sales Meter (KES)')}
      ${box_inputs(id, 'rtt', 'RTT — returned to tank (L), if any')}
    </div></div>`).join('');
});

// What one pump moved: closing − opening (nothing until its closing reading is in)
function pumpMoved(id, kind) {
  return Math.max(0, r2(fv(pumpField(id, kind + 'close')) - fv(pumpField(id, kind + 'open'))));
}
// Fuel returned to tank (RTT) went through the meters but wasn't sold (same rule as the server)
const PRICE_INPUT = { petrol: 'pPrice', diesel: 'dPrice', kero: 'kPrice' };
const pumpRtt = id => Math.max(0, fv(pumpField(id, 'rtt')));
const pumpFuel = id => (PUMPS.find(p => p[0] === id) || [])[1];
function pumpSold(id, kind) {
  const returned = pumpRtt(id) * (kind ? fv(PRICE_INPUT[pumpFuel(id)]) : 1);
  return Math.max(0, r2(pumpMoved(id, kind) - returned));
}
// A fuel's totals over its pumps: litres, KES on the sales meters, and the summed readings
function fuelMeters(fuel) {
  const ids = pumpsOf(fuel);
  const sum = reading => r2(ids.reduce((s, id) => s + fv(pumpField(id, reading)), 0));
  return {
    litres: r2(ids.reduce((s, id) => s + pumpSold(id, ''), 0)),
    sales: r2(ids.reduce((s, id) => s + pumpSold(id, 'sales_'), 0)),
    rtt: r2(ids.reduce((s, id) => s + pumpRtt(id), 0)),
    hasSales: ids.some(id => fv(pumpField(id, 'sales_open')) || fv(pumpField(id, 'sales_close'))),
    open: sum('open'), close: sum('close'), sales_open: sum('sales_open'), sales_close: sum('sales_close'),
  };
}

// ── Change history (shown in a record's details) ─────────────────────────────
const FIELD_LABELS = {
  report_date: 'Date', station: 'Branch', shift: 'Shift',
  petrol_open: 'Petrol opening meter', petrol_close: 'Petrol closing meter', petrol_price: 'Petrol price',
  petrol_cost: 'Petrol cost', petrol_sales_open: 'Petrol opening sales meter', petrol_sales_close: 'Petrol closing sales meter',
  diesel_open: 'Diesel opening meter', diesel_close: 'Diesel closing meter', diesel_price: 'Diesel price',
  diesel_cost: 'Diesel cost', diesel_sales_open: 'Diesel opening sales meter', diesel_sales_close: 'Diesel closing sales meter',
  kero_open: 'Kerosene opening meter', kero_close: 'Kerosene closing meter', kero_price: 'Kerosene price',
  kero_cost: 'Kerosene cost', kero_sales_open: 'Kerosene opening sales meter', kero_sales_close: 'Kerosene closing sales meter',
  petrol_dip_open: 'Petrol opening dip', petrol_delivered: 'Petrol delivered', petrol_dip_close: 'Petrol closing dip',
  diesel_dip_open: 'Diesel opening dip', diesel_delivered: 'Diesel delivered', diesel_dip_close: 'Diesel closing dip',
  kero_dip_open: 'Kerosene opening dip', kero_delivered: 'Kerosene delivered', kero_dip_close: 'Kerosene closing dip',
  mpesa_amount: 'M-Pesa', mpesa_txns: 'M-Pesa transactions', cash_amount: 'Cash', credit_amount: 'Credit sales',
  card_amount: 'Card', float_amount: 'Opening float', banked_amount: 'Cash banked', rtt_note: 'Reason for RTT',
  ...Object.fromEntries(PUMPS.map(([id]) => [pumpField(id, 'rtt'), pumpName(id) + ' returned to tank (L)'])),
  ...Object.fromEntries(PUMPS.flatMap(([id]) => [['open', 'opening meter'], ['close', 'closing meter'],
    ['sales_open', 'opening sales meter'], ['sales_close', 'closing sales meter']]
    .map(([x, what]) => [pumpField(id, x), pumpName(id) + ' ' + what]))),
  exp_wages: 'Wages', exp_elec: 'Electricity', exp_water: 'Water', exp_maint: 'Maintenance',
  exp_lubes: 'Lubricants stock', exp_misc: 'Miscellaneous', misc_items: 'Miscellaneous items',
  gas_items: 'Gas & lubricant sales', invoices: 'Credit invoices', mpesa_till: 'M-Pesa till',
  mpesa_ref: 'M-Pesa ref', credit_customer: 'Credit customer', kra_pin: 'KRA PIN', kra_business: 'Business name',
  kra_period: 'Tax period', kra_branch: 'KRA branch', kra_etr: 'ETR number', kra_return_type: 'Return type',
  kra_remarks: 'Remarks', deliveries: 'Deliveries', etims_sales: 'Declared on eTIMS'
};
const ACTION_LABELS = { create: 'Created', update: 'Changed', delete: 'Moved to bin', restore: 'Restored from bin',
  purge: 'Deleted for good', approve: 'Approved and locked', reopen: 'Reopened',
  payments: 'Payments received updated', etims: 'eTIMS report imported', 'etims-removed': 'eTIMS import removed' };

function histValue(v) {
  if (Array.isArray(v)) return v.length + ' item' + (v.length === 1 ? '' : 's');
  if (v === null || v === undefined || v === '') return '—';
  return typeof v === 'number' ? fmt(v) : String(v);
}

async function loadHistory(id) {
  const box = $('rdHistory');
  box.innerHTML = '<div class="m-row"><span>Loading…</span></div>';
  try {
    const { history } = await api('GET', '/records/' + id + '/history');
    if (DETAIL_ID !== Number(id)) return;
    box.innerHTML = history.slice().reverse().map(h => `
      <div class="m-row">
        <span class="hist-head">${esc(ACTION_LABELS[h.action] || h.action)} by ${esc(h.by)} · ${esc(new Date(h.at).toLocaleString(LOCALE))}</span>
        ${h.changes.map(ch => `<span class="hist-change">${esc(FIELD_LABELS[ch.field] || ch.field)}: <b>${esc(histValue(ch.before))}</b> → <b>${esc(histValue(ch.after))}</b></span>`).join('')}
      </div>`).join('') || '<div class="m-row"><span>No history yet.</span></div>';
  } catch (e) {
    box.innerHTML = `<div class="m-row"><span>${esc(ONLINE ? e.message : 'History needs an internet connection.')}</span></div>`;
  }
}

// ── Bin (admin): restore or delete records for good ──────────────────────────
async function openBin() {
  $('binOverlay').classList.add('open');
  const list = $('binList');
  list.innerHTML = '<div class="m-row"><span>Loading…</span></div>';
  try {
    const { records } = await api('GET', '/bin');
    list.innerHTML = records.map(r => `
      <div class="m-row" style="align-items:center;gap:10px;flex-wrap:wrap">
        <span>${esc(r.report_date)} · ${esc(r.station)}<br>
          <small style="color:var(--mut)">KES ${fmt(r.gross_revenue)} · moved by ${esc(r.deleted_by || '—')} · ${esc(new Date(r.deleted_at).toLocaleString(LOCALE))}</small></span>
        <span style="display:flex;gap:6px">
          <button class="btn btn-b btn-xs" onclick="restoreFromBin(${Number(r.id)})">↩ Restore</button>
          <button class="btn btn-r btn-xs" onclick="purgeFromBin(${Number(r.id)}, '${esc(r.report_date)}')">Delete for good</button>
        </span>
      </div>`).join('') || '<div class="m-row"><span>The bin is empty.</span></div>';
  } catch (e) {
    list.innerHTML = `<div class="m-row"><span style="color:var(--red)">${esc(e.message)}</span></div>`;
  }
}
function closeBin() { $('binOverlay').classList.remove('open'); }

async function restoreFromBin(id) {
  try {
    await api('POST', '/bin/' + id + '/restore', {});
    toast('↩ Record restored');
    await refreshRecs();
    openBin();
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function purgeFromBin(id, date) {
  const ok = await showConfirmModal('Delete for good?', 'The ' + date + ' record will be removed from the bin. Its change history is kept.');
  if (!ok) return;
  try {
    await api('DELETE', '/bin/' + id);
    toast('🗑️ Deleted for good');
    openBin();
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function loadTaxRates() {
  try {
    TAX = { ...TAX, ...(await api('GET', '/tax-rates')) };
    storeSet('pk_tax_v1', TAX);
  } catch (e) { const cached = storeGet('pk_tax_v1'); if (cached) TAX = { ...TAX, ...cached }; }
}

async function startSession() {
  loadSubscription();
  await loadStations();
  await loadTaxRates();
  applyUserToUI();
  await syncFromServer();
  flushOutbox();
  refreshAlerts();
  loadCustomers();
  loadRecs();
  renderAnalytics();
  loadRecordForDateAndStation();
}

function openAccount() {
  if (!USER) { showLogin(); return; }
  const isAdmin = USER.role === 'admin';
  $('acctName').textContent = displayName(USER);
  $('meFullName').value = USER.full_name || '';
  $('meEmail').value = USER.email || '';
  $('mePhone').value = USER.phone || '';
  $('acctRole').textContent = isAdmin ? 'Administrator — all branches'
    : USER.role === 'manager' ? 'Branch Manager — ' + USER.station
    : 'Staff — ' + (USER.station || 'all branches');
  updateMeSummary();
  document.querySelectorAll('.lang-mini button').forEach(b => b.classList.toggle('on', b.dataset.lang === LANG));
  // Start with every section folded, so the page is short
  document.querySelectorAll('#accountOverlay details.acct-sec').forEach(d => { d.open = false; });
  ['pwCurrent', 'pwNew'].forEach(id => $(id).value = '');
  ['adminGroup', 'companySec', 'stationsSec', 'usersSec', 'alertSettingsSec', 'taxSec', 'backupSec'].forEach(id => { $(id).hidden = !isAdmin; });
  renderSubSection();
  if (isAdmin) {
    const code = COMPANY_INFO && COMPANY_INFO.code;
    $('coCodeNote').hidden = !code;
    $('ownerLink').hidden = !USER.owner;
    if (code) $('coCodeNote').innerHTML = `🔑 Company code: <b translate="no">${esc(code)}</b> — everyone types it when signing in on a new phone.`;
    $('coName').value = COMPANY;
    $('coSum').textContent = COMPANY || 'Not set — Dashaj Kenya shows at the top';
    MP_EDITING = null; renderStationsAdmin(); loadMpesaStatus();
    showAddUser(false); loadUsers();
    loadAlertSettings(); loadTaxSettings();
    BK_SHOW_ALL = false; loadBackups();
  }
  $('accountOverlay').classList.add('open');
}
// One section open at a time
document.querySelectorAll('#accountOverlay details.acct-sec').forEach(d => d.addEventListener('toggle', () => {
  if (d.open) document.querySelectorAll('#accountOverlay details.acct-sec').forEach(o => { if (o !== d) o.open = false; });
}));

function updateMeSummary() {
  const bits = [USER.full_name ? 'Name set' : 'No full name yet',
                USER.email ? '✉️ email' : 'no email', USER.phone ? '📱 phone' : 'no phone'];
  const reachable = USER.email || USER.phone;
  // Without an email or phone, a forgotten password needs the admin — nudge people to add one
  $('meSum').textContent = reachable ? bits.join(' · ') : '⚠️ Add an email or phone, so you can reset a forgotten password';
  $('meSum').style.color = reachable ? '' : 'var(--acc2)';
}

async function saveMyDetails() {
  if (!requireOnline('save your details')) return;
  try {
    await api('POST', '/me/name', { full_name: sv('meFullName') });
    USER = (await api('POST', '/me/contact', { email: sv('meEmail'), phone: sv('mePhone') })).user;
    storeSet('pk_user', USER);
    applyUserToUI();
    $('acctName').textContent = displayName(USER);
    $('meEmail').value = USER.email || '';
    $('mePhone').value = USER.phone || '';
    updateMeSummary();
    if (USER.role === 'admin') loadUsers();
    $('meSec').open = false;
    toast('✅ Your details are saved');
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

function showAddUser(on) {
  $('nuForm').hidden = !on;
  $('nuOpenRow').hidden = on;
  if (on) setTimeout(() => $('nuFullName').focus(), 50);
}
function closeAccount() { $('accountOverlay').classList.remove('open'); }

async function saveMyContact() {
  if (!requireOnline('save your email and phone')) return;
  try {
    USER = (await api('POST', '/me/contact', { email: sv('meEmail'), phone: sv('mePhone') })).user;
    storeSet('pk_user', USER);
    $('meEmail').value = USER.email || '';
    $('mePhone').value = USER.phone || '';
    if (USER.role === 'admin') loadUsers();
    toast('✅ Email & phone saved');
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function saveMyName() {
  if (!requireOnline('change your name')) return;
  try {
    USER = (await api('POST', '/me/name', { full_name: sv('meFullName') })).user;
    storeSet('pk_user', USER);
    applyUserToUI();
    $('acctName').textContent = displayName(USER);
    toast('✅ Name saved — ' + displayName(USER));
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function changePassword() {
  if (!requireOnline('change your password')) return;
  try {
    await api('POST', '/me/password', { current_password: $('pwCurrent').value, new_password: $('pwNew').value });
    ['pwCurrent','pwNew'].forEach(id => $(id).value = '');
    hidePasswords();
    $('pwSec').open = false;
    toast('🔑 Password changed');
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

// ── Credit customers who paid off their accounts at this branch on this day ──
let DEBT_DAY = null;   // { station, date, payments, count, total }

async function loadDebtPayments() {
  const station = sv('fStation'), date = sv('fDate');
  if (!USER || !station || !date || !ONLINE) { renderDebtPayments(); return; }
  try {
    const res = await api('GET', '/credit/received?station=' + encodeURIComponent(station) + '&date=' + date);
    if (sv('fStation') !== station || sv('fDate') !== date) return;
    DEBT_DAY = { station, date, ...res };
  } catch (e) { /* offline: keep what we had */ }
  renderDebtPayments();
  calc();
}

function renderDebtPayments() {
  const box = $('debtRx');
  const d = DEBT_DAY && DEBT_DAY.station === sv('fStation') && DEBT_DAY.date === sv('fDate') ? DEBT_DAY : null;
  if (!d || !d.count) { box.hidden = true; return; }
  box.hidden = false;
  box.innerHTML = `<div class="mp-head"><span>💵 Paid on credit accounts today:</span>
      <span class="mp-total">KES ${fmt(d.total)}</span><span style="color:var(--mut)">(${d.count} payment${d.count === 1 ? '' : 's'})</span></div>
    <div class="m-sub" style="margin:6px 0 0">This money is in today's cash / M-Pesa / card but isn't today's sales — the check below allows for it.</div>
    <details><summary>Show who paid</summary>
      ${d.payments.map(p => `<div class="m-row"><span translate="no">${esc(p.customer)} · ${esc(p.method)}${p.reference ? ' · ' + esc(p.reference) : ''}</span>
        <span>KES ${fmt(p.amount)}</span></div>`).join('')}
    </details>`;
}

// ── M-Pesa: payments Safaricom reported for the branch and day on screen ──────
let MP_DAY = null;   // { station, date, payments, count, total }

async function loadMpesaPayments() {
  const station = sv('fStation'), date = sv('fDate');
  if (!USER || !station || !date || !ONLINE) { MP_DAY = null; renderMpesaReceived(); return; }
  try {
    const res = await api('GET', '/mpesa/payments?station=' + encodeURIComponent(station) + '&date=' + date);
    if (sv('fStation') !== station || sv('fDate') !== date) return;       // moved on meanwhile
    MP_DAY = { station, date, ...res };
    // A new day with nothing typed yet starts from Safaricom's figures
    if (res.count && !$('fMpesa').value && !$('fMpesa').readOnly && !lockReason(date)) {
      $('fMpesa').value = res.total;
      if (!$('fMpesaTxn').value) $('fMpesaTxn').value = res.count;
      if (!$('fMpesaRef').value) $('fMpesaRef').value = res.payments[res.payments.length - 1].trans_id;
      if (!$('fMpesaTill').value) $('fMpesaTill').value = res.payments[0].shortcode || '';
      calc();
    }
  } catch (e) { MP_DAY = null; }
  renderMpesaReceived();
}

function renderMpesaReceived() {
  const box = $('mpReceived');
  if (!MP_DAY || !MP_DAY.count) { box.hidden = true; return; }
  const typed = fv('fMpesa'), diff = r2(typed - MP_DAY.total);
  const match = Math.abs(diff) < 1
    ? '<span style="color:var(--acc)">✅ Matches the amount above</span>'
    : `<span style="color:var(--red)">⚠️ The amount above is KES ${fmt(Math.abs(diff))} ${diff > 0 ? 'more' : 'less'}</span>`;
  const time = p => (p.paid_at || '').slice(11, 16);
  box.hidden = false;
  box.innerHTML = `<div class="mp-head">
      <span>📲 Safaricom reported <b>${MP_DAY.count}</b> payment${MP_DAY.count === 1 ? '' : 's'}:</span>
      <span class="mp-total">KES ${fmt(MP_DAY.total)}</span>${match}
      ${Math.abs(diff) >= 1 && !lockReason(MP_DAY.date) ? '<button class="btn btn-o btn-xs" onclick="useMpesaTotal()">Use this total</button>' : ''}
    </div>
    <details><summary>Show each payment</summary>
      ${MP_DAY.payments.slice().reverse().map(p => `<div class="m-row"><span translate="no">${esc(time(p))} · ${esc(p.name || 'Customer')} · ${esc(p.trans_id)}</span>
        <span>KES ${fmt(p.amount)}</span></div>`).join('')}
    </details>`;
}

function useMpesaTotal() {
  if (!MP_DAY) return;
  $('fMpesa').value = MP_DAY.total;
  $('fMpesaTxn').value = MP_DAY.count;
  calc();
  renderMpesaReceived();
}
$('fMpesa').addEventListener('input', renderMpesaReceived);

// Account → Branches: each branch's till or paybill number, and connecting it to Safaricom
let MP_STATUS = null, MP_EDITING = null;

async function loadMpesaStatus() {
  try { MP_STATUS = await api('GET', '/mpesa/status'); } catch (e) { MP_STATUS = null; }
  $('mpStatus').innerHTML = !MP_STATUS ? ''
    : MP_STATUS.configured
      ? `📲 M-Pesa is connected to Safaricom's <b>${MP_STATUS.env === 'production' ? 'live' : 'test (sandbox)'}</b> system.`
      : '📲 M-Pesa isn\'t set up on the server yet (PK_MPESA_CONSUMER_KEY and PK_MPESA_CONSUMER_SECRET — see README).';
  renderStationsAdmin();
}

const tillOf = name => (MP_STATUS && MP_STATUS.branches.find(b => b.station === name)) || null;

function tillLabel(name) {
  const t = tillOf(name);
  if (!t || !t.shortcode) return '';
  return ` <small style="color:var(--mut)">· 📲 ${t.type === 'paybill' ? 'Paybill' : 'Till'} ${esc(t.shortcode)}
    ${t.registered_at ? '✅' : '<span style="color:var(--acc2)">(not connected yet)</span>'}</small>`;
}

function tillEditor(name) {
  const t = tillOf(name) || {};
  return `<div class="m-row" style="flex-wrap:wrap;gap:8px">
      <span style="width:100%" translate="no">📲 ${esc(name)} — M-Pesa number</span>
      <input type="text" id="mpCode" inputmode="numeric" maxlength="7" value="${esc(t.shortcode || '')}" placeholder="Till or paybill number" style="flex:1;min-width:140px">
      <select id="mpType" style="min-width:110px"><option value="till"${t.type !== 'paybill' ? ' selected' : ''}>Till (Buy Goods)</option>
        <option value="paybill"${t.type === 'paybill' ? ' selected' : ''}>Paybill</option></select>
      <span style="display:flex;gap:6px;flex-wrap:wrap">
        <button class="btn btn-g btn-sm" onclick="saveTill()">Save</button>
        ${t.shortcode && MP_STATUS && MP_STATUS.configured ? '<button class="btn btn-b btn-sm" onclick="connectTill()">🔗 Connect to Safaricom</button>' : ''}
        ${t.shortcode && MP_STATUS && MP_STATUS.configured && MP_STATUS.env === 'sandbox' ? '<button class="btn btn-o btn-sm" onclick="testPayment()">🧪 Test payment</button>' : ''}
        <button class="btn btn-o btn-sm" onclick="MP_EDITING=null;renderStationsAdmin()">Close</button>
      </span></div>`;
}

async function saveTill() {
  if (!requireOnline('save the M-Pesa number')) return;
  try {
    await api('PUT', '/stations/' + encodeURIComponent(MP_EDITING) + '/mpesa', { shortcode: sv('mpCode'), type: sv('mpType') });
    toast('✅ M-Pesa number saved — now tap Connect to Safaricom');
    await loadMpesaStatus();
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function connectTill() {
  if (!requireOnline('connect to Safaricom')) return;
  try {
    await api('POST', '/stations/' + encodeURIComponent(MP_EDITING) + '/mpesa/register', {});
    toast('✅ Connected — Safaricom will now report every payment to this number');
    await loadMpesaStatus();
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function testPayment() {
  if (!requireOnline('send a test payment')) return;
  try {
    await api('POST', '/mpesa/simulate', { station: MP_EDITING, amount: 10 });
    toast('🧪 Test payment of KES 10 sent — it shows on the Payments page within a minute');
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

// ── Branches: added by the admin; every branch picker is filled from this list ─
let STATIONS = [];
const STATIONS_KEY = 'pk_stations_v1';

async function loadStations() {
  try {
    STATIONS = (await api('GET', '/stations')).stations || [];
    storeSet(STATIONS_KEY, { user: USER && USER.username, stations: STATIONS });
  } catch (e) {
    const cache = storeGet(STATIONS_KEY);              // offline: the list from the last sync
    STATIONS = cache && USER && cache.user === USER.username ? cache.stations || [] : [];
  }
  renderStationPickers();
}

function renderStationPickers() {
  const opt = n => `<option value="${esc(n)}" translate="no">${esc(n)}</option>`;
  const fill = (id, first) => {
    const sel = $(id), keep = sel.value;
    sel.innerHTML = first + STATIONS.map(opt).join('');
    if (STATIONS.includes(keep) || (keep === '' && first)) sel.value = keep;
  };
  fill('fStation', STATIONS.length ? '' : '<option value="">— No branch yet —</option>');
  fill('filterStation', '<option value="">All Branches</option>');
  fill('nuStation', '<option value="">All branches</option>');
  $('priceStations').innerHTML = STATIONS.map(n =>
    `<label class="chk"><input type="checkbox" name="priceStation" value="${esc(n)}"> <span translate="no">${esc(n)}</span></label>`).join('');
  $('hStation').textContent = sv('fStation') || 'Dashaj Kenya';
  const note = $('noBranchNote');
  note.hidden = !USER || STATIONS.length > 0;
  note.textContent = USER && USER.role === 'admin'
    ? '🏪 No branches yet. Add your first branch under 👤 Account → Branches, then you can start recording.'
    : '🏪 No branches have been set up yet. Ask the admin to add your branch.';
}

let RENAMING = null;   // the branch whose name is being edited in Account → Branches

function renderStationsAdmin() {
  $('stationsList').innerHTML = STATIONS.length
    ? STATIONS.map(n => n === MP_EDITING ? tillEditor(n) : n === RENAMING
      ? `<div class="m-row" style="gap:8px;flex-wrap:wrap">
          <input type="text" id="rsName" maxlength="60" value="${esc(n)}" style="flex:1;min-width:160px" translate="no"
                 onkeydown="if(event.key==='Enter')renameStation();if(event.key==='Escape')cancelRename()">
          <span style="display:flex;gap:6px"><button class="btn btn-g btn-sm" onclick="renameStation()">Save</button>
          <button class="btn btn-o btn-sm" onclick="cancelRename()">Cancel</button></span></div>`
      : `<div class="m-row" style="flex-wrap:wrap;gap:6px"><span translate="no">🏪 ${esc(n)}${tillLabel(n)}</span>
        <span style="display:flex;gap:6px;flex-wrap:wrap">
          <button class="btn btn-o btn-sm" onclick="MP_EDITING=this.dataset.name;RENAMING=null;renderStationsAdmin()" data-name="${esc(n)}">📲 M-Pesa</button>
          <button class="btn btn-o btn-sm" onclick="startRename(this.dataset.name)" data-name="${esc(n)}">✏️ Rename</button>
          <button class="btn btn-r btn-sm" onclick="removeStation(this.dataset.name)" data-name="${esc(n)}">Remove</button>
        </span></div>`).join('')
    : '<div class="m-sub" style="margin:0">No branches yet — add the first one below.</div>';
  $('stSum').textContent = STATIONS.length ? `${STATIONS.length} branch${STATIONS.length === 1 ? '' : 'es'}: ${STATIONS.join(', ')}` : 'No branches yet — add one';
  if (RENAMING && $('rsName')) { $('rsName').focus(); $('rsName').select(); }
}

function startRename(name) { RENAMING = name; MP_EDITING = null; renderStationsAdmin(); }
function cancelRename() { RENAMING = null; renderStationsAdmin(); }

async function renameStation() {
  if (!requireOnline('rename a branch')) return;
  const old = RENAMING;
  try {
    const res = await api('PUT', '/stations/' + encodeURIComponent(old), { name: sv('rsName') });
    RENAMING = null;
    STATIONS = res.stations;
    storeSet(STATIONS_KEY, { user: USER.username, stations: STATIONS });
    // Keep everything that pointed at the old name on the new one
    const onOld = ['fStation', 'filterStation', 'nuStation'].filter(id => $(id).value === old);
    renderStationPickers();
    onOld.forEach(id => { $(id).value = res.station; });
    $('hStation').textContent = sv('fStation') || 'Dashaj Kenya';
    renderStationsAdmin();
    await syncFromServer();
    loadRecs(); loadUsers(); applyUserToUI(); loadRecordForDateAndStation(); loadMpesaStatus();
    toast(res.station === old ? '✅ Branch name unchanged' : '✅ Branch renamed — ' + old + ' → ' + res.station);
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function addStation() {
  if (!requireOnline('add a branch')) return;
  try {
    const res = await api('POST', '/stations', { name: sv('nsName') });
    $('nsName').value = '';
    STATIONS = res.stations;
    storeSet(STATIONS_KEY, { user: USER.username, stations: STATIONS });
    renderStationPickers(); renderStationsAdmin();
    if (STATIONS.length === 1) { applyUserToUI(); loadRecordForDateAndStation(); }
    toast('✅ Branch added — ' + res.station);
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function removeStation(name) {
  if (!requireOnline('remove a branch')) return;
  const ok = await showConfirmModal('Remove branch?', 'Remove ' + name + '? This only works while no saved days or users belong to it.');
  if (!ok) return;
  try {
    STATIONS = (await api('DELETE', '/stations/' + encodeURIComponent(name))).stations;
    storeSet(STATIONS_KEY, { user: USER.username, stations: STATIONS });
    renderStationPickers(); renderStationsAdmin(); applyUserToUI(); loadRecordForDateAndStation();
    toast('🗑️ Branch removed — ' + name);
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

let USERS = [], EDITING_CONTACT = null;

async function loadUsers() {
  try {
    USERS = (await api('GET', '/users')).users;
    renderUsers();
  } catch (e) {
    $('usersList').innerHTML = `<div class="m-row"><span style="color:var(--red)">${esc(e.message)}</span></div>`;
  }
}

function renderUsers() {
  const list = $('usersList');
  const n = r => USERS.filter(u => u.role === r).length;
  $('usSum').textContent = `${USERS.length} user${USERS.length === 1 ? '' : 's'} · ${n('admin')} admin · ${n('manager')} manager · ${n('staff')} staff`;
  {
    const users = USERS;
    list.innerHTML = users.map(u => u.id === EDITING_CONTACT ? `
      <div class="m-row" style="flex-wrap:wrap;gap:8px">
        <span style="width:100%" translate="no">${esc(displayName(u))} — email &amp; phone for password resets</span>
        <input type="email" id="ucEmail" value="${esc(u.email || '')}" placeholder="Email" style="flex:1;min-width:150px">
        <input type="tel" id="ucPhone" value="${esc(u.phone || '')}" placeholder="Phone, e.g. 0712 345 678" style="flex:1;min-width:150px">
        <span style="display:flex;gap:6px"><button class="btn btn-g btn-sm" onclick="saveUserContact(${u.id})">Save</button>
        <button class="btn btn-o btn-sm" onclick="EDITING_CONTACT=null;renderUsers()">Cancel</button></span>
      </div>` : `
      <div class="m-row" style="align-items:center;gap:8px">
        <span translate="no">${esc(displayName(u))} <small style="color:var(--mut)">· ${u.full_name ? esc(u.username) + ' · ' : ''}${esc(u.role)}${u.station ? ' · ' + esc(u.station) : ''}${u.email ? ' · ✉️' : ''}${u.phone ? ' · 📱' : ''}</small></span>
        <span style="display:flex;gap:6px">
          <button class="btn btn-o btn-xs" title="Email &amp; phone for password resets" onclick="EDITING_CONTACT=${u.id};renderUsers()">📇</button>
          <button class="btn btn-o btn-xs" title="Reset password" onclick="resetUserPassword(${u.id}, '${esc(u.username)}')">🔑</button>
          ${u.id === USER.id ? '' : `<button class="btn btn-o btn-xs" title="Sign out on every device" onclick="signOutUser(${u.id}, '${esc(u.username)}')">⎋</button>`}
          ${u.id === USER.id ? '' : `<button class="btn btn-r btn-xs" onclick="deleteUser(${u.id}, '${esc(u.username)}')">✕</button>`}
        </span>
      </div>`).join('');
  }
}

async function saveUserContact(id) {
  if (!requireOnline('save contact details')) return;
  try {
    await api('PUT', '/users/' + id + '/contact', { email: sv('ucEmail'), phone: sv('ucPhone') });
    EDITING_CONTACT = null;
    toast('✅ Email & phone saved');
    loadUsers();
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function addUser() {
  if (!requireOnline('add users')) return;
  try {
    await api('POST', '/users', {
      username: sv('nuName'), password: $('nuPass').value, full_name: sv('nuFullName'),
      role: sv('nuRole'), station: sv('nuStation'), email: sv('nuEmail'), phone: sv('nuPhone')
    });
    toast('✅ User ' + sv('nuName') + ' added');
    ['nuName','nuPass','nuFullName','nuEmail','nuPhone'].forEach(id => $(id).value = '');
    showAddUser(false);
    hidePasswords();
    loadUsers();
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function resetUserPassword(id, name) {
  const password = prompt('New password for ' + name + ' (at least 8 characters):');
  if (!password) return;
  try {
    await api('POST', '/users/' + id + '/password', { password });
    toast('🔑 Password reset for ' + name);
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function deleteUser(id, name) {
  const ok = await showConfirmModal('Delete user?', name + ' will no longer be able to sign in.');
  if (!ok) return;
  try {
    await api('DELETE', '/users/' + id);
    toast('🗑️ User ' + name + ' deleted');
    loadUsers();
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

let COMP = {};   // last computed values
let RECS = [];   // saved records
let INVOICES = []; // today's credit invoices (customer, car reg, phone, company)
let MISC_ITEMS = []; // today's itemised miscellaneous expenses (name, amount)
let GAS_ITEMS = [];  // today's itemised gases & lubricants sales (name, category, qty, price)
let DELIVERIES = []; // today's fuel deliveries (fuel, supplier, note, truck, ordered, received, dips)
let ATTENDANTS = []; // today's cash per attendant (name, expected sales, cash, M-Pesa)
let CUSTOMERS = [];  // credit accounts, for the invoice form
let RECEIPTS = [];   // today's receipt photos (label, amount, upload_id)

// ── Main computation — mirrors C++ engine exactly ────────────────────────────
function compute() {
  // Gases & Lubricants (itemised revenue)
  const gasLubeRev = r2(GAS_ITEMS.reduce((sum, i) => sum + (i.qty * i.price), 0));
  const gasRevOnly  = r2(GAS_ITEMS.filter(i => i.category === 'Gas').reduce((s,i)=>s+(i.qty*i.price),0));
  const lubeRevOnly = r2(GAS_ITEMS.filter(i => i.category === 'Lubricant').reduce((s,i)=>s+(i.qty*i.price),0));

  // Fuel
  const PM = fuelMeters('petrol'), DM = fuelMeters('diesel'), KM = fuelMeters('kero');
  const pL = PM.litres, dL = DM.litres, kL = KM.litres;
  const pRev = r2(pL * fv('pPrice')), dRev = r2(dL * fv('dPrice')), kRev = r2(kL * fv('kPrice'));
  const pFC  = r2(pL * fv('pCost')),  dFC  = r2(dL * fv('dCost')),  kFC  = r2(kL * fv('kCost'));
  const pMgn = r2(pRev - pFC), dMgn = r2(dRev - dFC), kMgn = r2(kRev - kFC);
  const totalL   = r2(pL + dL + kL);
  const grossRev = r2(pRev + dRev + kRev + gasLubeRev);
  const totalFC  = r2(pFC + dFC + kFC);

  // Pump sales meter (the pump's own KES counter) — cross-check against calculated revenue
  const pPumpSales = PM.sales, dPumpSales = DM.sales, kPumpSales = KM.sales;
  const totalPumpSales = r2(pPumpSales + dPumpSales + kPumpSales);
  const pPumpVariance = r2(pRev - pPumpSales);
  const dPumpVariance = r2(dRev - dPumpSales);
  const kPumpVariance = r2(kRev - kPumpSales);
  const pumpHasData = PM.hasSales || DM.hasSales || KM.hasSales;

  // Tank dip reconciliation: Expected Stock = Opening Dip + Deliveries − Litres Sold (pump meters)
  const pDipOpen = fv('pDipOpen'), pDelivered = fv('pDelivered'), pDipClose = fv('pDipClose');
  const dDipOpen = fv('dDipOpen'), dDelivered = fv('dDelivered'), dDipClose = fv('dDipClose');
  const kDipOpen = fv('kDipOpen'), kDelivered = fv('kDelivered'), kDipClose = fv('kDipClose');

  const pExpectedStock = r2(pDipOpen + pDelivered - pL);
  const dExpectedStock = r2(dDipOpen + dDelivered - dL);
  const kExpectedStock = r2(kDipOpen + kDelivered - kL);

  const pDipVariance = r2(pDipClose - pExpectedStock);
  const dDipVariance = r2(dDipClose - dExpectedStock);
  const kDipVariance = r2(kDipClose - kExpectedStock);

  // A variance only means something once the closing dip has been taken
  const pDipHasData = pDipClose > 0;
  const dDipHasData = dDipClose > 0;
  const kDipHasData = kDipClose > 0;

  // Payments
  const mpesa = fv('fMpesa'), cash = fv('fCash');
  const credit = fv('fCredit'), card = fv('fCard');
  const collected = r2(mpesa + cash + credit + card);
  // Credit customers paying off their accounts here today put extra money in the till (or on the
  // till number) that isn't today's sales (same rule as the server)
  const debtIn    = DEBT_DAY && DEBT_DAY.station === sv('fStation') && DEBT_DAY.date === sv('fDate') ? DEBT_DAY.total : 0;
  const variance  = r2(grossRev + debtIn - collected);
  const mpesaPct  = grossRev > 0 ? r2(mpesa / grossRev * 100) : 0;
  const cashPct   = grossRev > 0 ? r2(cash  / grossRev * 100) : 0;
  const otherPct  = grossRev > 0 ? r2((credit+card) / grossRev * 100) : 0;
  const float_ = fv('fFloat'), banked = fv('fBanked');
  const tillBal = r2(cash + float_ - banked);

  // Expenses
  const totalExp = r2(fv('eWages')+fv('eElec')+fv('eWater')+fv('eMaint')+fv('eLubes')+fv('eMisc'));

  // Profit
  const totalCost  = r2(totalFC + totalExp);
  const netProfit  = r2(grossRev - totalCost);
  const profitMgn  = grossRev > 0 ? r2(netProfit / grossRev * 100) : 0;
  const revPerL    = totalL > 0 ? r2(grossRev / totalL) : 0;
  const profitPerL = totalL > 0 ? r2(netProfit / totalL) : 0;

  // VAT payable = output VAT on sales − input VAT on fuel bought with a supplier's eTIMS invoice
  // (same rule as the server)
  const vatRate    = num(TAX.vat_rate_pct) / 100;
  const exVat      = r2(grossRev / (1 + vatRate));
  const outputVAT  = r2(grossRev - exVat);
  let inputVat = 0, inputVatRisk = 0;
  DELIVERIES.forEach(d => {
    const vat = num(d.vat_amount) || num(d.invoice_amount) * vatRate / (1 + vatRate);
    if (String(d.etims_invoice || '').trim()) inputVat += vat; else inputVatRisk += vat;
  });
  inputVat = r2(inputVat); inputVatRisk = r2(inputVatRisk);
  const totalTax  = r2(outputVAT - inputVat);
  const etims = fv('fEtims'), etimsGap = etims > 0 ? r2(grossRev - etims) : 0;

  return {
    pL,dL,kL,totalL,pRev,dRev,kRev,pFC,dFC,kFC,pMgn,dMgn,kMgn,
    gasLubeRev,gasRevOnly,lubeRevOnly,
    pPumpSales,dPumpSales,kPumpSales,totalPumpSales,
    pPumpVariance,dPumpVariance,kPumpVariance,pumpHasData,
    pExpectedStock,dExpectedStock,kExpectedStock,
    pDipVariance,dDipVariance,kDipVariance,
    pDipHasData,dDipHasData,kDipHasData,
    grossRev,totalFC,totalExp,totalCost,netProfit,profitMgn,revPerL,profitPerL,
    mpesa,cash,credit,card,collected,variance,debtIn,mpesaPct,cashPct,otherPct,tillBal,
    exVat,outputVAT,totalTax,
    vatRate,inputVat,inputVatRisk,etims,etimsGap
  };
}

let debounceTimer = null;
function calc() {
  clearTimeout(debounceTimer);
  setStatus('calc');
  debounceTimer = setTimeout(() => {
    COMP = compute();
    updateUI();
    checkOpenings();
    setStatus('ok');
  }, 120);
}

// ── Update every UI element ───────────────────────────────────────────────────
// ── Show/hide and colour the pump-sales-meter cross-check row for one fuel ────
function updatePumpCheckRow(prefix, pumpSales, variance, hasData) {
  const row = $(prefix + 'PumpCheckRow');
  if (!row) return;

  if (!hasData) {
    row.style.display = 'none';
    return;
  }
  row.style.display = 'flex';

  $(prefix + 'PumpSales').textContent = 'KES ' + fmt(pumpSales);

  const varEl = $(prefix + 'PumpVariance');
  const labelEl = $(prefix + 'PumpVarianceLabel');
  varEl.textContent = 'KES ' + fmt(variance);

  if (Math.abs(variance) < 1) {
    labelEl.textContent = '✅ Matches Pump: ';
    varEl.style.color = 'var(--acc)';
  } else if (Math.abs(variance) < 50) {
    labelEl.textContent = '⚠️ Variance: ';
    varEl.style.color = 'var(--acc2)';
  } else {
    labelEl.textContent = '🚨 Variance: ';
    varEl.style.color = 'var(--red)';
  }
}

// ── Show/hide and colour the tank dip reconciliation row for one fuel ────────
function updateDipRow(prefix, sold, expectedStock, variance, hasData) {
  const soldEl = $(prefix + 'DipSold');
  const expEl  = $(prefix + 'DipExpected');
  if (soldEl) soldEl.textContent = fmtL(sold) + ' L';
  if (expEl)  expEl.textContent  = fmtL(expectedStock) + ' L';

  const row = $(prefix + 'DipVarianceRow');
  if (!row) return;

  if (!hasData) {
    row.style.display = 'none';
    return;
  }
  row.style.display = 'flex';

  const varEl = $(prefix + 'DipVariance');
  const labelEl = $(prefix + 'DipVarianceLabel');
  varEl.textContent = fmtL(variance) + ' L';

  if (Math.abs(variance) < 10) {
    labelEl.textContent = '✅ Within Tolerance: ';
    varEl.style.color = 'var(--acc)';
  } else if (variance < 0) {
    labelEl.textContent = '🚨 Stock Short (possible leak/theft): ';
    varEl.style.color = 'var(--red)';
  } else {
    labelEl.textContent = '⚠️ Stock Surplus: ';
    varEl.style.color = 'var(--acc2)';
  }
}

function updateUI() {
  const c = COMP;

  // Fuel tab
  $('pLit').textContent = fmtL(c.pL)+' L'; $('pRev').textContent = 'KES '+fmt(c.pRev); $('pMgn').textContent = 'KES '+fmt(c.pMgn);
  $('dLit').textContent = fmtL(c.dL)+' L'; $('dRev').textContent = 'KES '+fmt(c.dRev); $('dMgn').textContent = 'KES '+fmt(c.dMgn);
  $('kLit').textContent = fmtL(c.kL)+' L'; $('kRev').textContent = 'KES '+fmt(c.kRev); $('kMgn').textContent = 'KES '+fmt(c.kMgn);
  $('pPriceTag').textContent = fv('pPrice').toFixed(2);
  $('dPriceTag').textContent = fv('dPrice').toFixed(2);
  $('kPriceTag').textContent = fv('kPrice').toFixed(2);

  // Pump sales meter cross-check rows (only shown once sales-meter values are entered)
  updatePumpCheckRow('p', c.pPumpSales, c.pPumpVariance, fuelMeters('petrol').hasSales);
  updatePumpCheckRow('d', c.dPumpSales, c.dPumpVariance, fuelMeters('diesel').hasSales);
  updatePumpCheckRow('k', c.kPumpSales, c.kPumpVariance, fuelMeters('kero').hasSales);
  // Litres each pump sold, beside its name
  PUMPS.forEach(([id]) => {
    const litres = pumpSold(id, ''), rtt = pumpRtt(id);
    $('pump_' + id + '_sold').textContent = (litres > 0 ? fmtL(litres) + ' L sold' : '') + (rtt > 0 ? ' · ' + fmtL(rtt) + ' L RTT' : '');
  });
  const rttAll = r2(PUMPS.reduce((t, [id]) => t + pumpRtt(id), 0));
  $('rttBox').hidden = !(rttAll > 0 || sv('fRttNote'));
  $('rttTotal').textContent = rttAll > 0 ? fmtL(rttAll) + ' L returned' : '';

  // Attendants' sales follow their pumps' readings
  updateAttendantFigures();

  // Tank dip reconciliation rows
  updateDipRow('p', c.pL, c.pExpectedStock, c.pDipVariance, c.pDipHasData);
  updateDipRow('d', c.dL, c.dExpectedStock, c.dDipVariance, c.dDipHasData);
  updateDipRow('k', c.kL, c.kExpectedStock, c.kDipVariance, c.kDipHasData);

  // Summary cards
  $('cRev').textContent   = 'KES '+fmt(c.grossRev);
  $('cRevSub').textContent= c.gasLubeRev > 0
    ? `Fuel: KES ${fmt(c.pRev+c.dRev+c.kRev)} + Gas/Lube: KES ${fmt(c.gasLubeRev)}`
    : `P: ${fmtL(c.pL)}L | D: ${fmtL(c.dL)}L | K: ${fmtL(c.kL)}L`;
  $('cLit').textContent   = fmt(c.totalL);
  $('cLitSub').textContent= `Petrol ${fmtL(c.pL)}L · Diesel ${fmtL(c.dL)}L · Kero ${fmtL(c.kL)}L`;
  $('cMpesa').textContent = 'KES '+fmt(c.mpesa);
  $('cMpesaSub').textContent = `${c.mpesaPct.toFixed(1)}% of sales · ${fv('fMpesaTxn')|0} txns`;
  $('cCash').textContent  = 'KES '+fmt(c.cash);
  $('cExp').textContent   = 'KES '+fmt(c.totalExp);
  $('cExpSub').textContent= `Wages+Util+Misc: KES ${fmt(c.totalExp)}`;
  $('cProfit').textContent= 'KES '+fmt(c.netProfit);
  $('cMarginSub').textContent = `Margin: ${c.profitMgn.toFixed(1)}%`;
  // KRA's VAT is inside the pump price: sales = price before VAT + 16% of it
  $('cKra').textContent   = 'KES '+fmt(c.outputVAT);
  $('cKraSub').textContent= `${r2(c.vatRate * 100)}% of KES ${fmt(c.exVat)} (sales before VAT)`;
  $('cTax').textContent   = 'KES '+fmt(c.totalTax);
  $('cTaxSub').textContent= `KES ${fmt(c.outputVAT)} − KES ${fmt(c.inputVat)}`;
  $('cRevPerL').textContent = 'KES '+fmt(c.revPerL);
  $('cProfPerL').textContent = `Profit/L: KES ${fmt(c.profitPerL)}`;

  // Profit card colour
  $('profCard').style.setProperty('--c', c.netProfit >= 0 ? '#b57bee' : '#e05252');

  // Profit box
  $('pvRev').textContent  = 'KES '+fmt(c.grossRev);
  $('pvFuelCost').textContent = '− KES '+fmt(c.totalFC);
  $('pvExpenses').textContent = '− KES '+fmt(c.totalExp);
  $('pvProfit').textContent = 'KES '+fmt(c.netProfit);
  $('pvProfit').style.color = c.netProfit >= 0 ? 'var(--acc)' : 'var(--red)';
  $('pvMargin').textContent = `Margin: ${c.profitMgn.toFixed(1)}%`;

  // Variance: sales (+ money paid on credit accounts) against money collected — on Fuel Entry and Payments
  const v = c.variance, gap = Math.abs(v);
  const [cls, msg] = gap < 0.5 ? ['ok', '✅ Sales vs Collected: Balanced']
    : gap < 10000 ? ['warn', `⚠️ Sales vs Collected: KES ${fmt(gap)} ${v > 0 ? 'short' : 'over'} — check the cash, M-Pesa, credit and card entries`]
    : ['bad', `🚨 Sales vs Collected: KES ${fmt(gap)} ${v > 0 ? 'short' : 'over'} — investigate`];
  ['varBar', 'payVarBar'].forEach(id => { $(id).className = 'var-bar ' + cls; $(id).textContent = msg; });
  $('payVarSums').textContent = `Should be in: KES ${fmt(c.grossRev + c.debtIn)} (sales KES ${fmt(c.grossRev)}` +
    (c.debtIn ? ` + paid on credit accounts KES ${fmt(c.debtIn)}` : '') + `) · Collected: KES ${fmt(c.collected)} ` +
    `(M-Pesa ${fmt(c.mpesa)} + cash ${fmt(c.cash)} + credit ${fmt(c.credit)} + card ${fmt(c.card)})`;

  // Payments tab
  $('pMpesaPct').textContent = c.mpesaPct.toFixed(1)+'%';
  $('pCashPct').textContent  = c.cashPct.toFixed(1)+'%';
  $('pOtherPct').textContent = c.otherPct.toFixed(1)+'%';
  $('pCollected').textContent = 'KES '+fmt(c.collected);
  $('fTillBal').value = c.tillBal.toFixed(2);

  // Expenses tab
  $('eTotalDisp').textContent = 'KES '+fmt(c.totalExp);
  $('eRevPerL').textContent   = 'KES '+fmt(c.revPerL);
  $('eProfPerL').textContent  = 'KES '+fmt(c.profitPerL);
  $('eProfPerL').style.color  = c.profitPerL >= 0 ? 'var(--acc)' : 'var(--red)';
  $('eSalesRef').textContent  = 'KES '+fmt(c.grossRev);
  $('eExpRef').textContent    = 'KES '+fmt(c.totalExp);
  $('eSalesAfterExp').textContent = 'KES '+fmt(r2(c.grossRev - c.totalExp));
  $('eSalesAfterExp').style.color = (c.grossRev - c.totalExp) >= 0 ? 'var(--acc)' : 'var(--red)';

  // KRA tab
  $('kExVat').textContent  = 'KES '+fmt(c.exVat);
  $('kVat').textContent    = 'KES '+fmt(c.outputVAT);
  $('kInclVat').textContent= 'KES '+fmt(c.grossRev);
  $('kTotalTax').textContent = 'KES '+fmt(c.totalTax);
  $('kInVat').textContent    = 'KES '+fmt(c.inputVat);
  $('kInVatRisk').textContent = 'KES '+fmt(c.inputVatRisk);
  $('kVatRate').textContent  = String(num(TAX.vat_rate_pct));
  $('kRatesNote').textContent = `VAT ${num(TAX.vat_rate_pct)}%`;
  // eTIMS: everything sold should have been declared
  const ec = $('kEtimsCheck');
  if (!c.etims) {
    ec.innerHTML = c.grossRev > 0 ? '⚠️ Enter the total from the ETR daily (Z) report plus any eTIMS portal invoices for today.' : '';
    ec.style.color = 'var(--acc2)';
  } else if (c.etimsGap > 1) {
    ec.innerHTML = `⚠️ KES ${fmt(c.etimsGap)} of today's sales (KES ${fmt(c.grossRev)}) hasn't been declared on eTIMS.`;
    ec.style.color = 'var(--red)';
  } else {
    ec.innerHTML = c.etimsGap < -1 ? `✅ Declared KES ${fmt(-c.etimsGap)} more than the pumps sold (e.g. gas or lubricant invoices).`
      : '✅ Everything sold today has been declared on eTIMS.';
    ec.style.color = 'var(--acc)';
  }
}

// ── Status pill ───────────────────────────────────────────────────────────────
function setStatus(s) {
  const el = $('enginePill');
  if (s === 'ok') {
    el.className = 'status-pill ok';
    el.innerHTML = '<span class="dot pulse"></span> Engine Active';
  } else if (s === 'calc') {
    el.className = 'status-pill calc';
    el.innerHTML = '<span class="spin"></span> Calculating…';
  }
}

// ── Tabs ──────────────────────────────────────────────────────────────────────
// ── Receipt photos ────────────────────────────────────────────────────────────
// Shrink a phone photo to at most 1600px on the long side as a JPEG before upload
function shrinkPhoto(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.8));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That file is not a photo')); };
    img.src = url;
  });
}

async function addReceipt() {
  const file = $('rcFile').files[0];
  if (!file) { toast('⚠️ Choose or take a photo first', true); return; }
  if (!requireOnline('upload photos')) return;
  const btn = $('rcBtn');
  btn.disabled = true; btn.textContent = 'Uploading…';
  try {
    const data = await shrinkPhoto(file);
    const up = await api('POST', '/uploads', { data, station: sv('fStation') });
    RECEIPTS.push({ id: Date.now(), label: sv('rcLabel'), amount: fv('rcAmount'), upload_id: up.id });
    $('rcFile').value = ''; $('rcAmount').value = '';
    renderReceipts();
    toast('📷 Photo added — click 💾 Save to keep it with this day');
  } catch (e) {
    toast('⚠️ ' + e.message, true);
  } finally {
    btn.disabled = false; btn.textContent = '📷 Add Photo';
  }
}

function deleteReceipt(id) {
  RECEIPTS = RECEIPTS.filter(r => r.id !== id);
  renderReceipts();
}

const receiptTile = (r, canDelete) => {
  // The website preview keeps photos in the browser and supplies its own address for them
  const src = window.pkUploadUrl ? window.pkUploadUrl(r.upload_id) : '/api/uploads/' + encodeURIComponent(r.upload_id);
  return `<div class="receipt">
    <a href="${src}" target="_blank" rel="noopener"><img src="${src}" alt="${esc(r.label)}" loading="lazy"></a>
    <div class="cap"><span title="${esc(r.label)}">${esc(r.label)}${r.amount ? ' · KES ' + fmt(r.amount) : ''}</span>
      ${canDelete ? `<button class="btn btn-r btn-xs" onclick="deleteReceipt(${Number(r.id)})">✕</button>` : ''}</div>
  </div>`;
};

function renderReceipts() {
  const list = $('receiptsList');
  if (!list) return;
  list.innerHTML = RECEIPTS.length ? RECEIPTS.map(r => receiptTile(r, true)).join('')
    : '<div style="font-family:var(--mono);font-size:.74rem;color:var(--mut)">No photos for this day yet.</div>';
}

// ── Cash per attendant ────────────────────────────────────────────────────────
// Pumps given to attendants today (a pump is one attendant's for the day)
const attendantPumps = a => String(a.pumps || '').split(',').map(p => p.trim().toLowerCase()).filter(p => pumpFuel(p));
// Sales on an attendant's pumps (less fuel returned to tank), less credit invoices they served —
// the same rule as the server, which works it out again on save
function attendantSales(a) {
  const ids = attendantPumps(a);
  if (!ids.length) return num(a.expected);
  const sales = ids.reduce((s, id) => s + pumpSold(id, '') * fv(PRICE_INPUT[pumpFuel(id)]), 0);
  const credit = INVOICES.filter(i => String(i.attendant || '').trim().toLowerCase() === String(a.name || '').trim().toLowerCase())
    .reduce((s, i) => s + num(i.amount), 0);
  return r2(sales - credit);
}

function addAttendant() {
  const name = sv('atName');
  if (!name) { toast('⚠️ Enter the attendant\'s name', true); $('atName').focus(); return; }
  if (ATTENDANTS.some(a => a.name.trim().toLowerCase() === name.toLowerCase())) {
    toast('⚠️ ' + name + ' is already on today\'s list', true); return;
  }
  // Added by hand = no pumps (pumps come only from the manager's assignments)
  ATTENDANTS.push({ id: Date.now(), name, pumps: '', expected: fv('atExpected'), cash: fv('atCash'), mpesa: fv('atMpesa'), card: fv('atCard') });
  ['atName','atExpected','atCash','atMpesa','atCard'].forEach(id => $(id).value = '');
  renderAttendants();
  $('atName').focus();
}

function deleteAttendant(id) {
  ATTENDANTS = ATTENDANTS.filter(a => String(a.id) !== String(id));
  renderAttendants();
  renderRoster();
}

const attKey = a => String(a.id).replace(/[^A-Za-z0-9_-]/g, '_');

// Money an attendant handed in, typed in their row (updates the figures without rebuilding the row)
function setAttMoney(id, field, value) {
  const a = ATTENDANTS.find(x => String(x.id) === String(id));
  if (!a) return;
  a[field] = num(value);
  updateAttendantFigures();
}

// Rows: name, pumps, sales, and boxes for cash / M-Pesa / card handed in
function renderAttendants() {
  const list = $('attendantsList');
  if (!list) return;
  const isStaff = USER && USER.role === 'staff';
  const money = (a, f, label) => `<label>${label} <input type="number" step="0.01" value="${a[f] ? num(a[f]) : ''}" placeholder="0"
      oninput="setAttMoney('${esc(String(a.id))}','${f}',this.value)"></label>`;
  list.innerHTML = ATTENDANTS.length ? ATTENDANTS.map(a => {
    const ids = attendantPumps(a), k = attKey(a);
    return `<div class="item-row">
      <span class="grow"><b translate="no">${esc(a.name)}</b>${ids.length ? ' <small>⛽ ' + ids.map(i => i.toUpperCase()).join(' · ') + '</small>' : ''}
        <br><small>${t("Sales")} <span id="att-exp-${k}">KES 0</span>${ids.length ? ' (from pumps)' : ' (typed)'}</small>
        <div class="att-money">${money(a, 'cash', t('Cash'))}${money(a, 'mpesa', 'M-Pesa')}${money(a, 'card', 'Card')}</div></span>
      <span id="att-state-${k}"></span>
      ${isStaff && ids.length ? '' : `<button class="btn btn-r btn-xs" onclick="deleteAttendant('${esc(String(a.id))}')">✕</button>`}
    </div>`;
  }).join('') : '<div style="font-family:var(--mono);font-size:.74rem;color:var(--mut)">No attendants for this day yet.</div>';
  // Suggest names used on earlier days and the branch's staff
  const names = [...new Set(RECS.flatMap(r => (r.attendants || []).map(a => a.name)).concat((ROSTER && ROSTER.names) || []).filter(Boolean))].sort();
  $('atNames').innerHTML = names.map(n => `<option value="${esc(n)}"></option>`).join('');
  // Credit invoices can say which attendant served the customer
  const sel = $('invAttendant'), keep = sel.value;
  sel.innerHTML = '<option value="">— not set —</option>' + ATTENDANTS.map(a => `<option translate="no">${esc(a.name)}</option>`).join('');
  sel.value = ATTENDANTS.some(a => a.name === keep) ? keep : '';
  updateAttendantFigures();
}

// Sales and short / over for each attendant, kept up to date as readings come in
function updateAttendantFigures() {
  let short = 0, over = 0;
  ATTENDANTS.forEach(a => {
    if (attendantPumps(a).length) a.expected = attendantSales(a);
    const diff = num(a.cash) + num(a.mpesa) + num(a.card) - num(a.expected), k = attKey(a);
    if (diff < 0) short -= diff; else over += diff;
    if ($('att-exp-' + k)) $('att-exp-' + k).textContent = 'KES ' + fmt(num(a.expected));
    if ($('att-state-' + k)) $('att-state-' + k).innerHTML = Math.abs(diff) < 1 ? '<b class="ok">Balanced</b>'
      : diff < 0 ? `<b class="bad">Short KES ${fmt(-diff)}</b>` : `<b>Over KES ${fmt(diff)}</b>`;
  });
  $('atCount').textContent = ATTENDANTS.length;
  $('atShort').textContent = 'KES ' + fmt(short);
  $('atOver').textContent = 'KES ' + fmt(over);
  // Pumps that sold fuel but no attendant has
  const taken = {};
  ATTENDANTS.forEach(a => attendantPumps(a).forEach(id => { taken[id] = a.name; }));
  const loose = PUMPS.filter(([id]) => !taken[id] && pumpSold(id, '') > 0).map(([id]) => `${id.toUpperCase()} (${fmtL(pumpSold(id, ''))} L)`);
  $('atUnassigned').hidden = !loose.length || !Object.keys(taken).length;
  $('atUnassigned').textContent = loose.length ? '⚠️ Sold fuel but not given to any attendant: ' + loose.join(', ') : '';
}

// ── Pump assignments: the branch manager or admin decides who works which pump ──
let ROSTER = null;   // { station, assignments: {p1: name}, set_at, set_by, names }
const ROSTER_KEY = 'pk_roster_v1';

async function loadRoster() {
  const station = sv('fStation');
  if (!USER || !station) { ROSTER = null; return; }
  const cache = storeGet(ROSTER_KEY) || {};
  try {
    ROSTER = await api('GET', '/roster?station=' + encodeURIComponent(station));
    storeSet(ROSTER_KEY, { ...cache, [station]: ROSTER });
  } catch (e) { ROSTER = cache[station] || { station, assignments: {}, names: [] }; }
}

// What applies to the day on screen: its attendants' pumps
function dayAssignments() {
  const out = {};
  ATTENDANTS.forEach(a => attendantPumps(a).forEach(id => { out[id] = a.name; }));
  return out;
}

// Give each attendant the pumps in `assign`; anyone in it who isn't on the day yet is added
function applyAssignmentsToDay(assign) {
  const pumpsOf = {};
  PUMPS.forEach(([id]) => { const n = (assign[id] || '').trim(); if (n) (pumpsOf[n.toLowerCase()] = pumpsOf[n.toLowerCase()] || [n, []])[1].push(id); });
  ATTENDANTS.forEach(a => {
    const key = String(a.name || '').trim().toLowerCase();
    a.pumps = pumpsOf[key] ? pumpsOf[key][1].join(',') : '';
    delete pumpsOf[key];
  });
  Object.values(pumpsOf).forEach(([name, ids]) =>
    ATTENDANTS.push({ id: 'pumps-' + ids.join('-'), name, pumps: ids.join(','), expected: 0, cash: 0, mpesa: 0, card: 0 }));
  renderAttendants();
  renderRoster();
}

function renderRoster() {
  const canEdit = canApprove();               // branch managers and admins
  const assign = dayAssignments();
  $('rosterGrid').innerHTML = PUMPS.map(([id]) => `<div class="roster-row"><b>${id.toUpperCase()}</b>${canEdit
    ? `<input type="text" id="ros-${id}" list="atNames" value="${esc(assign[id] || '')}" placeholder="nobody" autocomplete="off">`
    : `<span translate="no">${esc(assign[id] || '—')}</span>`}</div>`).join('');
  $('rosterActions').hidden = !canEdit;
  const by = ROSTER && ROSTER.set_by ? `Set by ${ROSTER.set_by} · ${new Date(ROSTER.set_at).toLocaleDateString(LOCALE)}` : 'Not set yet';
  $('rosterNote').textContent = canEdit ? by + ' — stays in force until changed' : by + ' — only the branch manager or an admin can change it';
}

async function saveRoster() {
  if (!requireOnline('save pump assignments')) return;
  const assignments = {};
  PUMPS.forEach(([id]) => { const v = sv('ros-' + id); if (v) assignments[id] = v; });
  try {
    ROSTER = { ...(ROSTER || {}), ...(await api('PUT', '/roster', { station: sv('fStation'), assignments })) };
    applyAssignmentsToDay(assignments);
    toast(currentRecord() ? '✅ Pump assignments saved — tap 💾 Save to apply them to this day too'
      : '✅ Pump assignments saved — they apply from today until changed');
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

// ── Credit accounts ───────────────────────────────────────────────────────────
async function loadCustomers() {
  if (!USER || !ONLINE) return;
  try { CUSTOMERS = (await api('GET', '/customers')).customers; } catch (e) { return; }
  const sel = $('invAccount'), keep = sel.value;
  // Settled one-time customers drop out of the list; anyone who still owes stays in it
  sel.innerHTML = '<option value="">— One-time customer —</option>' + CUSTOMERS.filter(c => !c.one_time || c.balance > 0).map(c =>
    `<option value="${Number(c.id)}" translate="no">${esc(c.name)}${c.company ? ' · ' + esc(c.company) : ''}${c.one_time ? ' · one-time' : ''}</option>`).join('');
  sel.value = keep;
  pickInvoiceAccount();
}

function pickInvoiceAccount() {
  const c = CUSTOMERS.find(x => String(x.id) === sv('invAccount'));
  if (!c) {
    $('invAccountNote').textContent = 'A one-time account is made for this name when the day is saved, so the invoice is tracked until paid. Add their phone number.';
    return;
  }
  $('invCustomer').value = c.name; $('invCompany').value = c.company || ''; $('invPhone').value = c.phone || '';
  $('invAccountNote').textContent = `Balance KES ${fmt(c.balance)}` + (c.credit_limit ? ` of KES ${fmt(c.credit_limit)} limit` : ' · no limit set');
}

let SHOW_CLOSED = false;    // the Credit page lists closed accounts only when asked

async function renderCreditPage() {
  await loadCustomers();
  renderUnpaid();
  let closed = [];
  if (SHOW_CLOSED) {
    try { closed = (await api('GET', '/customers?closed=1')).customers.filter(c => c.closed); } catch (e) { /* offline */ }
  }
  $('closedToggle').textContent = SHOW_CLOSED ? 'Hide closed accounts' : 'Show closed accounts';
  // One-time customers show only while they owe something; closed accounts only when asked
  const shown = CUSTOMERS.filter(c => !c.one_time || c.balance > 0).concat(closed);
  const owed = CUSTOMERS.reduce((s, c) => s + Math.max(0, c.balance), 0);
  $('creditTotals').textContent = `${shown.length} account${shown.length === 1 ? '' : 's'} · KES ${fmt(owed)} owed`;
  $('customersBody').innerHTML = shown.length ? shown.map(c => `
    <tr style="cursor:pointer" onclick="openStatement(${Number(c.id)})">
      <td translate="no">${esc(c.name)}${c.one_time ? ' <span class="badge by">One-time</span>' : ''}${c.closed ? ' <span class="badge br">🔒 Closed</span>' : ''}</td><td translate="no">${esc(c.company || '—')}</td><td translate="no">${esc(c.phone || '—')}</td>
      <td class="num ${c.over_limit ? 'bad' : ''}">KES ${fmt(c.balance)}</td>
      <td class="num">${c.credit_limit ? 'KES ' + fmt(c.credit_limit) : '—'}</td>
      <td>${c.over_limit ? '<span class="badge br">Over limit</span>' : ''}</td>
    </tr>`).join('')
    : `<tr><td colspan="6" style="color:var(--mut)">${ONLINE ? 'No credit accounts yet — add one below.' : 'Credit accounts need an internet connection.'}</td></tr>`;
}

async function renderUnpaid() {
  const body = $('unpaidBody');
  const empty = msg => `<div style="font-family:var(--mono);font-size:.74rem;color:var(--mut)">${msg}</div>`;
  let res;
  try { res = await api('GET', '/credit/unpaid'); }
  catch (e) { body.innerHTML = empty(esc(ONLINE ? e.message : 'Needs an internet connection.')); return; }
  const late = res.invoices.filter(i => res.overdue_days > 0 && i.age_days >= res.overdue_days).length;
  $('unpaidTotals').textContent = `${res.count} unpaid · KES ${fmt(res.total)}` + (late ? ` · ${late} overdue` : '');
  // One stacked row per invoice, so it fits a phone: who and what on the left, how much and how old on the right
  body.innerHTML = res.invoices.length ? res.invoices.map(i => {
    const overdue = res.overdue_days > 0 && i.age_days >= res.overdue_days;
    const extra = [i.car_reg, i.phone].filter(Boolean).map(esc).join(' · ');
    return `<div class="item-row" style="cursor:pointer${overdue ? ';border-color:rgba(224,82,82,.5)' : ''}" onclick="openStatement(${Number(i.customer_id)})">
      <span class="grow"><b translate="no">${esc(i.customer)}</b>${i.one_time ? ' <span class="badge by">One-time</span>' : ''}
        ${extra ? `<br><small translate="no">${extra}</small>` : ''}
        <br><small>Issued by <span translate="no">${esc(i.issued_by || '—')}</span> · <span translate="no">${esc(i.station)}</span>${i.invoice_no ? ' · ' + esc(i.invoice_no) : ''}</small></span>
      <span style="text-align:right;margin-left:auto"><b>KES ${fmt(i.unpaid)}</b>${i.unpaid < i.amount ? `<br><small>of ${fmt(i.amount)}</small>` : ''}
        <br><small class="${overdue ? 'bad' : ''}">${overdue ? '⚠️ ' : ''}${i.age_days} day${i.age_days === 1 ? '' : 's'} · ${esc(niceDate(i.date))}</small></span>
    </div>`;
  }).join('') : empty('✅ Every credit invoice has been paid.');
}

async function addCustomer() {
  if (!requireOnline('add a credit account')) return;
  try {
    const { customer } = await api('POST', '/customers', { name: sv('ncName'), company: sv('ncCompany'),
      phone: sv('ncPhone'), credit_limit: fv('ncLimit') });
    ['ncName','ncCompany','ncPhone','ncLimit'].forEach(id => $(id).value = '');
    toast('✅ Account added for ' + customer.name);
    renderCreditPage();
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

let STATEMENT_ID = null;

async function openStatement(id) {
  STATEMENT_ID = id;
  $('payDate').value = todayLocal(); $('payDate').max = todayLocal();
  $('payBranch').textContent = sv('fStation') || '—';
  $('stBody').innerHTML = '<tr><td colspan="6">Loading…</td></tr>';
  $('statementOverlay').classList.add('open');
  try {
    const { customer, entries } = await api('GET', '/customers/' + id + '/statement');
    $('stName').textContent = customer.name;
    $('stSub').textContent = [customer.company, customer.phone].filter(Boolean).join(' · ') +
      ` — balance KES ${fmt(customer.balance)}` + (customer.credit_limit ? ` · limit KES ${fmt(customer.credit_limit)}` : '') +
      (customer.closed ? ` · 🔒 Closed ${customer.closed_at.slice(0, 10)} by ${customer.closed_by}` : '');
    // Admins close a settled account (or reopen a closed one); a closed account takes no payments
    STATEMENT_CLOSED = customer.closed;
    $('stCloseBtn').hidden = !(USER && USER.role === 'admin');
    $('stCloseBtn').textContent = customer.closed ? '🔓 Reopen Account' : '🔒 Close Account';
    $('stCloseBtn').className = 'btn ' + (customer.closed ? 'btn-g' : 'btn-r');
    $('stPaySec').hidden = customer.closed;
    $('stLimitSec').hidden = !canApprove();
    $('stLimit').value = customer.credit_limit || ''; $('stPhone').value = customer.phone || '';
    const isAdmin = USER && USER.role === 'admin';
    $('stBody').innerHTML = entries.length ? entries.map(e => `<tr>
      <td>${esc(e.date)}</td>
      <td class="num ${e.amount < 0 ? 'ok' : ''}">${e.amount < 0 ? '− ' : ''}KES ${fmt(Math.abs(e.amount))}</td>
      <td class="num">KES ${fmt(e.balance)}</td>
      <td translate="no">${e.type === 'invoice' ? '🧾 ' : '💵 '}${esc(e.detail || (e.type === 'invoice' ? 'Invoice' : 'Payment'))}</td>
      <td translate="no">${esc(e.station || '—')}</td>
      <td>${e.type === 'payment' && isAdmin ? `<button class="btn btn-r btn-xs" title="Void this payment" onclick="voidPayment(${Number(e.payment_id)})">✕</button>` : ''}</td>
    </tr>`).join('') : '<tr><td colspan="6" style="color:var(--mut)">No invoices or payments yet.</td></tr>';
  } catch (e) {
    $('stBody').innerHTML = `<tr><td colspan="6" style="color:var(--red)">${esc(e.message)}</td></tr>`;
  }
}
function closeStatement() { $('statementOverlay').classList.remove('open'); STATEMENT_ID = null; }

let STATEMENT_CLOSED = false;

async function toggleAccountClosed() {
  if (!requireOnline('close or reopen an account')) return;
  const closing = !STATEMENT_CLOSED;
  if (closing) {
    const ok = await showConfirmModal('Close this account?', 'It disappears from the account list and can\'t be invoiced or paid into. ' +
      'Its invoices and payments stay in the records, and you can reopen it from "Show closed accounts".');
    if (!ok) return;
  }
  try {
    await api('POST', '/customers/' + STATEMENT_ID + (closing ? '/close' : '/reopen'), {});
    toast(closing ? '🔒 Account closed' : '🔓 Account reopened');
    openStatement(STATEMENT_ID);
    renderCreditPage();
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function recordPayment() {
  if (!requireOnline('record a payment')) return;
  try {
    await api('POST', '/customers/' + STATEMENT_ID + '/payments', { amount: fv('payAmount'),
      method: sv('payMethod'), reference: sv('payRef'), paid_on: sv('payDate'), station: sv('fStation') });
    ['payAmount','payRef'].forEach(id => $(id).value = '');
    toast('💵 Payment recorded');
    loadDebtPayments();
    openStatement(STATEMENT_ID);
    renderCreditPage();
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function voidPayment(pid) {
  const ok = await showConfirmModal('Void this payment?', 'It will no longer count towards the balance. The record of it is kept.');
  if (!ok) return;
  try {
    await api('POST', '/payments/' + pid + '/void', {});
    toast('Payment voided');
    openStatement(STATEMENT_ID);
    renderCreditPage();
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function saveCustomer() {
  try {
    await api('PUT', '/customers/' + STATEMENT_ID, { credit_limit: fv('stLimit'), phone: sv('stPhone') });
    toast('✅ Account updated');
    openStatement(STATEMENT_ID);
    renderCreditPage();
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

// Print just the open pop-up (e.g. a customer statement)
function printModal() {
  document.body.classList.add('print-modal');
  window.print();
  setTimeout(() => document.body.classList.remove('print-modal'), 500);
}

// ── Alerts (managers and admins) ──────────────────────────────────────────────
let ALERTS = [];

async function refreshAlerts() {
  if (!canApprove() || !ONLINE) return;
  try {
    const res = await api('GET', '/alerts');
    ALERTS = res.alerts;
    const badge = $('alertCount');
    badge.textContent = res.unread > 99 ? '99+' : res.unread;
    badge.hidden = !res.unread;
    if (!$('alertsOverlay').classList.contains('open')) return;
    renderAlerts();
  } catch (e) { /* the bell just stays as it was */ }
}

function renderAlerts() {
  $('alertsList').innerHTML = ALERTS.length ? ALERTS.map(a => `
    <div class="alert-item ${a.read ? '' : 'unread'}" style="cursor:pointer" onclick="openAlertRecord(${Number(a.record_id)})">
      <div><div class="alert-title">${esc(a.title)}</div>${esc(a.message)}
        <div class="alert-meta">${esc(new Date(a.created_at).toLocaleString(LOCALE))}${a.emailed ? ' · emailed' : ''}</div></div>
    </div>`).join('') : '<div class="m-row"><span>No open alerts. 👍</span></div>';
}

async function openAlerts() {
  $('alertsOverlay').classList.add('open');
  renderAlerts();
  await refreshAlerts();
  renderAlerts();
}
function closeAlerts() { $('alertsOverlay').classList.remove('open'); }

async function markAlertsRead() {
  try { await api('POST', '/alerts/read', { all: true }); } catch (e) { toast('⚠️ ' + e.message, true); return; }
  await refreshAlerts();
  renderAlerts();
}

function openAlertRecord(id) {
  if (!RECS.some(r => Number(r.id) === id)) { toast('That day is no longer in the records', true); return; }
  closeAlerts();
  openDetail(null, id);
}

// Check for new alerts every two minutes while the app is open
setInterval(() => { if (document.visibilityState === 'visible' && USER) refreshAlerts(); }, 120000);

// ── Alert settings (admin, in the Account window) ────────────────────────────
const ALERT_FIELDS = { asDip: 'dip_shortage_litres', asCash: 'cash_shortage_kes', asAttendant: 'attendant_shortage_kes',
  asDelivery: 'short_delivery_litres', asMpesa: 'mpesa_mismatch_kes', asOverdue: 'credit_overdue_days', asRtt: 'rtt_alert_litres', asLowPetrol: 'low_stock_petrol', asLowDiesel: 'low_stock_diesel', asLowKero: 'low_stock_kero' };

// ── Tax rates (admin): the VAT rate, and when a short eTIMS figure raises an alert ──
const TAX_FIELDS = { trVat: 'vat_rate_pct', trEtims: 'etims_gap_kes' };

async function loadTaxSettings() {
  try {
    const { settings } = await api('GET', '/settings');
    Object.entries(TAX_FIELDS).forEach(([id, key]) => { $(id).value = settings[key]; });
    $('taxSum').textContent = `VAT ${settings.vat_rate_pct}% · eTIMS alert over KES ${settings.etims_gap_kes}`;
  } catch (e) { /* section stays empty */ }
}

async function saveTaxSettings() {
  if (!requireOnline('save tax rates')) return;
  const body = {};
  Object.entries(TAX_FIELDS).forEach(([id, key]) => { body[key] = fv(id); });
  try {
    await api('PUT', '/settings', body);
    await loadTaxRates();
    loadTaxSettings();
    calc();
    toast('✅ Tax rates saved — new days use them');
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function loadAlertSettings() {
  try {
    const { settings, email_configured } = await api('GET', '/settings');
    Object.entries(ALERT_FIELDS).forEach(([id, key]) => { $(id).value = settings[key]; });
    $('asEmails').value = settings.alert_emails || '';
    $('asSum').textContent = !email_configured ? 'In the app only — email not set up on the server'
      : settings.alert_emails ? 'In the app and by email to ' + settings.alert_emails : 'In the app only — add an email address';
    $('asEmailState').textContent = email_configured
      ? '✉️ Email sending is set up on the server.'
      : '✉️ Email sending is not set up on the server yet — alerts still show in the app (see README: PK_SMTP_*).';
  } catch (e) { /* section stays empty */ }
}

async function saveAlertSettings() {
  const body = { alert_emails: sv('asEmails') };
  Object.entries(ALERT_FIELDS).forEach(([id, key]) => { body[key] = fv(id); });
  try {
    await api('PUT', '/settings', body);
    toast('✅ Alert settings saved');
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function testAlertEmail() {
  try {
    const { sent_to } = await api('POST', '/settings/test-email', {});
    toast('✉️ Test email sent to ' + sent_to.join(', '));
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

// ── Backups (admin) ───────────────────────────────────────────────────────────
const fmtWhen = iso => new Date(iso).toLocaleString(LOCALE, { timeZone: 'Africa/Nairobi', day: 'numeric', month: 'short',
  hour: '2-digit', minute: '2-digit' });

let BK_SHOW_ALL = false;   // the backups list shows the latest 3 until asked for all

async function loadBackups() {
  let res;
  try { res = await api('GET', '/backups'); }
  catch (e) { $('bkState').textContent = ONLINE ? e.message : 'Backups need an internet connection.'; return; }
  $('bkEmails').value = res.backup_emails || '';
  const newest = res.backups[0];
  $('bkSum').textContent = newest ? 'Last backup: ' + fmtWhen(newest.at) + (res.backup_emails ? ' · emailed' : '') : 'No backup yet';
  const last = res.last_email;
  $('bkState').innerHTML = [
    newest ? `✅ Last backup: ${esc(fmtWhen(newest.at))}. A new one is made every night; the latest 14 are kept on the server.`
      : '⚠️ No backup yet — the first one is made within a few minutes of the server starting.',
    !res.email_configured ? '✉️ Email isn\'t set up on the server, so backups are not emailed yet (see README: PK_SMTP_*).'
      : !res.backup_emails ? '✉️ Add an email address below so a copy of each night\'s backup leaves the server.'
      : last ? (last.ok ? `✉️ Last emailed ${esc(fmtWhen(last.at))} to ${esc(last.to.join(', '))}.`
                        : `⚠️ The last backup email failed: ${esc(last.error || 'unknown error')}`)
      : '✉️ Each night\'s backup is emailed to the addresses below.',
  ].map(line => `<div>${line}</div>`).join('');
  // Each backup: a PDF anyone can open and read, and the .zip the app restores from
  const shown = BK_SHOW_ALL ? res.backups : res.backups.slice(0, 3);
  $('bkList').innerHTML = shown.map(b => `<div class="m-row" style="flex-wrap:wrap;gap:6px"><span>${esc(fmtWhen(b.at))} · ${fmt(b.size / 1024)} KB</span>
    <span style="display:flex;gap:6px;flex-wrap:wrap">
      <a class="btn btn-g btn-sm" href="/api/backups/${encodeURIComponent(b.name.replace(/\.zip$/, '.pdf'))}" download>📄 PDF</a>
      <a class="btn btn-o btn-sm" href="/api/backups/${encodeURIComponent(b.name)}" download title="The file the app restores from — not meant to be opened">⬇️ Restore file</a>
    </span></div>`).join('') + (res.backups.length > shown.length
      ? `<div class="lang-switch" style="justify-content:flex-start;margin-top:6px"><button type="button" onclick="BK_SHOW_ALL=true;loadBackups()">Show all ${res.backups.length} backups</button></div>` : '')
    + (res.backups.length
      ? '<div class="m-sub" style="margin:8px 0 0">📄 PDF: open and read on any phone or computer. ⬇️ Restore file: keep it safe — it puts the app back as it was; it isn\'t meant to be opened.</div>' : '');
}

async function saveBackupEmails() {
  try { await api('PUT', '/settings', { backup_emails: sv('bkEmails') }); toast('✅ Backup email saved'); loadBackups(); }
  catch (e) { toast('⚠️ ' + e.message, true); }
}

async function backupNow() {
  try {
    const { backup } = await api('POST', '/backups', {});
    toast('✅ Backup made — ' + backup.name);
    await loadBackups();
    if (window.pkPreview) return;                            // the website preview has no files to hand out
    const pdfName = backup.name.replace(/\.zip$/, '.pdf');       // and hand the owner a copy to read
    const link = document.createElement('a');
    link.href = '/api/backups/' + encodeURIComponent(pdfName); link.download = pdfName;
    document.body.appendChild(link); link.click(); link.remove();
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function emailBackupNow() {
  try {
    const { sent_to } = await api('POST', '/backups/email', {});
    toast('✉️ Backup emailed to ' + sent_to.join(', '));
  } catch (e) { toast('⚠️ ' + e.message, true); }
  loadBackups();
}

// ── Monthly report ────────────────────────────────────────────────────────────
const REPORT_COLUMNS = ['days', 'approved_days', 'total_litres', 'gross_revenue', 'output_vat', 'net_profit', 'total_expenses',
  'total_tax', 'mpesa_amount', 'cash_amount', 'credit_amount', 'collection_variance', 'attendant_shortage_total',
  'dip_variance_total', 'delivery_shortfall_litres', 'flagged_days'];

async function renderReport() {
  if (!$('repMonth').value) $('repMonth').value = todayLocal().slice(0, 7);
  const month = $('repMonth').value;
  $('repBody').innerHTML = '<tr><td>Loading…</td></tr>';
  let rep;
  renderVat(month);
  try { rep = await api('GET', '/reports/monthly?month=' + month); }
  catch (e) { $('repBody').innerHTML = `<tr><td>${esc(ONLINE ? e.message : 'Reports need an internet connection.')}</td></tr>`; return; }
  const labels = Object.fromEntries(rep.fields.map(f => [f.key, f.label]));
  Object.assign(labels, { days: 'Days recorded', approved_days: 'Days approved', flagged_days: 'Days flagged ⚠️' });
  const t = rep.totals;
  $('repCards').innerHTML = [
    ['Total Sales', 'KES ' + fmt(t.gross_revenue), '#3ecf32'], ['KRA VAT', 'KES ' + fmt(t.output_vat), '#ff9f1c'],
    ...(seesProfit() ? [['Net Profit', 'KES ' + fmt(t.net_profit), '#b57bee']] : []),
    ['Litres Sold', fmt(t.total_litres) + ' L', '#5bb8e0'], ['Days Approved', `${t.approved_days} of ${t.days}`, '#f5c518'],
  ].map(([l, v, col]) => `<div class="card" style="--c:${col}"><div class="card-lbl">${l}</div><div class="card-val">${esc(v)}</div></div>`).join('');
  const cell = (row, k) => {
    const v = row[k];
    return ['days', 'approved_days', 'flagged_days'].includes(k) ? v : fmt(v);
  };
  // Columns the server left out (profit, for pump staff) aren't shown
  const columns = REPORT_COLUMNS.filter(k => ['days', 'approved_days', 'flagged_days'].includes(k) || k in labels);
  $('repHead').innerHTML = '<tr><th>Branch</th>' + columns.map(k => `<th>${esc(labels[k] || k)}</th>`).join('') + '</tr>';
  $('repBody').innerHTML = rep.branches.length
    ? rep.branches.map(b => '<tr><td translate="no">' + esc(b.station) + '</td>' + columns.map(k => `<td class="num">${cell(b, k)}</td>`).join('') + '</tr>').join('')
      + (rep.branches.length > 1 ? '<tr class="total"><td>All branches</td>' + columns.map(k => `<td class="num">${cell(t, k)}</td>`).join('') + '</tr>' : '')
    : `<tr><td colspan="${columns.length + 1}" style="color:var(--mut)">No records saved for this month.</td></tr>`;
  $('repDaily').innerHTML = rep.daily.map(d => `<tr><td>${esc(d.date)}</td><td translate="no">${esc(d.station)}</td>
    <td class="num">${fmt(d.total_litres)}</td><td class="num">KES ${fmt(d.gross_revenue)}</td>
    <td class="num">KES ${fmt(d.output_vat)}</td>
    <td class="num priv ${d.net_profit < 0 ? 'bad' : ''}">KES ${fmt(d.net_profit)}</td>
    <td>${d.approved ? '<span class="badge bg">✅ Approved</span>' : '<span class="badge by">Open</span>'}</td></tr>`).join('')
    || '<tr><td colspan="7" style="color:var(--mut)">No days recorded.</td></tr>';
}

// ── Monthly VAT summary (Reports page; managers and admins) ───────────────────
const VAT_COLUMNS = ['days', 'gross_revenue', 'output_vat', 'input_vat', 'input_vat_at_risk', 'vat_payable', 'etims_sales', 'etims_gap'];

async function renderVat(month) {
  if (!seesProfit()) return;
  $('vatFor').textContent = month;
  let rep;
  try { rep = await api('GET', '/reports/vat?month=' + month); }
  catch (e) { $('vatBody').innerHTML = `<tr><td>${esc(ONLINE ? e.message : 'Reports need an internet connection.')}</td></tr>`; return; }
  const labels = Object.fromEntries(rep.fields.map(f => [f.key, f.label]));
  labels.days = 'Days';
  $('vatHead').innerHTML = '<tr><th>Branch</th>' + VAT_COLUMNS.map(k => `<th>${esc(labels[k])}</th>`).join('') + '</tr>';
  const row = (b, cls) => `<tr${cls ? ` class="${cls}"` : ''}><td translate="no">${esc(b.station)}</td>` +
    VAT_COLUMNS.map(k => `<td class="num${k === 'vat_payable' && b[k] < 0 ? ' ok' : ''}${(k === 'etims_gap' || k === 'input_vat_at_risk') && b[k] > 0 ? ' bad' : ''}">${k === 'days' ? b[k] : fmt(b[k])}</td>`).join('') + '</tr>';
  $('vatBody').innerHTML = rep.branches.length
    ? rep.branches.map(b => row(b)).join('') + (rep.branches.length > 1 ? row(rep.totals, 'total') : '')
    : `<tr><td colspan="${VAT_COLUMNS.length + 1}" style="color:var(--mut)">No records saved for this month.</td></tr>`;
  const miss = rep.missing_etims;
  $('vatMissing').innerHTML = (rep.totals.vat_payable < 0 ? `✅ Input VAT is more than output VAT this month: a credit of KES ${fmt(-rep.totals.vat_payable)} to carry forward.<br>` : '')
    + (miss.length ? `⚠️ ${miss.length} day${miss.length === 1 ? '' : 's'} with no eTIMS sales figure: ${miss.slice(0, 8).map(d => esc(d.date.slice(5)) + ' ' + esc(d.station)).join(', ')}${miss.length > 8 ? '…' : ''}` : '');
}

function openVatSummary() {
  tab('report');
  setTimeout(() => $('vatBox').scrollIntoView({ behavior: 'smooth', block: 'start' }), 400);
}

// ── 📥 eTIMS report: the sales report from the station's eTIMS system, read from Excel or CSV ──
let ETIMS_FILE = null;     // { name, data: base64 }
let ETIMS_REP = null;      // the server's reading of the file
let ETIMS_MAP = null;      // columns chosen by hand
let ETIMS_BRANCHES = {};   // branch names in the file → the company's branches
const ETIMS_FIELDS = [['date', 'Date'], ['amount', 'Amount (KES)'], ['litres', 'Litres'],
  ['product', 'Product'], ['branch', 'Branch'], ['invoice', 'Invoice no.']];
const ETIMS_LEFT_OUT = { 'no date': ['without a date', 'without a date'], 'no amount': ['without an amount', 'without an amount'],
  totals: ['total row', 'total rows'], cancelled: ['cancelled', 'cancelled'], future: ['future date', 'future dates'],
  branch: ['other branch', 'other branches'] };

// The day's eTIMS figure is locked once it comes from an imported report
function showEtimsImport(r) {
  const imp = r && r.etims_import, input = $('fEtims'), note = $('kEtimsFrom');
  if (!input || !note) return;
  input.readOnly = !!imp;
  note.hidden = !imp;
  note.textContent = imp ? `📥 From the eTIMS report ${imp.file}, imported by ${imp.by}`
    + (imp.invoices != null ? ` · ${imp.invoices} invoice${imp.invoices === 1 ? '' : 's'}` : '')
    + (imp.litres != null ? ` · ${fmtL(imp.litres)} L` : '') : '';
}

function etimsOwnBranch() { return USER && USER.role === 'manager' && USER.station ? USER.station : ''; }

function openEtims() {
  const own = etimsOwnBranch();
  $('etStation').innerHTML = own ? `<option value="${esc(own)}">${esc(own)}</option>`
    : '<option value="">Use the branch column in the file</option>'
      + STATIONS.map(s => `<option value="${esc(s)}">Everything is ${esc(s)}</option>`).join('');
  $('etStation').disabled = !!own;
  ETIMS_FILE = ETIMS_REP = ETIMS_MAP = null; ETIMS_BRANCHES = {};
  $('etFile').value = '';
  $('etMap').hidden = true; $('etResult').innerHTML = ''; $('etSave').hidden = true;
  $('etimsOverlay').classList.add('open');
  etimsList();
}
function closeEtims() { $('etimsOverlay').classList.remove('open'); }

function etimsChooseFile() {
  const f = $('etFile').files[0];
  ETIMS_FILE = ETIMS_REP = ETIMS_MAP = null; ETIMS_BRANCHES = {};
  $('etMap').hidden = true; $('etSave').hidden = true; $('etResult').innerHTML = '';
  if (!f) return;
  if (f.size > 5 * 1024 * 1024) {
    $('etResult').innerHTML = '<div class="et-err">⚠️ The file is larger than 5 MB — export a shorter period (a month at most)</div>';
    return;
  }
  const reader = new FileReader();
  reader.onload = () => { ETIMS_FILE = { name: f.name, data: String(reader.result).split(',').pop() }; etimsRun(false); };
  reader.onerror = () => toast('⚠️ That file could not be read', true);
  reader.readAsDataURL(f);
}

async function etimsRun(save) {
  if (!ETIMS_FILE) return;
  const body = { filename: ETIMS_FILE.name, data: ETIMS_FILE.data, station: $('etStation').value,
    branch_map: ETIMS_BRANCHES, save };
  if (ETIMS_MAP) body.mapping = ETIMS_MAP;
  $('etSave').disabled = true;
  if (!save) $('etResult').innerHTML = '<div class="et-sum">Reading the report…</div>';
  let rep;
  try {
    rep = await api('POST', '/etims/import', body);
  } catch (e) {
    $('etSave').disabled = false;
    if (save) { toast('⚠️ ' + e.message, true); return; }
    ETIMS_REP = null; $('etMap').hidden = true; $('etSave').hidden = true;
    $('etResult').innerHTML = `<div class="et-err">⚠️ ${esc(e.message)}</div>`;
    return;
  }
  $('etSave').disabled = false;
  if (save) {
    toast(`✅ eTIMS figures saved for ${rep.saved} day${rep.saved === 1 ? '' : 's'}`);
    loadRecordForDateAndStation();
    refreshAlerts();
    etimsList();
    return etimsRun(false);     // show the days as they now stand
  }
  ETIMS_REP = rep;
  // No branch column and several branches: start from the branch on screen
  if (rep.error && rep.mapping.branch == null && !$('etStation').value && sv('fStation')
      && STATIONS.includes(sv('fStation')) && /branch/i.test(rep.error)) {
    $('etStation').value = sv('fStation');
    return etimsRun(false);
  }
  renderEtims();
}

function etimsPickColumn() {
  ETIMS_MAP = { header_row: ETIMS_REP.header_row };
  document.querySelectorAll('#etMap select').forEach(s => { ETIMS_MAP[s.dataset.f] = s.value === '' ? null : Number(s.value); });
  etimsRun(false);
}

function etimsPickBranch(sel) {
  if (sel.value) ETIMS_BRANCHES[sel.dataset.b] = sel.value; else delete ETIMS_BRANCHES[sel.dataset.b];
  etimsRun(false);
}

function renderEtims() {
  const rep = ETIMS_REP;
  const columns = chosen => '<option value="">— not in the file —</option>' + rep.columns.map(c =>
    `<option value="${c.index}"${chosen === c.index ? ' selected' : ''}>${esc(c.heading)}${c.example ? ' · e.g. ' + esc(c.example) : ''}</option>`).join('');
  $('etMap').innerHTML = ETIMS_FIELDS.map(([f, label]) =>
    `<div class="ig"><label>${esc(label)}</label><select data-f="${f}" onchange="etimsPickColumn()">${columns(rep.mapping[f])}</select></div>`).join('');
  $('etMap').hidden = false;

  let html = rep.error ? `<div class="et-err">⚠️ ${esc(rep.error)}</div>` : '';
  const unknown = Object.entries(rep.unknown_branches || {});
  if (unknown.length) {
    const own = etimsOwnBranch(), choices = own ? [own] : STATIONS;
    html += '<div class="m-sub" style="margin:0 0 6px">These branch names in the file aren\'t recognised. Choose which branch each one is, or leave its rows out:</div>'
      + '<div class="et-branches">' + unknown.map(([name, n]) =>
        `<div class="ig"><label>${esc(name)} · ${n} row${n === 1 ? '' : 's'}</label><select data-b="${esc(name)}" onchange="etimsPickBranch(this)">`
        + '<option value="">Leave out</option>'
        + choices.map(s => `<option value="${esc(s)}"${ETIMS_BRANCHES[name] === s ? ' selected' : ''}>${esc(s)}</option>`).join('')
        + '</select></div>').join('') + '</div>';
  }
  const days = rep.days || [];
  if (!rep.error) {
    const total = days.reduce((s, d) => s + d.amount, 0);
    const left = Object.entries(rep.left_out || {}).map(([k, n]) => `${n} ${(ETIMS_LEFT_OUT[k] || [k, k])[n === 1 ? 0 : 1]}`).join(' · ');
    html += `<div class="et-sum"><b>${days.length}</b> day${days.length === 1 ? '' : 's'} · <b>KES ${fmt(total)}</b> from ${rep.used} row${rep.used === 1 ? '' : 's'}`
      + (left ? `<br>Rows left out: ${esc(left)}` : '') + '</div>';
  }
  if (days.length) {
    html += '<div class="tbl-wrap"><table class="et-table"><thead><tr><th>Day</th>'
      + '<th class="num">eTIMS</th><th class="num">Pumps</th><th>Status</th></tr></thead><tbody>'
      + days.slice(0, 200).map(d => {
        const gap = d.pump_sales == null ? null : r2(d.pump_sales - d.amount);
        let status = d.approved ? '🔒 Approved, so not changed'
          : d.pump_sales == null ? 'Day not saved yet; used when it is'
          : gap > 1 ? `⚠️ KES ${fmt(gap)} not declared` : gap < -1 ? 'More than the pumps sold' : '✅ Matches';
        if (!d.approved && d.current && Math.abs(d.current - d.amount) > 0.005) status += ` · was KES ${fmt(d.current)}`;
        return `<tr><td class="day">${esc(fmtDay(d.date))}<br><small>${esc(d.station)}</small></td>`
          + `<td class="num">${fmt(d.amount)}${d.litres != null ? `<br><small>${fmtL(d.litres)} L</small>` : ''}</td>`
          + `<td class="num">${d.pump_sales == null ? '—' : fmt(d.pump_sales)}${d.pump_litres ? `<br><small>${fmtL(d.pump_litres)} L</small>` : ''}</td>`
          + `<td class="st${gap > 1 && !d.approved ? ' bad' : ''}">${esc(status)}</td></tr>`;
      }).join('') + '</tbody></table></div>';
  }
  $('etResult').innerHTML = html;
  const n = days.filter(d => !d.approved).length;
  $('etSave').hidden = !!rep.error || !n;
  $('etSave').textContent = `💾 Save ${n} day${n === 1 ? '' : 's'}`;
}

async function etimsList() {
  const from = new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
  let days;
  try { days = (await api('GET', '/etims/days?from=' + from)).days || []; }
  catch (e) { $('etList').innerHTML = `<div class="m-sub">${esc(e.message)}</div>`; return; }
  $('etList').innerHTML = days.length ? days.slice(0, 150).map(d =>
    `<div class="et-row"><span>${esc(fmtDay(d.report_date))} · ${esc(d.station)} · <b>KES ${fmt(d.amount)}</b>`
    + `<br><small>${esc(d.file_name)} · ${esc(d.imported_by)}</small></span>`
    + `<button class="btn btn-o btn-sm" title="Remove this import" onclick="etimsRemove(${d.id})">🗑</button></div>`).join('')
    : '<div class="m-sub">Nothing imported yet.</div>';
}

async function etimsRemove(id) {
  const ok = await showConfirmModal('Remove this import?',
    "The day's eTIMS figure is cleared, so it can be typed in or imported again.");
  if (!ok) return;
  try { await api('DELETE', '/etims/days/' + id); } catch (e) { toast('⚠️ ' + e.message, true); return; }
  toast('Import removed');
  etimsList();
  loadRecordForDateAndStation();
  refreshAlerts();
}

function downloadVatCSV() {
  location.href = '/api/reports/vat.csv?month=' + encodeURIComponent($('repMonth').value || todayLocal().slice(0, 7));
}

function downloadReportCSV() {
  location.href = '/api/reports/monthly.csv?month=' + encodeURIComponent($('repMonth').value || todayLocal().slice(0, 7));
}

// ── Pages: the menu opens each section as its own page (#fuel, #pay …) ─────
// The address hash keeps the browser / phone Back button working.
const PAGES = ['fuel', 'pay', 'gas', 'dips', 'exp', 'kra', 'prices', 'credit', 'report', 'ana', 'rec'];
let openedFromMenu = false;

function showPage(name) {
  const page = PAGES.includes(name) ? name : null;
  document.querySelectorAll('.panel').forEach(p => p.classList.toggle('on', p.id === 'p-' + page));
  document.querySelectorAll('#tabBar .tab-btn').forEach(b =>
    b.classList.toggle('on', (b.getAttribute('onclick') || '').includes("'" + page + "'")));
  document.body.classList.toggle('in-page', !!page);
  if (page) {
    const btn = [...document.querySelectorAll('#tabBar .tab-btn')]
      .find(b => (b.getAttribute('onclick') || '').includes("'" + page + "'"));
    $('pageTitle').textContent = btn ? btn.querySelector('.tab-name').textContent : '';
    updatePageContext();
    if (page === 'ana') renderAnalytics();
    if (page === 'rec') loadRecs();
    if (page === 'prices') renderPricesPage();
    if (page === 'credit') renderCreditPage();
    if (page === 'report') renderReport();
    if (page === 'exp') loadCustomers();
    if (page === 'pay') { loadMpesaPayments(); loadDebtPayments(); }
  }
  window.scrollTo(0, 0);
}

function updatePageContext() {
  const d = sv('fDate');
  const when = d ? new Date(d + 'T00:00:00').toLocaleDateString(LOCALE,
    { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : '';
  $('pageCtx').textContent = [sv('fStation'), when].filter(Boolean).join(' · ');
}

function route() { showPage(location.hash.slice(1)); }

// Called by the menu buttons
function tab(name) {
  openedFromMenu = true;
  showPage(name);
  try { if (location.hash !== '#' + name) location.hash = name; } catch (e) { /* no history here */ }
}

function goHome() {
  if (openedFromMenu && location.hash) {
    openedFromMenu = false;
    history.back();                       // hashchange → route() shows the menu
  } else {
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
    showPage(null);
  }
}

window.addEventListener('hashchange', route);

// ── Load a record into the form (used when switching to a date that has data) ─
function populateFormFromRecord(r) {
  const setVal = (id, val) => { if ($(id)) $(id).value = (val === undefined || val === null) ? '' : val; };

  // Fuel
  PUMPS.forEach(([id]) => PUMP_READINGS.concat('rtt').forEach(x => setVal(pumpField(id, x), r[pumpField(id, x)] || '')));
  setVal('fRttNote', r.rtt_note || '');
  // Days saved before pumps were split show their totals on the fuel's first pump
  Object.keys(FUEL_LABEL).forEach(fuel => {
    const ids = pumpsOf(fuel);
    if (!ids.some(id => PUMP_READINGS.some(x => Number(r[pumpField(id, x)] || 0))))
      PUMP_READINGS.forEach(x => setVal(pumpField(ids[0], x), r[fuel + '_' + x] || ''));
  });
  setVal('pPrice', r.petrol_price); setVal('pCost', r.petrol_cost);
  setVal('dPrice', r.diesel_price); setVal('dCost', r.diesel_cost);
  setVal('kPrice', r.kero_price);   setVal('kCost', r.kero_cost);
  setVal('pDipOpen', r.petrol_dip_open); setVal('pDelivered', r.petrol_delivered); setVal('pDipClose', r.petrol_dip_close);
  setVal('dDipOpen', r.diesel_dip_open); setVal('dDelivered', r.diesel_delivered); setVal('dDipClose', r.diesel_dip_close);
  setVal('kDipOpen', r.kero_dip_open);   setVal('kDelivered', r.kero_delivered);   setVal('kDipClose', r.kero_dip_close);

  // Payments
  setVal('fMpesa', r.mpesa_amount); setVal('fMpesaTxn', r.mpesa_txns);
  setVal('fEtims', r.etims_sales);
  showEtimsImport(r);
  setVal('fCash', r.cash_amount);
  setVal('fCredit', r.credit_amount); setVal('fCard', r.card_amount);

  // Expenses
  setVal('eWages', r.exp_wages); setVal('eElec', r.exp_elec); setVal('eWater', r.exp_water);
  setVal('eMaint', r.exp_maint); setVal('eLubes', r.exp_lubes); setVal('eMisc', r.exp_misc);

  // Itemised lists
  MISC_ITEMS = Array.isArray(r.misc_items) ? JSON.parse(JSON.stringify(r.misc_items)) : [];
  GAS_ITEMS  = Array.isArray(r.gas_items)  ? JSON.parse(JSON.stringify(r.gas_items))  : [];
  INVOICES   = Array.isArray(r.invoices)   ? JSON.parse(JSON.stringify(r.invoices))   : [];
  DELIVERIES = Array.isArray(r.deliveries) ? JSON.parse(JSON.stringify(r.deliveries)) : [];
  ATTENDANTS = Array.isArray(r.attendants) ? JSON.parse(JSON.stringify(r.attendants)) : [];
  RECEIPTS   = Array.isArray(r.receipts)   ? JSON.parse(JSON.stringify(r.receipts))   : [];

  // KRA fields
  setVal('kPin', r.kra_pin); setVal('kBiz', r.kra_business); setVal('kPeriod', r.kra_period);
  setVal('kEtr', r.kra_etr); setVal('kRemarks', r.kra_remarks);
  if (r.kra_return_type && $('kReturnType')) $('kReturnType').value = r.kra_return_type;
  setVal('kBranch', r.kra_branch);
  setVal('fFloat', r.float_amount); setVal('fBanked', r.banked_amount);
  setVal('fMpesaTill', r.mpesa_till); setVal('fMpesaRef', r.mpesa_ref);
  setVal('fCreditCust', r.credit_customer);
  if (r.shift) setVal('fShift', r.shift);
  // A saved day keeps the operator who recorded its sales
  setVal('fOperator', r.operator || displayName(USER));

  // Credit field lock state follows invoice presence, same rule used elsewhere
  if ($('fCredit')) $('fCredit').readOnly = INVOICES.length > 0;

  renderMiscItems();
  renderGasItems();
  renderInvoices();
  renderDeliveries();
  renderAttendants();
  renderReceipts();
  calc();
}

// ── Clear the form for a fresh entry (used when switching to a date with no data) ─
function clearFormForNewEntry() {
  // Owner prices and delivery totals are re-applied below, so unlock them before clearing
  document.querySelectorAll('input.owner-price').forEach(i => { i.readOnly = false; i.classList.remove('owner-price'); });
  DELIVERIES = [];
  renderDeliveries();
  ATTENDANTS = [];
  renderAttendants();
  RECEIPTS = [];
  renderReceipts();
  showEtimsImport(null);
  document.querySelectorAll('input[type="number"]').forEach(i => { if (!i.readOnly) i.value = ''; });
  ['kPin','kBiz','kPeriod','kEtr','fMpesaTill','fMpesaRef','fCreditCust','kRemarks','fRttNote']
    .forEach(id => $(id) && ($(id).value = ''));
  if ($('kReturnType')) $('kReturnType').value = 'vat';

  INVOICES = [];
  MISC_ITEMS = [];
  GAS_ITEMS = [];
  if ($('fCredit')) { $('fCredit').readOnly = false; $('fCredit').value = ''; }
  // eMisc is readonly (driven by MISC_ITEMS), so the loop above skips it
  if ($('eMisc')) $('eMisc').value = '';
  // A new day is recorded under whoever is signed in
  if ($('fOperator')) $('fOperator').value = displayName(USER);

  renderInvoices();
  renderMiscItems();
  renderGasItems();
  calc();
}

// ── Fires whenever the date or station changes: loads matching record, or resets ─
function loadRecordForDateAndStation() {
  const date = sv('fDate');
  const station = sv('fStation');
  if (!date || !station) return;

  const existing = RECS.find(r => r.report_date === date && r.station === station);
  updateLockState();

  if (existing) {
    populateFormFromRecord(existing);
    toast('📂 Loaded existing record for ' + date + ' · ' + station);
  } else {
    clearFormForNewEntry();
    fillOpeningsFromPrevious();
    toast('🆕 No record for ' + date + ' · ' + station + ' — ready for new entry');
  }
  applyOwnerPrices();
  loadMpesaPayments();
  loadDebtPayments();
  // A day not saved yet starts from the branch's pump assignments
  loadRoster().then(() => {
    if (sv('fStation') !== station || sv('fDate') !== date) return;
    if (!currentRecord() && ROSTER && !ATTENDANTS.some(a => attendantPumps(a).length)) applyAssignmentsToDay(ROSTER.assignments || {});
    else renderRoster();
  });
}

// ── Opening readings: today's openings should equal the previous saved day's closings ─
const OPENING_PAIRS = [
  ...PUMPS.flatMap(([id]) => [
    [pumpField(id, 'open'), pumpField(id, 'close'), pumpName(id) + ' opening meter'],
    [pumpField(id, 'sales_open'), pumpField(id, 'sales_close'), pumpName(id) + ' opening sales meter']]),
  ['pDipOpen', 'petrol_dip_close', 'Petrol opening dip'], ['dDipOpen', 'diesel_dip_close', 'Diesel opening dip'],
  ['kDipOpen', 'kero_dip_close', 'Kerosene opening dip'],
];

function previousRecord() {
  const date = sv('fDate'), station = sv('fStation');
  return RECS.filter(r => r.station === station && r.report_date < date)
    .sort((a, b) => b.report_date.localeCompare(a.report_date))[0] || null;
}

const niceDate = d => new Date(d + 'T00:00:00').toLocaleDateString(LOCALE, { weekday: 'short', day: 'numeric', month: 'short' });

function fillOpeningsFromPrevious() {
  const prev = previousRecord();
  const note = $('openingNote');
  if (!prev) { note.hidden = true; return; }
  let filled = 0;
  OPENING_PAIRS.forEach(([id, field]) => {
    if (Number(prev[field]) > 0 && !$(id).value) { $(id).value = prev[field]; filled++; }
  });
  note.textContent = filled ? `↪ Opening readings filled from ${niceDate(prev.report_date)}'s closing readings.` : '';
  note.hidden = !filled;
  calc();
}

function checkOpenings() {
  const box = $('openingWarn');
  if (!box) return;
  const prev = previousRecord();
  const issues = prev ? OPENING_PAIRS.filter(([id, field]) => {
    const expected = Number(prev[field]) || 0;
    return expected > 0 && $(id).value !== '' && Math.abs(fv(id) - expected) > 0.005;
  }) : [];
  box.hidden = !issues.length;
  box.innerHTML = issues.length
    ? `⚠️ These openings don't match ${esc(niceDate(prev.report_date))}'s closing readings — check the meters before saving:<br>` +
      issues.map(([id, field, label]) => `<b>${esc(label)}</b>: entered ${fmt(fv(id))}, closing was ${fmt(prev[field])}`).join('<br>')
    : '';
}

// ── Prices set by the owner fill the price boxes and can't be typed over ─────
const PRICE_INPUTS = { petrol: ['pPrice', 'pCost'], diesel: ['dPrice', 'dCost'], kero: ['kPrice', 'kCost'] };

async function applyOwnerPrices() {
  const station = sv('fStation'), date = sv('fDate');
  if (!station || !date || !USER || !ONLINE) return;
  let prices = {};
  try { prices = (await api('GET', '/prices?station=' + encodeURIComponent(station) + '&date=' + date)).prices; }
  catch (e) { return; }
  if (sv('fStation') !== station || sv('fDate') !== date) return;      // user moved on
  Object.entries(PRICE_INPUTS).forEach(([fuel, ids]) => {
    const p = prices[fuel];
    ids.forEach((id, i) => {
      const el = $(id);
      if (p) {
        el.value = (i === 0 ? p.sell : p.cost) ?? '';
        el.readOnly = true;
        el.classList.add('owner-price');
        el.title = 'Set by the owner from ' + p.effective_from;
      } else if (el.classList.contains('owner-price')) {
        el.readOnly = false; el.classList.remove('owner-price'); el.title = '';
      }
    });
  });
  calc();
}

// ── Fuel Prices page ──────────────────────────────────────────────────────────
const FUEL_NAMES = { petrol: 'Super Petrol (PMS)', diesel: 'Diesel (AGO)', kero: 'Kerosene (IK)' };

async function renderPricesPage() {
  const isAdmin = USER && USER.role === 'admin';
  $('priceAdmin').hidden = !isAdmin;
  $('priceHistoryBox').hidden = !isAdmin;
  const station = sv('fStation'), date = sv('fDate') || todayLocal();
  $('pricesFor').textContent = station + ' · ' + niceDate(date);
  if (isAdmin && !$('priceFrom').value) $('priceFrom').value = todayLocal();
  const body = $('pricesNow');
  try {
    const { prices } = await api('GET', '/prices?station=' + encodeURIComponent(station) + '&date=' + date);
    body.innerHTML = Object.keys(FUEL_NAMES).map(f => {
      const p = prices[f];
      return `<tr><td>${FUEL_NAMES[f]}</td>${p
        ? `<td>KES ${fmt(p.sell)}</td><td class="priv">KES ${fmt(p.cost)}</td><td>${esc(p.effective_from)}</td><td>${esc(p.set_by)}</td>`
        : '<td colspan="4" style="color:var(--mut)">Not set — typed in on Fuel Entry</td>'}</tr>`;
    }).join('');
  } catch (e) {
    body.innerHTML = `<tr><td colspan="5" style="color:var(--mut)">${esc(ONLINE ? e.message : 'Prices need an internet connection.')}</td></tr>`;
  }
  if (!isAdmin) return;
  try {
    const { prices } = await api('GET', '/prices/history');
    $('priceHistory').innerHTML = prices.map(p => `<tr><td>${esc(p.effective_from)}</td><td translate="no">${esc(p.station)}</td>
      <td>${esc(FUEL_NAMES[p.fuel] || p.fuel)}</td><td>KES ${fmt(p.sell)}</td><td>KES ${fmt(p.cost)}</td><td>${esc(p.set_by)}</td></tr>`).join('')
      || '<tr><td colspan="6" style="color:var(--mut)">No prices set yet.</td></tr>';
  } catch (e) { /* history is optional */ }
}

function toggleAllPriceStations(on) {
  document.querySelectorAll('input[name="priceStation"]').forEach(c => { c.checked = on; });
}

async function savePrices() {
  if (!requireOnline('save prices')) return;
  const stations = [...document.querySelectorAll('input[name="priceStation"]:checked')].map(c => c.value);
  if (!stations.length) { toast('⚠️ Tick at least one branch', true); return; }
  const body = { stations, effective_from: sv('priceFrom'),
    petrol_sell: fv('prPetrolSell'), petrol_cost: fv('prPetrolCost'),
    diesel_sell: fv('prDieselSell'), diesel_cost: fv('prDieselCost'),
    kero_sell: fv('prKeroSell'), kero_cost: fv('prKeroCost') };
  try {
    await api('POST', '/prices', body);
    toast('✅ Prices saved for ' + stations.length + ' branch' + (stations.length === 1 ? '' : 'es'));
    ['prPetrolSell','prPetrolCost','prDieselSell','prDieselCost','prKeroSell','prKeroCost'].forEach(id => $(id).value = '');
    renderPricesPage();
    applyOwnerPrices();
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

// ── Fuel deliveries ───────────────────────────────────────────────────────────
const DELIVERED_INPUT = { petrol: 'pDelivered', diesel: 'dDelivered', kero: 'kDelivered' };

function addDelivery() {
  const received = fv('dvReceived');
  if (received <= 0) { toast('⚠️ Enter the litres received', true); $('dvReceived').focus(); return; }
  DELIVERIES.push({
    id: Date.now(), fuel: sv('dvFuel'), supplier: sv('dvSupplier'), note_no: sv('dvNote'),
    truck_reg: sv('dvTruck').toUpperCase(), litres_ordered: fv('dvOrdered'), litres_received: received,
    dip_before: fv('dvDipBefore'), dip_after: fv('dvDipAfter'),
    etims_invoice: sv('dvEtims'), invoice_amount: fv('dvInvoice'), vat_amount: fv('dvVat')
  });
  ['dvSupplier','dvNote','dvTruck','dvOrdered','dvReceived','dvDipBefore','dvDipAfter','dvEtims','dvInvoice','dvVat'].forEach(id => $(id).value = '');
  renderDeliveries();
  toast('🚚 Delivery added');
}

function deleteDelivery(id) {
  DELIVERIES = DELIVERIES.filter(d => d.id !== id);
  renderDeliveries();
}

function deliveryChecks(d) {
  const short = (d.litres_ordered || 0) - (d.litres_received || 0);
  const dipGain = d.dip_before > 0 && d.dip_after > 0 ? d.dip_after - d.dip_before : null;
  return { short, dipGain, dipDiff: dipGain === null ? null : dipGain - d.litres_received };
}

function renderDeliveries() {
  const list = $('deliveriesList');
  if (!list) return;
  list.innerHTML = DELIVERIES.length ? DELIVERIES.map(d => {
    const { short, dipGain, dipDiff } = deliveryChecks(d);
    return `<div class="item-row">
      <span class="grow"><b>${esc(FUEL_NAMES[d.fuel] || d.fuel)}</b> · ${fmt(d.litres_received)} L received
        <br><small translate="no">${esc(d.supplier || 'Supplier —')} · ${esc(d.note_no || 'no note')} · ${esc(d.truck_reg || 'no truck')}</small>
        <br><small>${d.etims_invoice ? '🧾 eTIMS ' + esc(d.etims_invoice) : '<b class="bad">⚠️ No eTIMS invoice — VAT can\'t be claimed</b>'}${
          seesProfit() && num(d.invoice_amount) ? ' · Invoice KES ' + fmt(num(d.invoice_amount)) : ''}</small></span>
      <span>${d.litres_ordered ? `Ordered ${fmt(d.litres_ordered)} L · <b class="${short > 0.5 ? 'bad' : 'ok'}">${short > 0.5 ? 'Short ' + fmt(short) + ' L' : 'Full'}</b>` : ''}
        ${dipGain !== null ? `<br><small>Tank rose ${fmt(dipGain)} L (${Math.abs(dipDiff) < 20 ? 'matches' : '<b class="bad">' + (dipDiff < 0 ? 'short ' : 'over ') + fmt(Math.abs(dipDiff)) + ' L</b>'})</small>` : ''}</span>
      <button class="btn btn-r btn-xs" onclick="deleteDelivery(${Number(d.id)})">✕</button>
    </div>`;
  }).join('') : '<div style="font-family:var(--mono);font-size:.74rem;color:var(--mut)">No deliveries recorded today.</div>';
  // Logged deliveries decide the received litres (the server applies the same rule)
  Object.entries(DELIVERED_INPUT).forEach(([fuel, id]) => {
    const el = $(id);
    if (DELIVERIES.length) {
      el.value = DELIVERIES.filter(d => d.fuel === fuel).reduce((s, d) => s + (d.litres_received || 0), 0) || '';
      el.readOnly = true; el.title = 'Total of the deliveries logged below';
    } else if (el.readOnly) { el.readOnly = false; el.title = ''; }
  });
  calc();
}

// ── Save record ───────────────────────────────────────────────────────────────
async function saveRec() {
  if (!sv('fStation')) { toast('⚠️ Choose a branch first — the admin adds branches under 👤 Account', true); return; }
  const locked = lockReason(sv('fDate'));
  if (locked) { toast(locked, true); return; }
  const c = COMP;
  if (!c || c.grossRev === undefined) {
    toast('⚠️ No data to save — fill in fuel readings first', true);
    return;
  }
  const now = Date.now();
  const rec = {
    id:           now,
    uid:          'rec_' + now,
    report_date:  sv('fDate') || todayLocal(),
    station:      sv('fStation') || 'Unknown Station',
    // raw inputs
    ...Object.fromEntries(PUMPS.flatMap(([id]) => PUMP_READINGS.concat('rtt').map(x => [pumpField(id, x), fv(pumpField(id, x))]))),
    rtt_note: sv('fRttNote'),
    ...Object.fromEntries(Object.keys(FUEL_LABEL).flatMap(fuel => {
      const m = fuelMeters(fuel);
      return PUMP_READINGS.map(x => [fuel + '_' + x, m[x]]);
    })),
    petrol_price: fv('pPrice'),  petrol_cost:  fv('pCost'),
    diesel_price: fv('dPrice'),  diesel_cost:  fv('dCost'),
    kero_price:   fv('kPrice'),  kero_cost:    fv('kCost'),
    petrol_dip_open: fv('pDipOpen'), petrol_delivered: fv('pDelivered'), petrol_dip_close: fv('pDipClose'),
    diesel_dip_open: fv('dDipOpen'), diesel_delivered: fv('dDelivered'), diesel_dip_close: fv('dDipClose'),
    kero_dip_open: fv('kDipOpen'), kero_delivered: fv('kDelivered'), kero_dip_close: fv('kDipClose'),
    mpesa_amount: fv('fMpesa'),  mpesa_txns:   fv('fMpesaTxn'),
    etims_sales:  fv('fEtims'),
    cash_amount:  fv('fCash'),   credit_amount:fv('fCredit'), card_amount:fv('fCard'),
    exp_wages:fv('eWages'), exp_elec:fv('eElec'), exp_water:fv('eWater'),
    exp_maint:fv('eMaint'), exp_lubes:fv('eLubes'), exp_misc:fv('eMisc'),
    misc_items: JSON.parse(JSON.stringify(MISC_ITEMS)),
    gas_items: JSON.parse(JSON.stringify(GAS_ITEMS)),
    gas_lube_revenue: COMP.gasLubeRev || 0,
    // computed (from C++ engine mirror)
    petrol_litres:  c.pL    || 0,
    diesel_litres:  c.dL    || 0,
    kero_litres:    c.kL    || 0,
    total_litres:   c.totalL|| 0,
    gross_revenue:  c.grossRev   || 0,
    total_expenses: c.totalExp   || 0,
    total_cost:     c.totalCost  || 0,
    net_profit:     c.netProfit  || 0,
    profit_margin:  c.profitMgn  || 0,
    output_vat:     c.outputVAT  || 0,
    total_tax:      c.totalTax   || 0,
    // KRA filing fields
    kra_pin:         sv('kPin'),
    kra_business:    sv('kBiz') || COMPANY,
    kra_period:      sv('kPeriod'),
    kra_etr:         sv('kEtr'),
    kra_return_type: sv('kReturnType'),
    kra_remarks:     sv('kRemarks'),
    invoices:        JSON.parse(JSON.stringify(INVOICES)), // snapshot of today's credit invoices
    deliveries:      JSON.parse(JSON.stringify(DELIVERIES)),
    attendants:      JSON.parse(JSON.stringify(ATTENDANTS)),
    receipts:        JSON.parse(JSON.stringify(RECEIPTS)),
    kra_branch:      sv('kBranch'),
    float_amount:    fv('fFloat'),  banked_amount: fv('fBanked'),
    mpesa_till:      sv('fMpesaTill'), mpesa_ref: sv('fMpesaRef'),
    credit_customer: sv('fCreditCust'),
    operator:        sv('fOperator'), shift: sv('fShift'),
    created_at: new Date().toISOString()
  };

  if (!ONLINE) { queueSave(rec); return; }
  // Server recomputes all figures and upserts on date + station
  try {
    const res = await api('POST', '/records', rec);
    toast((res.created ? '✅ Record saved — ' : '✅ Record updated — ') + rec.report_date + ' · ' + rec.station);
    // The server links each invoice to its account (making one-time accounts): keep its version
    if (res.record && Array.isArray(res.record.invoices)) { INVOICES = res.record.invoices; renderInvoices(); }
    if (res.record && Array.isArray(res.record.attendants)) { ATTENDANTS = res.record.attendants; renderAttendants(); renderRoster(); }
    await refreshRecs();
    refreshAlerts();
    loadCustomers();
  } catch (e) {
    if (!ONLINE) { queueSave(rec); return; }               // connection dropped while saving
    toast('⚠️ Save failed: ' + e.message, true);
  }
}

// ── Station filter toggle ─────────────────────────────────────────────────────
function toggleStationFilter() {
  const sel = $('filterStation');
  if (!sel) return;
  const isHidden = sel.style.display === 'none';
  sel.style.display = isHidden ? 'block' : 'none';
  const btn = $('filterStationBtn');
  if (btn) btn.textContent = isHidden ? '✖ Hide Filter' : '🔽 Filter Branch';
  if (!isHidden) { sel.value = ''; loadRecs(); }
}

// ── Erase all records ─────────────────────────────────────────────────────────
async function eraseAllRecs() {
  if (!RECS.length) { toast('⚠️ No records to erase', true); return; }

  const filterBranch = $('filterStation') ? $('filterStation').value : '';
  const count = filterBranch
    ? RECS.filter(r => r.station === filterBranch).length
    : RECS.length;
  const target = filterBranch
    ? `all ${count} record${count !== 1 ? 's' : ''} for ${filterBranch}`
    : `ALL ${count} record${count !== 1 ? 's' : ''} from every branch`;

  const confirmed = await showConfirmModal(
    'Move Records to the Bin?',
    `This will move ${target} to the bin.\n\nAn admin can restore them from the bin.`
  );

  if (!confirmed) {
    toast('Cancelled — nothing was moved');
    return;
  }

  if (!requireOnline('erase records')) return;
  try {
    await api('DELETE', '/records' + (filterBranch ? '?station=' + encodeURIComponent(filterBranch) : ''));
    toast(filterBranch ? `🗑️ All records for ${filterBranch} moved to the bin` : '🗑️ All records moved to the bin');
    await refreshRecs();
  } catch (e) {
    toast('⚠️ Erase failed: ' + e.message, true);
  }
}

// ── Invoice / Credit Customer management ──────────────────────────────────────
async function addInvoice() {
  const customer = sv('invCustomer');
  const company  = sv('invCompany');
  const carReg   = sv('invCarReg').toUpperCase();
  const phone    = sv('invPhone');
  const fuelType = sv('invFuelType');
  const amount   = fv('invAmount');

  if (!customer) { toast('⚠️ Enter customer name', true); return; }
  if (!amount || amount <= 0) { toast('⚠️ Enter a valid invoice amount', true); return; }

  // Warn before taking a credit account over its limit
  const account = CUSTOMERS.find(c => String(c.id) === sv('invAccount'));
  if (account && account.credit_limit > 0) {
    const savedToday = (currentRecord()?.invoices || []).filter(i => Number(i.customer_id) === account.id)
      .reduce((s, i) => s + Number(i.amount || 0), 0);
    const unsaved = INVOICES.filter(i => Number(i.customer_id) === account.id).reduce((s, i) => s + i.amount, 0);
    const after = account.balance - savedToday + unsaved + amount;
    if (after > account.credit_limit) {
      const ok = await showConfirmModal('Over the credit limit',
        `${account.name} would owe KES ${fmt(after)}, over their limit of KES ${fmt(account.credit_limit)}.\n\nAdd the invoice anyway?`);
      if (!ok) return;
    }
  }

  const inv = {
    id: Date.now(),
    invoiceNo: 'INV-' + (sv('fDate') || todayLocal()).replace(/-/g,'') + '-' + String(INVOICES.length + 1).padStart(3,'0'),
    date: sv('fDate') || todayLocal(),
    station: sv('fStation'),
    customer, company, carReg, phone, fuelType, amount, attendant: sv('invAttendant'),
    customer_id: account ? account.id : 0,
    created_at: new Date().toISOString()
  };

  INVOICES.push(inv);
  renderInvoices();
  syncInvoicesToCredit();

  // Clear the form for next entry
  ['invCustomer','invCompany','invCarReg','invPhone','invAmount','invAccount'].forEach(id => { if($(id)) $(id).value=''; });
  $('invAccountNote').textContent = '';
  toast('🧾 Invoice added for ' + customer);
}

async function deleteInvoice(id) {
  const ok = await showConfirmModal('Delete Invoice?', 'This invoice will be permanently removed.');
  if (!ok) return;
  INVOICES = INVOICES.filter(i => i.id !== id);
  renderInvoices();
  syncInvoicesToCredit();
  toast('🗑️ Invoice deleted');
}

function renderInvoices() {
  const tbody = $('invoiceBody');
  if (!tbody) return;

  if (!INVOICES.length) {
    tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;padding:24px;color:var(--mut);font-family:var(--mono);font-size:.74rem">
      No invoices added yet — fill the form above.
    </td></tr>`;
  } else {
    tbody.innerHTML = INVOICES.map((inv, i) => `
      <tr>
        <td style="color:var(--mut)">${i+1}</td>
        <td translate="no">${esc(inv.customer)}${inv.attendant ? `<br><small style="color:var(--mut)">served by ${esc(inv.attendant)}</small>` : ''}</td>
        <td translate="no" style="color:var(--acc2)">${esc(inv.company || '—')}</td>
        <td translate="no" style="color:var(--blue)">${esc(inv.carReg || '—')}</td>
        <td translate="no">${esc(inv.phone || '—')}</td>
        <td>${esc(inv.fuelType)}</td>
        <td style="color:var(--purple)">KES ${fmt(inv.amount)}</td>
        <td><button class="btn btn-o" style="padding:3px 9px;font-size:.65rem" onclick="printInvoice(${Number(inv.id)})">🖨️</button></td>
        <td><button class="btn btn-r" style="padding:3px 9px;font-size:.65rem" onclick="deleteInvoice(${Number(inv.id)})">✕</button></td>
      </tr>
    `).join('');
  }

  const totalInvoiced = INVOICES.reduce((sum, inv) => sum + inv.amount, 0);
  if ($('invCount'))      $('invCount').textContent = INVOICES.length;
  if ($('invTotalDisp'))  $('invTotalDisp').textContent = 'KES ' + fmt(totalInvoiced);
}

// ── Push invoice total into the Credit Sales field automatically ─────────────
// ── Miscellaneous expenses: itemised list ─────────────────────────────────────
function toggleMiscPanel() {
  const panel = $('miscPanel');
  const icon  = $('miscToggleIcon');
  if (!panel) return;
  const isHidden = panel.style.display === 'none';
  panel.style.display = isHidden ? 'block' : 'none';
  if (icon) icon.textContent = isHidden ? '▾' : '▸';
  if (isHidden) {
    const nameField = $('miscItemName');
    if (nameField) nameField.focus();
  }
}

function addMiscItem() {
  const name   = sv('miscItemName');
  const amount = fv('miscItemAmount');

  if (!name) {
    toast('⚠️ Enter what the expense was for', true);
    $('miscItemName').focus();
    return;
  }
  if (amount <= 0) {
    toast('⚠️ Enter a valid amount', true);
    $('miscItemAmount').focus();
    return;
  }

  MISC_ITEMS.push({
    id: Date.now(),
    name: name,
    amount: r2(amount)
  });

  $('miscItemName').value = '';
  $('miscItemAmount').value = '';
  $('miscItemName').focus();

  renderMiscItems();
  syncMiscToExpenses();
  toast('✅ Added: ' + name + ' — KES ' + fmt(amount));
}

function deleteMiscItem(id) {
  MISC_ITEMS = MISC_ITEMS.filter(i => i.id !== id);
  renderMiscItems();
  syncMiscToExpenses();
}

function renderMiscItems() {
  const list = $('miscItemsList');
  if (!list) return;

  if (!MISC_ITEMS.length) {
    list.innerHTML = `<div style="font-family:var(--mono);font-size:.74rem;color:var(--mut);padding:6px 0">
      No items yet — add each miscellaneous expense below.</div>`;
  } else {
    list.innerHTML = MISC_ITEMS.map(item => `
      <div style="display:flex;align-items:center;gap:10px;background:var(--s2);
        border:1px solid var(--brd);border-radius:7px;padding:8px 12px;font-family:var(--mono);font-size:.78rem">
        <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--txt)" translate="no" title="${esc(item.name)}">${esc(item.name)}</span>
        <span style="flex-shrink:0;color:var(--acc2);font-weight:600">KES ${fmt(item.amount)}</span>
        <button class="btn btn-r" style="flex-shrink:0;padding:2px 8px;font-size:.62rem"
          onclick="deleteMiscItem(${Number(item.id)})">✕</button>
      </div>
    `).join('');
  }

  const total = MISC_ITEMS.reduce((sum, i) => sum + i.amount, 0);
  $('miscItemCount').textContent = MISC_ITEMS.length;
  $('miscItemsTotal').textContent = 'KES ' + fmt(total);
}

function syncMiscToExpenses() {
  const total = r2(MISC_ITEMS.reduce((sum, i) => sum + i.amount, 0));
  const miscField = $('eMisc');
  if (miscField) miscField.value = total > 0 ? total.toFixed(2) : '';
  calc();
}

// ── Gases & Lubricants: itemised sales list ───────────────────────────────────
function addGasItem() {
  const name  = sv('gasItemName');
  const cat   = sv('gasItemCategory') || 'Gas';
  const qty   = fv('gasItemQty') || 1;
  const price = fv('gasItemPrice');

  if (!name) {
    toast('⚠️ Enter the product name', true);
    $('gasItemName').focus();
    return;
  }
  if (qty <= 0) {
    toast('⚠️ Quantity must be at least 1', true);
    $('gasItemQty').focus();
    return;
  }
  if (price <= 0) {
    toast('⚠️ Enter a valid unit price', true);
    $('gasItemPrice').focus();
    return;
  }

  GAS_ITEMS.push({
    id: Date.now(),
    name: name,
    category: cat,
    qty: qty,
    price: r2(price)
  });

  $('gasItemName').value = '';
  $('gasItemQty').value = '1';
  $('gasItemPrice').value = '';
  $('gasItemName').focus();

  renderGasItems();
  calc();
  toast('✅ Added: ' + qty + ' × ' + name + ' — KES ' + fmt(qty * price));
}

function deleteGasItem(id) {
  GAS_ITEMS = GAS_ITEMS.filter(i => i.id !== id);
  renderGasItems();
  calc();
}

function renderGasItems() {
  const list = $('gasItemsList');
  if (!list) return;

  if (!GAS_ITEMS.length) {
    list.innerHTML = `<div style="font-family:var(--mono);font-size:.74rem;color:var(--mut);padding:6px 0">
      No items yet — add each gas cylinder or lubricant product sold today.</div>`;
  } else {
    list.innerHTML = GAS_ITEMS.map(item => {
      const lineTotal = item.qty * item.price;
      const catColor = item.category === 'Gas' ? 'var(--acc2)'
                      : item.category === 'Lubricant' ? 'var(--blue)' : 'var(--purple)';
      return `
      <div style="display:flex;align-items:center;gap:10px;background:var(--s2);
        border:1px solid var(--brd);border-radius:7px;padding:8px 12px;font-family:var(--mono);font-size:.78rem">
        <span style="flex:2;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--txt)" translate="no" title="${esc(item.name)}">${esc(item.name)}</span>
        <span style="flex-shrink:0;color:${catColor};font-size:.68rem;border:1px solid ${catColor};
          border-radius:4px;padding:1px 7px;text-align:center">${esc(item.category)}</span>
        <span style="flex-shrink:0;color:var(--mut);white-space:nowrap">${esc(item.qty)} × KES ${fmt(item.price)}</span>
        <span style="flex-shrink:0;color:var(--acc2);font-weight:600;text-align:right;white-space:nowrap">KES ${fmt(lineTotal)}</span>
        <button class="btn btn-r" style="flex-shrink:0;padding:2px 8px;font-size:.62rem"
          onclick="deleteGasItem(${Number(item.id)})">✕</button>
      </div>`;
    }).join('');
  }

  const gasTotal  = GAS_ITEMS.filter(i => i.category === 'Gas').reduce((s,i)=>s+(i.qty*i.price),0);
  const lubeTotal = GAS_ITEMS.filter(i => i.category === 'Lubricant').reduce((s,i)=>s+(i.qty*i.price),0);
  const grandTotal = GAS_ITEMS.reduce((s,i)=>s+(i.qty*i.price),0);

  $('gasItemCount').textContent = GAS_ITEMS.length;
  $('gasCategoryTotal').textContent = 'KES ' + fmt(gasTotal);
  $('lubeCategoryTotal').textContent = 'KES ' + fmt(lubeTotal);
  $('gasItemsTotal').textContent = 'KES ' + fmt(grandTotal);
}

function syncInvoicesToCredit() {
  const totalInvoiced = INVOICES.reduce((sum, inv) => sum + inv.amount, 0);
  const creditField = $('fCredit');
  if (creditField) {
    creditField.value = totalInvoiced > 0 ? totalInvoiced.toFixed(2) : '';
    creditField.readOnly = INVOICES.length > 0;
  }
  // Reflect customer names in the credit customer field
  const custField = $('fCreditCust');
  if (custField && INVOICES.length) {
    custField.value = INVOICES.map(i => i.customer).join(', ');
  }
  calc();
}

// ── Print a single invoice as a clean receipt ─────────────────────────────────
function printInvoice(id) {
  const inv = INVOICES.find(i => i.id === id);
  if (!inv) return;

  const win = window.open('', '_blank', 'width=420,height=600');
  win.document.write(`
    <html><head><title>${esc(inv.invoiceNo)}</title>
    <style>
      body{font-family:'IBM Plex Mono',monospace;padding:24px;color:#111;max-width:380px;margin:0 auto}
      h1{font-size:16px;margin:0 0 2px}
      .sub{font-size:11px;color:#666;margin-bottom:16px}
      .row{display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid #ddd;font-size:12.5px}
      .row span:last-child{font-weight:600}
      .total{margin-top:14px;padding-top:10px;border-top:2px solid #111;font-size:15px;display:flex;justify-content:space-between;font-weight:700}
      .foot{margin-top:24px;font-size:10px;color:#888;text-align:center}
    </style></head>
    <body>
      <h1>⛽ ${esc(inv.station || 'Dashaj Kenya')}</h1>
      <div class="sub">Fuel Credit Invoice &nbsp;·&nbsp; ${esc(inv.invoiceNo)}</div>
      <div class="row"><span>Date</span><span>${esc(inv.date)}</span></div>
      <div class="row"><span>Customer Name</span><span>${esc(inv.customer)}</span></div>
      <div class="row"><span>Company</span><span>${esc(inv.company || '—')}</span></div>
      <div class="row"><span>Car Reg. No.</span><span>${esc(inv.carReg || '—')}</span></div>
      <div class="row"><span>Phone Number</span><span>${esc(inv.phone || '—')}</span></div>
      <div class="row"><span>Fuel Type</span><span>${esc(inv.fuelType)}</span></div>
      <div class="total"><span>AMOUNT DUE</span><span>KES ${fmt(inv.amount)}</span></div>
      <div class="foot">Thank you for fuelling with us.<br>This is a credit invoice — payment terms apply.</div>
    </body></html>
  `);
  win.document.close();
  win.focus();
  setTimeout(() => win.print(), 300);
}

// ── Load & render records table ───────────────────────────────────────────────
function loadRecs() {

  // Apply branch filter if active
  const filterBranch = $('filterStation') ? $('filterStation').value : '';
  const display = filterBranch ? RECS.filter(r => r.station === filterBranch) : RECS;

  const countEl = $('recCount');
  if (countEl) {
    countEl.textContent = filterBranch
      ? `${display.length} of ${RECS.length} record${RECS.length !== 1 ? 's' : ''} (${filterBranch})`
      : `${RECS.length} record${RECS.length !== 1 ? 's' : ''} — all branches`;
  }

  const tbody = $('recBody');
  if (!tbody) return;

  if (!display.length) {
    tbody.innerHTML = `<tr><td colspan="16" style="text-align:center;padding:36px;
      color:var(--mut);font-family:var(--mono);font-size:.76rem">
      ${filterBranch ? `No records for ${esc(filterBranch)} yet.` : 'No records saved yet.'}<br>
      Fill in today\'s data and click 💾 Save Daily Record.
    </td></tr>`;
    return;
  }

  try {
    tbody.innerHTML = display.map(r => {
      if (r.pending) {
        return `<tr><td style="color:var(--mut)">—</td><td>${esc(r.report_date)}</td>
          <td translate="no" style="color:var(--acc2)">${esc(r.station)}</td><td translate="no">${esc(r.operator || '—')}</td>
          <td colspan="10" style="color:var(--mut)">${r.pending_error
            ? '⚠️ Not accepted: ' + esc(r.pending_error) : 'Saved on this phone — will be sent when online'}</td>
          <td><span class="badge bw">⏳ Waiting to send</span></td>
          <td><button class="btn btn-r btn-xs" onclick="discardQueued('${esc(r.report_date)}', '${esc(r.station)}')">✕</button></td></tr>`;
      }
      const idLabel   = r.uid ? r.uid.slice(-6) : String(r.id).slice(-6);
      const profit    = Number(r.net_profit  || 0);
      const vat       = Number(r.output_vat  || 0);
      const tax       = Number(r.total_tax   || 0);
      const mpesa     = Number(r.mpesa_amount|| 0);
      const cash      = Number(r.cash_amount || 0);
      const expenses  = Number(r.total_expenses || 0);
      const gross     = Number(r.gross_revenue  || 0);
      const pLit      = Number(r.petrol_litres  || 0);
      const dLit      = Number(r.diesel_litres  || 0);
      const totLit    = Number(r.total_litres   || 0);
      const safeId    = r.id;

      return `<tr data-id="${safeId}" onclick="openDetail(event, ${safeId})" style="cursor:pointer">
        <td style="color:var(--mut)">${idLabel}</td>
        <td>${esc(r.report_date || '—')}</td>
        <td style="color:var(--acc2);max-width:120px;overflow:hidden;text-overflow:ellipsis" translate="no">${esc(r.station || '—')}</td>
        <td translate="no">${esc(r.operator || '—')}</td>
        <td>${fmtL(pLit)}</td>
        <td>${fmtL(dLit)}</td>
        <td style="color:var(--blue)">${fmtL(totLit)}</td>
        <td style="color:var(--acc2)">KES ${fmt(gross)}</td>
        <td style="color:#00a651">KES ${fmt(mpesa)}</td>
        <td>KES ${fmt(cash)}</td>
        <td style="color:var(--red)">KES ${fmt(expenses)}</td>
        <td class="priv"><span class="badge ${profit >= 0 ? 'bg' : 'br'}">KES ${fmt(profit)}</span></td>
        <td>KES ${fmt(vat)}</td>
        <td class="priv" style="color:var(--acc2)">KES ${fmt(tax)}</td>
        <td>${r.approved_at ? '<span class="badge bg">✅ Approved</span>' : '<span class="badge by">Open</span>'}${(r.opening_mismatches || []).length ? ' <span class="badge br" title="Openings differ from the previous day">⚠️</span>' : ''}</td>
        <td class="no-staff">
          <button class="btn btn-r btn-xs" data-id="${safeId}"
            onclick="event.stopPropagation();delRec(this)">✕</button>
        </td>
      </tr>`;
    }).join('');
  } catch(e) {
    console.error('loadRecs render error:', e);
    tbody.innerHTML = `<tr><td colspan="16" style="color:var(--red);padding:20px;font-family:var(--mono);font-size:.74rem">
      Render error: ${esc(e.message)}
    </td></tr>`;
  }
}

// ── Delete a record ───────────────────────────────────────────────────────────
async function delRec(btn) {
  const ok = await showConfirmModal('Move to Bin?', 'This record will be moved to the bin. An admin can restore it.');
  if (!ok) return;

  const id = Number(btn.dataset.id);
  if (isNaN(id)) {
    toast('⚠️ Could not identify this record', true);
    return;
  }

  if (!requireOnline('delete records')) return;
  try {
    await api('DELETE', '/records/' + id);
    toast('🗑️ Moved to the bin');
  } catch (e) {
    toast('⚠️ Delete failed: ' + e.message, true);
  }
  await refreshRecs();
}

// ── Open the full detail view for one record ──────────────────────────────────
let DETAIL_ID = null; // tracks which record is currently shown, for delete-from-modal

function openDetail(evt, id) {
  // Ignore the click if it originated from the delete button (handled separately)
  if (evt && evt.target && evt.target.closest && evt.target.closest('button')) return;

  const r = RECS.find(rec => Number(rec.id) === Number(id));
  if (!r) { toast('⚠️ Record not found', true); return; }

  DETAIL_ID = Number(id);
  loadHistory(id);
  const lockedForMe = !!r.approved_at || (!!lockReason(r.report_date, r) && !(USER && USER.role === 'admin'));
  $('rdDeleteBtn').disabled = lockedForMe;
  $('rdApproval').textContent = r.approved_at
    ? '✅ Approved by ' + r.approved_by + ' · ' + new Date(r.approved_at).toLocaleString(LOCALE)
    : 'Open — not yet approved';
  $('rdApproveBtn').hidden = !(!r.approved_at && canApprove());
  $('rdReopenBtn').hidden = !(r.approved_at && USER && USER.role === 'admin');
  const mism = r.opening_mismatches || [];
  $('rdMismatchSec').hidden = !mism.length;
  $('rdMismatches').innerHTML = mism.map(m => {
    const label = FIELD_LABELS[m.field] || m.field;
    return `<div class="m-row"><span>${esc(label)}</span><span class="bad">entered ${fmt(m.entered)} · closing ${esc(m.from_date)} was ${fmt(m.expected)}</span></div>`;
  }).join('');
  const rcs = r.receipts || [];
  $('rdReceiptsSec').hidden = !rcs.length;
  $('rdReceipts').innerHTML = rcs.map(x => receiptTile(x, false)).join('');
  const dels = r.deliveries || [];
  $('rdDeliveriesSec').hidden = !dels.length;
  $('rdDeliveries').innerHTML = dels.map(d => {
    const { short } = deliveryChecks(d);
    return `<div class="m-row"><span translate="no">${esc(FUEL_NAMES[d.fuel] || d.fuel)} · ${esc(d.supplier || '—')} · ${esc(d.note_no || '—')} · ${esc(d.truck_reg || '—')}</span>
      <span>${fmt(d.litres_received)} L${short > 0.5 ? ' <span class="bad">(short ' + fmt(short) + ' L)</span>' : ''}</span></div>`;
  }).join('');

  const num = v => Number(v || 0);

  // Header
  $('rdStation').textContent = r.station || 'Unknown Station';
  $('rdDate').textContent = r.report_date
    ? new Date(r.report_date + 'T00:00:00').toLocaleDateString(LOCALE,
        { weekday:'long', day:'numeric', month:'long', year:'numeric' })
    : (r.created_at ? new Date(r.created_at).toLocaleDateString(LOCALE) : '—');
  if (r.operator) $('rdDate').textContent += '  ·  Operator: ' + r.operator;
  if (r.last_edited_by && r.last_edited_by !== r.operator) $('rdDate').textContent += '  ·  Last changed by: ' + r.last_edited_by;

  // Fuel
  $('rdPetrol').textContent = fmtL(num(r.petrol_litres)) + ' L  ·  KES ' + fmt(num(r.petrol_litres) * num(r.petrol_price));
  $('rdDiesel').textContent = fmtL(num(r.diesel_litres)) + ' L  ·  KES ' + fmt(num(r.diesel_litres) * num(r.diesel_price));
  $('rdKero').textContent   = fmtL(num(r.kero_litres))   + ' L  ·  KES ' + fmt(num(r.kero_litres) * num(r.kero_price));
  $('rdTotalL').textContent = fmtL(num(r.total_litres)) + ' L';

  // Each pump's readings, then the sales-meter cross-check per fuel (only if recorded)
  const pumpSec = $('rdPumpSec'), pumpList = $('rdPumpItems');
  const rttOf = id => Math.max(0, num(r[pumpField(id, 'rtt')]));
  const moved = (id, kind) => Math.max(0, Math.max(0, num(r[pumpField(id, kind + 'close')]) - num(r[pumpField(id, kind + 'open')]))
    - rttOf(id) * (kind ? num(r[pumpFuel(id) + '_price']) : 1));
  const pumpRows = PUMPS.filter(([id]) => PUMP_READINGS.some(x => num(r[pumpField(id, x)])))
    .map(([id, fuel]) => `<div class="m-row"><span>⛽ ${pumpName(id)} · ${FUEL_LABEL[fuel]}</span>
      <span>${fmtL(moved(id, ''))} L${moved(id, 'sales_') ? ' · KES ' + fmt(moved(id, 'sales_')) : ''}${rttOf(id) ? ' · ↩️ ' + fmtL(rttOf(id)) + ' L RTT' : ''}</span></div>`);
  if (num(r.total_rtt)) pumpRows.push(`<div class="m-row" style="color:var(--acc2)"><span>↩️ Returned to tank: ${fmtL(num(r.total_rtt))} L</span>
      <span translate="no">${esc(r.rtt_note || 'no reason given')}</span></div>`);
  const fuelPumpData = [
    { label: 'Petrol', fuel: 'petrol', calcRev: num(r.petrol_litres) * num(r.petrol_price) },
    { label: 'Diesel', fuel: 'diesel', calcRev: num(r.diesel_litres) * num(r.diesel_price) },
    { label: 'Kerosene', fuel: 'kero', calcRev: num(r.kero_litres) * num(r.kero_price) },
  ].filter(f => num(r[f.fuel + '_sales_open']) || num(r[f.fuel + '_sales_close']));

  if (pumpRows.length || fuelPumpData.length) {
    pumpSec.style.display = 'block';
    pumpList.innerHTML = pumpRows.join('') + fuelPumpData.map(f => {
      const pumpTotal = r[f.fuel + '_pump_sales'] !== undefined ? num(r[f.fuel + '_pump_sales'])
        : Math.max(0, num(r[f.fuel + '_sales_close']) - num(r[f.fuel + '_sales_open']));
      const variance = r2(f.calcRev - pumpTotal);
      const color = Math.abs(variance) < 1 ? 'var(--acc)' : Math.abs(variance) < 50 ? 'var(--acc2)' : 'var(--red)';
      return `<div class="m-row"><span>${f.label} — Pump Sales Total</span><span>KES ${fmt(pumpTotal)}</span></div>
              <div class="m-row" style="padding-left:12px;font-size:.72rem"><span>↳ vs Calculated Revenue</span><span style="color:${color}">Variance: KES ${fmt(variance)}</span></div>`;
    }).join('');
  } else {
    pumpSec.style.display = 'none';
  }

  // Tank dip reconciliation (only shown if dip data was recorded)
  const dipSec = $('rdDipSec'), dipList = $('rdDipItems');
  const fuelDipData = [
    { label: 'Petrol', open: r.petrol_dip_open, delivered: r.petrol_delivered, close: r.petrol_dip_close, sold: num(r.petrol_litres) },
    { label: 'Diesel', open: r.diesel_dip_open, delivered: r.diesel_delivered, close: r.diesel_dip_close, sold: num(r.diesel_litres) },
    { label: 'Kerosene', open: r.kero_dip_open, delivered: r.kero_delivered, close: r.kero_dip_close, sold: num(r.kero_litres) },
  ].filter(f => num(f.open) || num(f.close));

  if (fuelDipData.length) {
    dipSec.style.display = 'block';
    dipList.innerHTML = fuelDipData.map(f => {
      const expected = r2(num(f.open) + num(f.delivered) - f.sold);
      const variance = r2(num(f.close) - expected);
      const color = Math.abs(variance) < 10 ? 'var(--acc)' : variance < 0 ? 'var(--red)' : 'var(--acc2)';
      const varLabel = Math.abs(variance) < 10 ? 'Within tolerance' : variance < 0 ? 'Stock short' : 'Stock surplus';
      return `<div class="m-row"><span>${f.label} — Expected Stock</span><span>${fmtL(expected)} L</span></div>
              <div class="m-row"><span>${f.label} — Closing Dip</span><span>${fmtL(num(f.close))} L</span></div>
              <div class="m-row" style="padding-left:12px;font-size:.72rem"><span>↳ ${varLabel}</span><span style="color:${color}">Variance: ${fmtL(variance)} L</span></div>`;
    }).join('');
  } else {
    dipSec.style.display = 'none';
  }

  // Gases & Lubricants (only show section if items exist)
  const gasSec = $('rdGasSec'), gasList = $('rdGasItems');
  if (r.gas_items && r.gas_items.length) {
    gasSec.style.display = 'block';
    gasList.innerHTML = r.gas_items.map(i =>
      `<div class="m-row"><span translate="no">${esc(i.name)} (${esc(i.category)}) — ${esc(i.qty)} × KES ${fmt(i.price)}</span><span>KES ${fmt(i.qty * i.price)}</span></div>`
    ).join('') + `<div class="m-row" style="border-top:1px solid var(--brd);margin-top:4px;padding-top:6px">
      <span><b>Gas/Lube Revenue</b></span><span>KES ${fmt(r.gas_lube_revenue || 0)}</span></div>`;
  } else {
    gasSec.style.display = 'none';
  }

  // Payments
  const collected = num(r.mpesa_amount) + num(r.cash_amount) + num(r.credit_amount) + num(r.card_amount);
  $('rdMpesa').textContent  = 'KES ' + fmt(num(r.mpesa_amount));
  $('rdMpesaRxRow').hidden = !r.mpesa_received_count;
  $('rdMpesaRx').textContent = r.mpesa_received_count
    ? `KES ${fmt(num(r.mpesa_received))} (${r.mpesa_received_count} payment${r.mpesa_received_count === 1 ? '' : 's'})` : '';
  $('rdCash').textContent   = 'KES ' + fmt(num(r.cash_amount));
  $('rdCredit').textContent = 'KES ' + fmt(num(r.credit_amount));
  $('rdCard').textContent   = 'KES ' + fmt(num(r.card_amount));
  $('rdTotalCollected').textContent = 'KES ' + fmt(collected);
  $('rdDebtRow').hidden = !num(r.debt_collected);
  $('rdDebt').textContent = num(r.debt_collected)
    ? `KES ${fmt(num(r.debt_collected))} (${r.debt_collected_count} payment${r.debt_collected_count === 1 ? '' : 's'})` : '';

  // Credit invoices (only show section if any exist)
  const invSec = $('rdInvoiceSec'), invList = $('rdInvoiceItems');
  if (r.invoices && r.invoices.length) {
    invSec.style.display = 'block';
    invList.innerHTML = r.invoices.map(inv =>
      `<div class="m-row"><span translate="no">${esc(inv.customer || '—')}${esc(inv.company ? ' · ' + inv.company : '')}${esc(inv.carReg ? ' · ' + inv.carReg : '')}</span><span>KES ${fmt(inv.amount || 0)}</span></div>`
    ).join('');
  } else {
    invSec.style.display = 'none';
  }

  // Expenses
  $('rdWages').textContent = 'KES ' + fmt(num(r.exp_wages));
  $('rdElec').textContent  = 'KES ' + fmt(num(r.exp_elec));
  $('rdWater').textContent = 'KES ' + fmt(num(r.exp_water));
  $('rdMaint').textContent = 'KES ' + fmt(num(r.exp_maint));
  $('rdLubes').textContent = 'KES ' + fmt(num(r.exp_lubes));
  $('rdMisc').textContent  = 'KES ' + fmt(num(r.exp_misc));

  const miscList = $('rdMiscItems');
  if (r.misc_items && r.misc_items.length) {
    miscList.innerHTML = r.misc_items.map(i =>
      `<div class="m-row" style="padding-left:12px;font-size:.72rem;color:var(--mut)"><span translate="no">↳ ${esc(i.name)}</span><span>KES ${fmt(i.amount)}</span></div>`
    ).join('');
  } else {
    miscList.innerHTML = '';
  }

  $('rdTotalExp').textContent = 'KES ' + fmt(num(r.total_expenses));

  // P&L
  $('rdGross').textContent     = 'KES ' + fmt(num(r.gross_revenue));
  $('rdTotalCost').textContent = 'KES ' + fmt(num(r.total_cost));
  $('rdProfit').textContent    = 'KES ' + fmt(num(r.net_profit));
  $('rdProfit').style.color    = num(r.net_profit) >= 0 ? 'var(--acc)' : 'var(--red)';
  $('rdMargin').textContent    = (num(r.profit_margin)).toFixed(1) + '%';

  // KRA
  $('rdVat').textContent    = 'KES ' + fmt(num(r.output_vat));
  $('rdInVat').textContent  = 'KES ' + fmt(num(r.input_vat));
  $('rdEtims').textContent  = (num(r.etims_sales) ? 'KES ' + fmt(num(r.etims_sales)) + (num(r.etims_gap) > 1 ? ` (KES ${fmt(num(r.etims_gap))} short)` : ' ✅') : 'Not entered')
    + (r.etims_import ? ' · 📥 from the eTIMS report' : '');
  $('rdTax').textContent    = 'KES ' + fmt(num(r.total_tax));
  $('rdKraPin').textContent  = r.kra_pin || '—';
  $('rdKraType').textContent = r.kra_return_type || '—';

  // Remarks
  const remarksSec = $('rdRemarksSec');
  if (r.kra_remarks) {
    remarksSec.style.display = 'block';
    $('rdRemarks').textContent = r.kra_remarks;
  } else {
    remarksSec.style.display = 'none';
  }

  $('detailOverlay').classList.add('open');
}

function closeDetail() {
  $('detailOverlay').classList.remove('open');
  DETAIL_ID = null;
}

// ── In-page confirm modal: replaces native confirm() which some browsers ──────
// silently suppress or auto-dismiss with no visible feedback to the user.
let _confirmResolve = null;

function showConfirmModal(title, message) {
  return new Promise(resolve => {
    $('confirmTitle').textContent = title;
    $('confirmMessage').textContent = message;
    _confirmResolve = resolve;
    $('confirmOverlay').classList.add('open');
  });
}

function closeConfirmModal(result) {
  $('confirmOverlay').classList.remove('open');
  if (_confirmResolve) {
    _confirmResolve(result);
    _confirmResolve = null;
  }
}

async function deleteFromDetail() {
  if (DETAIL_ID === null) return;
  const ok = await showConfirmModal('Move to Bin?', 'This record will be moved to the bin. An admin can restore it.');
  if (!ok) return;

  if (!requireOnline('delete records')) return;
  try {
    await api('DELETE', '/records/' + DETAIL_ID);
    toast('🗑️ Moved to the bin');
  } catch (e) {
    toast('⚠️ Delete failed: ' + e.message, true);
  }
  closeDetail();
  await refreshRecs();
}

// ── Analytics ─────────────────────────────────────────────────────────────────
function renderAnalytics() {

  // Last 7 days — sort newest first, take up to 7, reverse for chart order
  const sorted = [...RECS].sort((a, b) => {
    const da = a.report_date || a.created_at || '';
    const db = b.report_date || b.created_at || '';
    return db.localeCompare(da);
  });
  const week = sorted.slice(0, 7).reverse();

  renderBars('chartRev',    week, 'gross_revenue',  'var(--acc)');
  renderBars('chartProfit', week, 'net_profit',     'var(--purple)');
  renderBars('chartLit',    week, 'total_litres',   'var(--blue)');

  // All-time totals
  const totals = RECS.reduce((a, r) => {
    a.rev    += Number(r.gross_revenue  || 0);
    a.lit    += Number(r.total_litres   || 0);
    a.profit += Number(r.net_profit     || 0);
    a.tax    += Number(r.total_tax      || 0);
    a.mpesa  += Number(r.mpesa_amount   || 0);
    a.cash   += Number(r.cash_amount    || 0);
    a.days   += 1;
    return a;
  }, { rev:0, lit:0, profit:0, tax:0, mpesa:0, cash:0, days:0 });

  const allTimeEl = $('allTime');
  if (!allTimeEl) return;

  if (!RECS.length) {
    allTimeEl.innerHTML = `<div style="color:var(--mut);font-family:var(--mono);font-size:.74rem;padding:8px">
      No records yet — save a daily entry first.</div>`;
    return;
  }

  allTimeEl.innerHTML = [
    ['Days Recorded',      totals.days],
    ['Total Revenue',      'KES ' + fmt(totals.rev)],
    ['Total Litres Sold',  fmt(totals.lit) + ' L'],
    ...(seesProfit() ? [['Total Net Profit', 'KES ' + fmt(totals.profit)],
      ['Avg Daily Profit', 'KES ' + fmt(totals.days > 0 ? totals.profit / totals.days : 0)]] : []),
    ['Total M-Pesa',       'KES ' + fmt(totals.mpesa)],
    ['Total Cash',         'KES ' + fmt(totals.cash)],
    ...(seesProfit() ? [['Total VAT Payable', 'KES ' + fmt(totals.tax)]] : []),
  ].map(([k, v]) =>
    `<div class="stat-row"><span>${k}</span><span>${v}</span></div>`
  ).join('');
}

// ── Bar chart renderer ────────────────────────────────────────────────────────
function renderBars(id, data, field, color) {
  const el = $(id);
  if (!el) return;

  if (!data || !data.length) {
    el.innerHTML = `<div style="color:var(--mut);font-family:var(--mono);
      font-size:.74rem;padding:8px 0">No data yet — save records to see charts.</div>`;
    return;
  }

  const max = Math.max(...data.map(r => Math.abs(Number(r[field]) || 0)), 1);

  el.innerHTML = data.map(r => {
    const v   = Number(r[field]) || 0;
    const pct = Math.min((Math.abs(v) / max * 100), 100).toFixed(1);
    const lbl = (r.report_date || '').substring(5) || '—';
    const barColor = v < 0 ? 'var(--red)' : color;
    return `<div class="cb-row">
      <div class="cb-lbl" title="${esc(r.report_date || '')}">${esc(lbl)}</div>
      <div class="cb-track">
        <div class="cb-fill" style="width:${pct}%;background:${barColor}"></div>
      </div>
      <div class="cb-val">${v < 0 ? '-' : ''}${fmt(Math.abs(v))}</div>
    </div>`;
  }).join('');
}

// ── KRA Modal ─────────────────────────────────────────────────────────────────
function openKra() {
  const c = COMP;
  $('mPin').textContent    = sv('kPin')||'—';
  $('mBiz').textContent    = sv('kBiz')||'—';
  $('mPeriod').textContent = sv('kPeriod')||'—';
  $('mRType').textContent  = 'VAT (monthly)';
  $('mEtr').textContent    = sv('kEtr')||'—';
  $('mDate').textContent   = sv('fDate')||new Date().toLocaleDateString(LOCALE);
  $('mPL').textContent     = fmtL(c.pL)+' L';
  $('mDL').textContent     = fmtL(c.dL)+' L';
  $('mKL').textContent     = fmtL(c.kL)+' L';
  $('mGross').textContent  = 'KES '+fmt(c.grossRev);
  $('mExVat').textContent  = 'KES '+fmt(c.exVat);
  $('mVat').textContent    = 'KES '+fmt(c.outputVAT);
  $('mInVat').textContent  = 'KES '+fmt(c.inputVat);
  $('mInVatRisk').textContent = 'KES '+fmt(c.inputVatRisk);
  $('mEtims').textContent  = c.etims ? 'KES '+fmt(c.etims) + (c.etimsGap > 1 ? ` (KES ${fmt(c.etimsGap)} short)` : ' ✅') : 'Not entered';
  $('mTotal').textContent  = 'KES '+fmt(c.totalTax);
  $('mRemarks').textContent = sv('kRemarks')||'None';
  $('kraOverlay').classList.add('open');
}
function closeKra() { $('kraOverlay').classList.remove('open'); }
$('kraOverlay').addEventListener('click', e => { if(e.target===$('kraOverlay')) closeKra(); });
$('etimsOverlay').addEventListener('click', e => { if (e.target === $('etimsOverlay')) closeEtims(); });
$('detailOverlay').addEventListener('click', e => { if(e.target===$('detailOverlay')) closeDetail(); });
$('confirmOverlay').addEventListener('click', e => { if(e.target===$('confirmOverlay')) closeConfirmModal(false); });
$('accountOverlay').addEventListener('click', e => { if(e.target===$('accountOverlay')) closeAccount(); });

// ── Export CSV ────────────────────────────────────────────────────────────────
function exportCSV() {
  if (!RECS.length) { toast('⚠️ No records to export yet', true); return; }
  let cols = [
    'report_date','station','operator',
    'petrol_litres','diesel_litres','kero_litres','total_litres',
    'gross_revenue','mpesa_amount','cash_amount','credit_amount','card_amount',
    'total_expenses','net_profit','profit_margin',
    'output_vat','total_tax','etims_sales',
    'kra_pin','kra_business','kra_period','kra_return_type',
    'created_at'
  ];
  const escape = v => {
    if (v === null || v === undefined) return '';
    let s = String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return s.includes(',') || s.includes('"') || s.includes('\n')
      ? '"' + s.replace(/"/g, '""') + '"'
      : s;
  };
  if (!seesProfit()) cols = cols.filter(c => !['net_profit', 'profit_margin'].includes(c));
  const hdr  = cols.join(',');
  const rows  = RECS.map(r => cols.map(c => escape(r[c])).join(','));
  const blob  = new Blob([hdr + '\n' + rows.join('\n')], { type: 'text/csv' });
  const a     = document.createElement('a');
  a.href      = URL.createObjectURL(blob);
  a.download  = `DashajKenya_${sv('fStation').replace(/\s+/g,'-') || 'Station'}_${todayLocal()}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(a.href);
  toast('📥 CSV exported — ' + RECS.length + ' records');
}

// ── Clear ─────────────────────────────────────────────────────────────────────
async function clearAll() {
  const ok = await showConfirmModal(
    'Clear All Form Data?',
    "This also clears today's invoice, misc, and gas/lube item lists."
  );
  if (!ok) return;
  document.querySelectorAll('input[type="number"]').forEach(i => { if(!i.readOnly) i.value=''; });
  ['kPin','kBiz','kPeriod','kBranch','kEtr','fMpesaTill','fMpesaRef','fCreditCust','kRemarks','fRttNote']
    .forEach(id => $(id) && ($(id).value=''));
  INVOICES = [];
  MISC_ITEMS = [];
  GAS_ITEMS = [];
  DELIVERIES = [];
  renderDeliveries();
  ATTENDANTS = [];
  renderAttendants();
  RECEIPTS = [];
  renderReceipts();
  if ($('fCredit')) { $('fCredit').readOnly = false; $('fCredit').value = ''; }
  if ($('eMisc')) { $('eMisc').value = ''; }
  renderInvoices();
  renderMiscItems();
  renderGasItems();
  calc();
  toast('🗑️ Form, invoices, misc items, and gas/lube sales cleared');
}

// ── Toast ─────────────────────────────────────────────────────────────────────
function toast(msg, isErr=false) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'show' + (isErr?' e':'');
  clearTimeout(t._t);
  t._t = setTimeout(() => t.className = '', 3200);
}

// ── Init ──────────────────────────────────────────────────────────────────────
// ── Get today's date in local time as YYYY-MM-DD (not UTC — avoids off-by-one) ──
// Today's date in Kenya (YYYY-MM-DD), whatever time zone the phone is set to, so the
// app and the server always agree on which day it is
function todayLocal() {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi' }).format(new Date());
  } catch (e) {
    const d = new Date(Date.now() + 3 * 3600 * 1000);       // EAT is UTC+3 all year
    return d.toISOString().slice(0, 10);
  }
}

// ── Apply today's date to the date field + header ────────────────────────────
function applyTodayDate() {
  const dateEl = $('fDate');
  if (dateEl) { dateEl.value = todayLocal(); dateEl.max = todayLocal(); }
  const now = new Date();
  $('hDate').textContent = now.toLocaleDateString(LOCALE,
    { weekday:'short', day:'numeric', month:'short', year:'numeric' });
}

// ── Watch for midnight rollover while the app stays open ─────────────────────
function startMidnightWatcher() {
  let lastKnownDate = todayLocal();
  setInterval(() => {
    const nowDate = todayLocal();
    if (nowDate !== lastKnownDate) {
      lastKnownDate = nowDate;
      applyTodayDate();
      loadRecordForDateAndStation();
      toast('📅 New day started — date auto-updated to ' + nowDate);
    }
  }, 60000); // check every minute
}

// ── Installable app: service worker caches the app shell for offline start ────
function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(e => console.warn('SW registration failed:', e));
  }
}

// Android/Chrome "Install app" prompt → show our own install button
let installPrompt = null;
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  installPrompt = e;
  $('installBtn').style.display = '';
});
async function installApp() {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = null;
  $('installBtn').style.display = 'none';
}

// ── Subscription: trial days left, when to pay, read-only once it has lapsed ──
let SUB = null;
const fmtKes = n => 'KES ' + Number(n || 0).toLocaleString('en-KE', { maximumFractionDigits: 0 });
const fmtDay = d => d ? new Date(d + 'T00:00:00').toLocaleDateString(LOCALE, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
const dayCount = n => `${n} day${n === 1 ? '' : 's'}`;

function payHow(s) {
  const p = s.pay_to || {};
  if (!p.shortcode) return s.sales_phone ? `Dashaj Kenya (call ${esc(s.sales_phone)})` : 'Dashaj Kenya';
  return p.type === 'paybill' ? `M-Pesa paybill <b>${esc(p.shortcode)}</b>, account <b translate="no">${esc(p.account)}</b>`
    : `M-Pesa till <b>${esc(p.shortcode)}</b>`;
}

async function loadSubscription() {
  try { SUB = (await api('GET', '/subscription')).subscription; } catch (e) { return; }
  renderSubBanner();
  if ($('accountOverlay').classList.contains('open')) renderSubSection();
}

function renderSubBanner() {
  const s = SUB, admin = USER && USER.role === 'admin';
  let cls = '', html = '';
  if (s && USER) {
    if (s.status === 'trial' && admin) {
      cls = s.days_left <= 7 ? 'due' : 'trial';
      html = `🎁 Free trial — <b>${dayCount(s.days_left)} left</b> (ends ${fmtDay(s.ends)}). To keep going, pay ${fmtKes(s.monthly)} a month to ${payHow(s)}.`;
    } else if (s.status === 'active' && admin && s.days_left <= 7) {
      cls = 'due';
      html = `💳 Paid until ${fmtDay(s.ends)} — ${dayCount(s.days_left)} left. Next payment: ${fmtKes(s.monthly)} to ${payHow(s)}.`;
    } else if (s.status === 'overdue' && admin) {
      cls = 'bad';
      html = `⚠️ Your subscription ended on ${fmtDay(s.ends)}. Pay ${fmtKes(s.monthly)} to ${payHow(s)} by ${fmtDay(s.grace_until)} — after that the app becomes read-only.`;
    } else if (s.status === 'locked') {
      cls = 'bad';
      html = `🔒 Read-only: the subscription ended on ${fmtDay(s.ends)}. Records can be viewed and downloaded, not saved. ` +
        (admin ? `Pay ${fmtKes(s.monthly)} to ${payHow(s)} and it opens again once the payment comes in.` : 'Ask your administrator to renew it.');
    } else if (s.status === 'suspended') {
      cls = 'bad';
      html = '🔒 This account is paused, so the app is read-only.' + (s.sales_phone ? ` Call ${esc(s.sales_phone)}.` : '');
    }
  }
  $('subBanner').hidden = !html;
  $('subBanner').className = 'sub-banner ' + cls;
  $('subBanner').innerHTML = html;
}

// Account → 💳 Subscription (admins of companies that pay)
function renderSubSection() {
  const s = SUB, show = !!(USER && USER.role === 'admin' && s && s.status !== 'free' && s.monthly != null);
  $('subSec').hidden = !show;
  if (!show) return;
  const state = {
    trial: `Free trial · ${dayCount(s.days_left)} left`, active: `Paid until ${fmtDay(s.ends)}`,
    overdue: '⚠️ Payment overdue', locked: '🔒 Read-only — not paid', suspended: '🔒 Paused'
  }[s.status] || s.status;
  $('subSum').textContent = state;
  const p = s.pay_to || {};
  const steps = !p.shortcode ? `<div>Call ${esc(s.sales_phone || 'Dashaj Kenya')} for payment details.</div>`
    : p.type === 'paybill'
      ? `<ol><li>M-Pesa → Lipa na M-Pesa → <b>Pay Bill</b></li><li>Business number: <b>${esc(p.shortcode)}</b></li>
         <li>Account number: <b translate="no">${esc(p.account)}</b></li><li>Amount: <b>${fmtKes(s.monthly)}</b> for a month, or <b>${fmtKes(s.annual)}</b> for a year</li></ol>`
      : `<ol><li>M-Pesa → Lipa na M-Pesa → <b>Buy Goods and Services</b></li><li>Till number: <b>${esc(p.shortcode)}</b></li>
         <li>Amount: <b>${fmtKes(s.monthly)}</b> for a month, or <b>${fmtKes(s.annual)}</b> for a year</li><li>Pay from the phone number on your account, so the payment is matched to you</li></ol>`;
  $('subBody').innerHTML = `
    <dl class="sub-grid">
      <dt>Status</dt><dd>${esc(state)}</dd>
      ${s.status === 'trial' ? `<dt>Trial ends</dt><dd>${fmtDay(s.trial_ends)}</dd>` : ''}
      ${s.paid_until ? `<dt>Paid until</dt><dd>${fmtDay(s.paid_until)}</dd>` : ''}
      <dt>Branches</dt><dd>${s.branches} × ${fmtKes(s.price_per_branch)}</dd>
      <dt>Monthly</dt><dd><b>${fmtKes(s.monthly)}</b></dd>
      <dt>A year</dt><dd>${fmtKes(s.annual)} <small>(12 months for the price of ${s.annual_months})</small></dd>
    </dl>
    <div class="sub-pay">💚 How to pay${steps}</div>
    <div class="m-sub" style="margin:0">Payments add time from the end of what's already paid (or the trial), so paying early
      loses nothing. The amount goes up with each branch you add.</div>
    <div id="subPays">${subPaymentsHtml(s.payments || [])}</div>`;
}
function subPaymentsHtml(pays) {
  if (!pays.length) return '';
  const how = { mpesa: 'M-Pesa', cash: 'Cash', bank: 'Bank', other: 'Other' };
  return `<div class="acct-sub-h">Payments</div>` + pays.map(p => `
    <div class="sub-payrow">
      <div><b>${fmtKes(p.amount)}</b> <small>${how[p.method] || esc(p.method)}${p.trans_id ? ' · ' + esc(p.trans_id) : ''}</small>
        <div class="m-sub" style="margin:2px 0 0">${fmtDay(String(p.paid_at || '').slice(0, 10))} · +${dayCount(p.days_added || 0)} · paid until ${fmtDay(p.paid_until_after)}</div></div>
      <a class="btn btn-o btn-xs" href="/api/subscription/receipts/${p.id}.pdf" download>🧾 Receipt</a>
    </div>`).join('');
}

// ── The company's name at the top (set by the admin under Account → Company) ──
const BRAND_KEY = 'pk_brand_v1';
let COMPANY = '';

function applyBranding(name) {
  COMPANY = String(name || '').trim();
  [['brandName', 'brandSub'], ['loginBrandName', 'loginBrandSub']].forEach(([h, sub]) => {
    if (COMPANY) {
      $(h).textContent = COMPANY;
      $(sub).textContent = 'POWERED BY DASHAJ KENYA';
    } else {
      $(h).innerHTML = 'Dashaj <span>Kenya</span>';
      $(sub).textContent = 'STATION MANAGEMENT SYSTEM';
    }
    $(h).classList.toggle('company', !!COMPANY);
    $(sub).classList.toggle('powered', !!COMPANY);
  });
  document.title = COMPANY ? COMPANY + ' — Dashaj Kenya' : 'Dashaj Kenya — Station Dashboard';
  if (COMPANY && $('kBiz') && !$('kBiz').value) $('kBiz').placeholder = COMPANY;
}

async function loadBranding() {
  const cached = storeGet(BRAND_KEY);                 // show it at once, even offline
  if (cached && typeof cached.company_name === 'string') applyBranding(cached.company_name);
  try {
    const code = COMPANY_INFO && COMPANY_INFO.code;
    const res = await api('GET', '/branding' + (code ? '?company=' + encodeURIComponent(code) : ''));
    if (res.found === false) return;
    storeSet(BRAND_KEY, res);
    applyBranding(res.company_name);
  } catch (e) { /* offline: the cached name stays */ }
}

async function saveCompanyName() {
  if (!requireOnline('save the company name')) return;
  try {
    const { settings } = await api('PUT', '/settings', { company_name: sv('coName') });
    storeSet(BRAND_KEY, { company_name: settings.company_name });
    applyBranding(settings.company_name);
    $('coName').value = settings.company_name;
    $('coSum').textContent = settings.company_name || 'Not set — Dashaj Kenya shows at the top';
    $('companySec').open = false;
    toast(settings.company_name ? '✅ Company name saved — ' + settings.company_name : '✅ Company name cleared');
  } catch (e) { toast('⚠️ ' + e.message, true); }
}

async function init() {
  loadBranding();
  // Auto-set today's date (local time, Kenya-correct)
  applyTodayDate();
  $('hStation').textContent = sv('fStation') || 'Dashaj Kenya';
  registerServiceWorker();
  renderInvoices();
  renderMiscItems();
  renderGasItems();
  renderDeliveries();
  renderAttendants();
  renderReceipts();
  calc();

  // Who is signed in? Offline, fall back to the last signed-in user (read-only)
  try {
    const me = await api('GET', '/me');
    USER = me.user;
    storeSet('pk_user', USER);
    rememberCompany(me.company);
  } catch (e) {
    if (ONLINE) return;            // 401 → api() already opened the sign-in screen
    USER = storeGet('pk_user');
    if (!USER) { showLogin('You are offline. Connect to the internet to sign in.'); return; }
  }
  await startSession();
}

// Keep the date correct automatically if the app is left open overnight
startMidnightWatcher();
route();

// Re-sync date and records when the app comes back to the foreground (phone unlock, tab switch)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !USER) return;
  const nowDate = todayLocal();
  if ($('fDate') && $('fDate').value !== nowDate && !$('fDate').dataset.userEdited) {
    applyTodayDate();
    loadRecordForDateAndStation();
  }
  refreshRecs();
  loadSubscription();
});
window.addEventListener('online', async () => {
  if (!USER) return;
  try { await api('GET', '/me'); } catch (e) { return; }
  await flushOutbox();
  refreshRecs();
});
window.addEventListener('offline', () => setOnline(false));

init();
