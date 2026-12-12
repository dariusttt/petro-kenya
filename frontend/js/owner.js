/* Dashaj Kenya owner dashboard: every customer company, their subscriptions and payments,
   and the price and billing settings. Only the home company's admins can open it. */
const $ = id => document.getElementById(id);
const esc = v => String(v ?? '').replace(/[&<>"']/g, ch =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const kes = n => 'KES ' + Number(n || 0).toLocaleString('en-KE', { maximumFractionDigits: 0 });
const day = d => d ? new Date(String(d).slice(0, 10) + 'T00:00:00').toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
const days = n => `${n} day${Math.abs(n) === 1 ? '' : 's'}`;

let DATA = null, FILTER = 'all', OPEN_ID = null, adCodeTyped = false;

async function api(method, path, body) {
  const res = await fetch('/api' + path, {
    method, credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || 'HTTP ' + res.status); e.status = res.status; throw e; }
  return data;
}

function toast(msg, bad) {
  const t = $('ownToast');
  t.textContent = msg;
  t.className = 'own-toast' + (bad ? ' bad' : '');
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 3500);
}

function gate(html) {
  $('ownGate').innerHTML = html;
  $('ownGate').hidden = false;
  $('ownApp').hidden = true;
}

async function load() {
  try {
    const me = await api('GET', '/me');
    if (!me.user.owner) return gate('🔒 Only the Dashaj Kenya owner can open this page. <a href="/">Back to the app</a>');
  } catch (e) {
    return gate(e.status === 401 ? '🔑 Sign in to Dashaj Kenya first (your own company, as an admin), then come back here. <a href="/">Sign in</a>'
      : '📴 ' + esc(e.message));
  }
  try {
    DATA = await api('GET', '/owner/overview');
  } catch (e) { return gate('⚠️ ' + esc(e.message)); }
  $('ownGate').hidden = true;
  $('ownApp').hidden = false;
  render();
}

// ── Status labels ──
const STATUS = {
  free: ['Free', 'st-free'], trial: ['Trial', 'st-trial'], active: ['Paying', 'st-active'],
  overdue: ['Overdue', 'st-overdue'], locked: ['Read-only', 'st-locked'], suspended: ['Paused', 'st-locked']
};
function badge(status) {
  const [label, cls] = STATUS[status] || [status, 'st-free'];
  return `<span class="st ${cls}">${esc(label)}</span>`;
}
function standing(c) {
  const s = c.subscription;
  if (c.home) return 'Your own company — free';
  switch (s.status) {
    case 'free': return 'Free — never pays';
    case 'trial': return `Trial ends ${day(s.ends)} · ${days(s.days_left)} left`;
    case 'active': return `Paid until ${day(s.ends)} · ${days(s.days_left)} left`;
    case 'overdue': return `Ended ${day(s.ends)} · read-only from ${day(s.grace_until)}`;
    case 'locked': return `Read-only since ${day(s.grace_until)} (ended ${day(s.ends)})`;
    case 'suspended': return 'Paused' + (c.suspended_reason ? ': ' + c.suspended_reason : '');
  }
  return s.status;
}
function ago(iso) {
  if (!iso) return 'never';
  const d = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
  return d <= 0 ? 'today' : d === 1 ? 'yesterday' : d + ' days ago';
}

function render() {
  const t = DATA.totals;
  $('ownTiles').innerHTML = [
    ['Customers', t.customers, `${t.branches} branch${t.branches === 1 ? '' : 'es'}`],
    ['Monthly income', kes(t.monthly_income), `${t.active} paying`],
    ['On trial', t.trial, t.trial_monthly ? kes(t.trial_monthly) + '/month if they pay' : ''],
    ['Need attention', t.overdue + t.locked + t.suspended, `${t.overdue} overdue · ${t.locked} read-only · ${t.suspended} paused`],
    ['Received this month', kes(t.received_this_month), 'all time ' + kes(t.received_total)],
  ].map(([label, val, sub]) => `<div class="tile"><small>${label}</small><b>${esc(val)}</b><span>${esc(sub)}</span></div>`).join('');

  // Payments to match
  $('ownUnmatchedSec').hidden = !DATA.unmatched.length;
  const options = DATA.companies.filter(c => !c.home)
    .map(c => `<option value="${c.id}">${esc(c.display_name)} (${esc(c.code)})</option>`).join('');
  $('ownUnmatched').innerHTML = DATA.unmatched.map(p => `
    <div class="own-row">
      <div class="grow"><b>${kes(p.amount)}</b> · ${esc(p.trans_id || '')}
        <div class="m-sub" style="margin:2px 0 0">${day(p.paid_at)} · ${esc(p.payer_name || '')} ${esc(p.phone || '')} · account typed: <b>${esc(p.bill_ref || '(none)')}</b></div></div>
      <select id="as-${p.id}" aria-label="Company"><option value="">Choose company…</option>${options}</select>
      <button class="btn btn-g btn-sm" onclick="assign(${p.id})">Give</button>
    </div>`).join('');

  // Filter chips
  const counts = { all: DATA.companies.length };
  DATA.companies.forEach(c => { counts[c.subscription.status] = (counts[c.subscription.status] || 0) + 1; });
  $('ownChips').innerHTML = [['all', 'All'], ['trial', 'Trial'], ['active', 'Paying'], ['overdue', 'Overdue'],
    ['locked', 'Read-only'], ['suspended', 'Paused'], ['free', 'Free']]
    .filter(([k]) => k === 'all' || counts[k])
    .map(([k, label]) => `<button class="chip${FILTER === k ? ' on' : ''}" onclick="FILTER='${k}';render()">${label} <small>${counts[k] || 0}</small></button>`).join('');
  renderList();

  // Payments
  const method = { mpesa: 'M-Pesa', cash: 'Cash', bank: 'Bank', other: 'Other' };
  $('ownPays').innerHTML = DATA.payments.length ? DATA.payments.map(p => `
    <div class="own-row">
      <div class="grow"><b>${kes(p.amount)}</b> · ${esc(p.company_name)}
        <div class="m-sub" style="margin:2px 0 0">${day(p.paid_at)} · ${method[p.method] || esc(p.method)}${p.trans_id ? ' ' + esc(p.trans_id) : ''}${p.reference && !p.trans_id ? ' · ' + esc(p.reference) : ''} · +${days(p.days_added || 0)}</div></div>
      <a class="btn btn-o btn-xs" href="/api/owner/payments/${p.id}/receipt.pdf" download>🧾</a>
    </div>`).join('') : '<div class="m-sub">No payments yet.</div>';

  // The plan
  const pl = DATA.plan;
  $('plPrice').value = pl.price_per_branch; $('plTrial').value = pl.trial_days; $('plGrace').value = pl.grace_days;
  $('plAnnual').value = pl.annual_months; $('plCode').value = pl.billing_shortcode; $('plType').value = pl.billing_type;
  $('plEmails').value = pl.owner_emails; $('plPhone').value = pl.sales_phone; $('plOpen').checked = !!pl.signups_open;
  const b = DATA.billing, reg = b.registered;
  $('billState').innerHTML = !pl.billing_shortcode ? 'Set your paybill number above, then connect it so payments are recorded by themselves.'
    : !b.mpesa_configured ? 'M-Pesa keys aren\'t set on the server (PK_MPESA_CONSUMER_KEY and PK_MPESA_CONSUMER_SECRET), so payments must be recorded by hand.'
    : reg && reg.shortcode === pl.billing_shortcode ? `✅ ${esc(pl.billing_shortcode)} is connected (${esc(b.mpesa_env)}) since ${day(reg.at)} — payments are recorded by themselves.`
    : `${esc(pl.billing_shortcode)} isn't connected yet (${esc(b.mpesa_env)}). Connect it so Safaricom reports each payment here.`;
}

function renderList() {
  const q = $('ownSearch').value.trim().toLowerCase();
  const rows = DATA.companies.filter(c => (FILTER === 'all' || c.subscription.status === FILTER) &&
    (!q || [c.display_name, c.code, c.phone, c.email, c.contact_name].some(v => String(v || '').toLowerCase().includes(q))));
  $('ownList').innerHTML = rows.length ? rows.map(c => `
    <div class="own-card">
      <div class="own-card-top">
        <div class="grow"><b>${esc(c.display_name)}</b> <small translate="no">${esc(c.code)}</small></div>
        ${c.home ? '<span class="st st-free">Home</span>' : badge(c.subscription.status)}
      </div>
      <div class="own-line">${esc(standing(c))}</div>
      <div class="own-line mut">${c.branches.length} branch${c.branches.length === 1 ? '' : 'es'} · ${c.users} user${c.users === 1 ? '' : 's'}
        ${c.home ? '' : ' · ' + kes(c.subscription.monthly) + '/month · paid so far ' + kes(c.total_paid)}</div>
      <div class="own-line mut">Last used ${ago(c.last_active_at)} · last day saved ${day(c.last_day_saved)}</div>
      ${c.home ? '' : `<div class="own-line">${c.contact_name ? esc(c.contact_name) + ' · ' : ''}${c.phone ? `<a href="tel:${esc(c.phone)}">${esc(c.phone)}</a>` : ''}${c.email ? ` · <a href="mailto:${esc(c.email)}">${esc(c.email)}</a>` : ''}</div>
      <button class="btn btn-b btn-sm" onclick="openCo(${c.id})">Manage</button>`}
    </div>`).join('') : '<div class="m-sub">No companies match.</div>';
}

// ── One company ──
async function openCo(id) {
  OPEN_ID = id;
  let d;
  try { d = await api('GET', '/owner/companies/' + id); } catch (e) { return toast('⚠️ ' + e.message, true); }
  const c = d.company, s = c.subscription;
  $('coHead').innerHTML = `<div class="m-title">${esc(c.display_name)} ${badge(s.status)}</div>
    <div class="m-sub">Code <b translate="no">${esc(c.code)}</b> · ${esc(standing(c))}</div>`;
  const method = { mpesa: 'M-Pesa', cash: 'Cash', bank: 'Bank', other: 'Other' };
  $('coBody').innerHTML = `
    <dl class="sub-grid">
      <dt>Branches</dt><dd>${c.branches.map(esc).join(', ')}</dd>
      <dt>Monthly</dt><dd>${c.branches.length || 1} × ${kes(s.price_per_branch)} = <b>${kes(s.monthly)}</b>${c.price_per_branch != null ? ' (own price)' : ''}</dd>
      <dt>Trial ends</dt><dd>${day(c.trial_ends)}</dd>
      <dt>Paid until</dt><dd>${day(c.paid_until)}</dd>
      <dt>Signed up</dt><dd>${day(c.created_at)}</dd>
      <dt>Admins</dt><dd>${d.admins.map(a => `${esc(a.display_name)} (${esc(a.username)})${a.phone ? ' · ' + esc(a.phone) : ''}`).join('<br>') || '—'}</dd>
    </dl>

    <div class="own-box"><b>💵 Record a payment</b> <small>cash, bank, or M-Pesa that didn't come in by itself</small>
      <div class="own-inline">
        <input id="pyAmt" type="number" min="1" placeholder="Amount (KES)" aria-label="Amount">
        <select id="pyMethod" aria-label="Paid by"><option value="mpesa">M-Pesa</option><option value="cash">Cash</option><option value="bank">Bank</option><option value="other">Other</option></select>
        <input id="pyRef" placeholder="M-Pesa code or note" aria-label="Reference">
        <button class="btn btn-g btn-sm" onclick="recordPay()">Save</button>
      </div></div>

    <div class="own-box"><b>🎁 Trial and paid time</b>
      <div class="own-inline">
        <button class="btn btn-o btn-sm" onclick="coUpdate({extend_trial_days:7})">Trial +7 days</button>
        <button class="btn btn-o btn-sm" onclick="coUpdate({extend_trial_days:14})">+14</button>
        <button class="btn btn-o btn-sm" onclick="coUpdate({extend_trial_days:30})">+30</button>
      </div>
      <div class="own-inline"><label class="mut" for="coPaid">Paid until</label>
        <input id="coPaid" type="date" value="${esc(c.paid_until || '')}">
        <button class="btn btn-o btn-sm" onclick="coUpdate({paid_until: $('coPaid').value})">Set</button></div></div>

    <div class="own-box"><b>🏷️ Price for this company</b> <small>blank = the standard ${kes(DATA.plan.price_per_branch)}</small>
      <div class="own-inline"><input id="coPrice" type="number" min="0" step="50" value="${c.price_per_branch ?? ''}" placeholder="Per branch / month" aria-label="Own price">
        <button class="btn btn-o btn-sm" onclick="coUpdate({price_per_branch: $('coPrice').value})">Save</button></div>
      <label class="agree"><input type="checkbox" ${c.free ? 'checked' : ''} onchange="coUpdate({free: this.checked})"> Free — never pays</label></div>

    <div class="own-box"><b>${c.suspended_at ? '▶️ Paused' : '⏸️ Pause'}</b> <small>${c.suspended_at ? 'read-only since ' + day(c.suspended_at) : 'makes it read-only, e.g. if they asked to stop'}</small>
      ${c.suspended_at ? '<button class="btn btn-g btn-sm" onclick="coUpdate({suspended:false})">▶️ Resume</button>'
        : `<div class="own-inline"><input id="coWhy" placeholder="Reason (they see it)" aria-label="Reason"><button class="btn btn-r btn-sm" onclick="coUpdate({suspended:true, suspended_reason: $('coWhy').value})">Pause</button></div>`}</div>

    <div class="own-box"><b>📝 Notes</b> <small>only you see these</small>
      <textarea id="coNotes" rows="3" maxlength="1000">${esc(c.notes || '')}</textarea>
      <button class="btn btn-o btn-sm" onclick="coUpdate({notes: $('coNotes').value})">Save notes</button></div>

    <div class="acct-sub-h">Payments</div>
    ${d.payments.length ? d.payments.map(p => `<div class="own-row"><div class="grow"><b>${kes(p.amount)}</b> · ${method[p.method] || esc(p.method)} ${esc(p.trans_id || p.reference || '')}
      <div class="m-sub" style="margin:2px 0 0">${day(p.paid_at)} · +${days(p.days_added || 0)} · paid until ${day(p.paid_until_after)}</div></div>
      <a class="btn btn-o btn-xs" href="/api/owner/payments/${p.id}/receipt.pdf" download>🧾</a></div>`).join('') : '<div class="m-sub">None yet.</div>'}`;
  $('coOverlay').classList.add('open');
}
function closeCo() { $('coOverlay').classList.remove('open'); OPEN_ID = null; }

async function coUpdate(changes) {
  try {
    await api('PUT', '/owner/companies/' + OPEN_ID, changes);
    toast('✅ Saved');
    await refresh();
    openCo(OPEN_ID);
  } catch (e) { toast('⚠️ ' + e.message, true); }
}
async function recordPay() {
  try {
    const { payment } = await api('POST', `/owner/companies/${OPEN_ID}/payments`,
      { amount: $('pyAmt').value, method: $('pyMethod').value, reference: $('pyRef').value });
    toast(`✅ ${kes(payment.amount)} recorded — paid until ${day(payment.paid_until_after)}`);
    await refresh();
    openCo(OPEN_ID);
  } catch (e) { toast('⚠️ ' + e.message, true); }
}
async function assign(pid) {
  const cid = $('as-' + pid).value;
  if (!cid) return toast('Choose the company that paid', true);
  try {
    const { payment } = await api('POST', `/owner/payments/${pid}/assign`, { company_id: Number(cid) });
    toast(`✅ Given — paid until ${day(payment.paid_until_after)}`);
    refresh();
  } catch (e) { toast('⚠️ ' + e.message, true); }
}
async function refresh() {
  try { DATA = await api('GET', '/owner/overview'); render(); } catch (e) { toast('⚠️ ' + e.message, true); }
}

// ── The plan and the paybill ──
async function savePlan(evt) {
  evt.preventDefault();
  try {
    await api('PUT', '/owner/plan', {
      price_per_branch: $('plPrice').value, trial_days: $('plTrial').value, grace_days: $('plGrace').value,
      annual_months: $('plAnnual').value, billing_shortcode: $('plCode').value, billing_type: $('plType').value,
      owner_emails: $('plEmails').value, sales_phone: $('plPhone').value, signups_open: $('plOpen').checked });
    toast('✅ Price and billing saved');
    refresh();
  } catch (e) { toast('⚠️ ' + e.message, true); }
}
async function registerBilling() {
  const btn = $('billBtn');
  btn.disabled = true;
  try {
    await api('POST', '/owner/billing/register');
    toast('✅ Connected — Safaricom now reports each payment here');
    refresh();
  } catch (e) { toast('⚠️ ' + e.message, true); }
  finally { btn.disabled = false; }
}

// ── Add a company ──
function makeCode(name) {
  let words = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  const kept = words.filter(w => !['ltd', 'limited', 'co', 'company', 'the', 'and', 'enterprises'].includes(w));
  if (kept.length) words = kept;
  let code = '';
  for (const w of words) { const next = code ? code + '-' + w : w; if (next.length > 20) break; code = next; }
  return (code || words.join('')).slice(0, 20).replace(/^-+|-+$/g, '');
}
function adSuggest() { if (!adCodeTyped) $('adCode').value = makeCode($('adName').value); }
function openAdd() {
  adCodeTyped = false;
  $('adError').textContent = '';
  $('adTrial').value = DATA.plan.trial_days;
  $('addOverlay').classList.add('open');
  setTimeout(() => $('adName').focus(), 50);
}
function closeAdd() { $('addOverlay').classList.remove('open'); }
async function addCompany(evt) {
  evt.preventDefault();
  $('adError').textContent = '';
  try {
    const { company } = await api('POST', '/owner/companies', {
      company_name: $('adName').value, code: $('adCode').value, branch: $('adBranch').value, full_name: $('adPerson').value,
      phone: $('adPhone').value, email: $('adEmail').value, username: $('adUser').value, password: $('adPass').value,
      trial_days: $('adTrial').value, free: $('adFree').checked });
    closeAdd();
    evt.target.reset();
    toast(`✅ ${company.display_name} added — company code ${company.code}`);
    refresh();
  } catch (e) { $('adError').textContent = e.message; }
}
document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeCo(); closeAdd(); } });

load();
