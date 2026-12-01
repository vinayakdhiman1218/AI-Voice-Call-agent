'use strict';

// ── tiny DOM helper (never uses innerHTML, so caller text cannot inject markup) ──
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const $app = document.getElementById('app');
const $toast = document.getElementById('toast');
let toastTimer;
function toast(msg, isError = false) {
  $toast.textContent = msg;
  $toast.className = `toast show${isError ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $toast.className = 'toast'; }, 3200);
}

// ── API ──
const state = { token: localStorage.getItem('vd_token') || '', me: null, page: 'overview' };

async function api(path, { method = 'GET', body, form } = {}) {
  const headers = {};
  if (state.token) headers.authorization = `Bearer ${state.token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, {
    method,
    headers,
    body: form || (body !== undefined ? JSON.stringify(body) : undefined),
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (res.status === 401 && state.token) {
    signOut();
    throw new Error('Your session expired. Please sign in again.');
  }
  if (!res.ok) throw new Error(data?.error?.message || `Request failed (${res.status})`);
  return data;
}

function signOut() {
  state.token = '';
  state.me = null;
  localStorage.removeItem('vd_token');
  renderAuth('login');
}

// ── formatting ──
const LANG = { hi: 'Hindi', en: 'English', pa: 'Punjabi', hinglish: 'Hinglish' };
const fmtDate = (s) => {
  if (!s) return '—';
  const d = new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
  return d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
};
const fmtDur = (sec) => {
  const s = Math.max(0, Math.round(sec || 0));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};
const statusBadge = (s) => {
  const cls = { completed: 'ok', live: 'live', transferred: 'lilac', failed: 'err', interrupted: 'warn' }[s] || '';
  return h('span', { class: `badge ${cls}`, text: s });
};

async function withBusy(button, fn) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Please wait…';
  try { return await fn(); } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

function field(label, input, help) {
  return h('div', { class: 'field' }, h('label', { text: label }), input, help && h('div', { class: 'help', text: help }));
}

function copyBox(value) {
  const btn = h('button', { class: 'btn ghost small', type: 'button', text: 'Copy' });
  btn.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(value); toast('Copied'); } catch { toast('Copy failed', true); }
  });
  return h('div', { class: 'copy' }, h('code', { text: value }), btn);
}

function modal(title, body) {
  const close = () => bg.remove();
  const bg = h('div', { class: 'modal-bg', onclick: (e) => { if (e.target === bg) close(); } },
    h('div', { class: 'modal', role: 'dialog', 'aria-label': title },
      h('div', { class: 'modal-head' }, h('h3', { text: title }), h('button', { class: 'btn ghost small', text: 'Close', onclick: close })),
      body));
  document.addEventListener('keydown', function onKey(e) {
    if (e.key === 'Escape') { close(); document.removeEventListener('keydown', onKey); }
  });
  document.body.append(bg);
}

// ── auth screens ──
function renderAuth(mode) {
  const err = h('div', { class: 'error-text' });
  const email = h('input', { type: 'email', autocomplete: 'email', required: true });
  const password = h('input', { type: 'password', autocomplete: mode === 'login' ? 'current-password' : 'new-password', required: true });
  const company = h('input', { type: 'text', autocomplete: 'organization' });
  const name = h('input', { type: 'text', autocomplete: 'name' });
  const invite = h('input', { type: 'text' });
  const submit = h('button', { class: 'btn lime block', type: 'submit', text: mode === 'login' ? 'Sign in' : 'Create workspace' });

  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      await withBusy(submit, async () => {
        try {
          const data = mode === 'login'
            ? await api('/api/auth/login', { method: 'POST', body: { email: email.value, password: password.value } })
            : await api('/api/auth/signup', {
              method: 'POST',
              body: { companyName: company.value, name: name.value, email: email.value, password: password.value, inviteCode: invite.value },
            });
          state.token = data.token;
          localStorage.setItem('vd_token', data.token);
          await boot();
        } catch (ex) { err.textContent = ex.message; }
      });
    },
  },
  mode === 'signup' && field('Company name', company),
  mode === 'signup' && field('Your name', name),
  field('Email', email),
  field('Password', password, mode === 'signup' ? 'At least 8 characters' : null),
  mode === 'signup' && field('Invite code (if you were given one)', invite),
  submit, err);

  const demo = mode === 'login' && h('div', { class: 'demo-box' },
    'Demo login — ', h('b', { text: 'demo@swantravels.in' }), ' / ', h('b', { text: 'demo1234' }),
    ' ', h('button', {
      class: 'btn ghost small', type: 'button', text: 'Fill',
      onclick: () => { email.value = 'demo@swantravels.in'; password.value = 'demo1234'; },
    }));

  $app.className = '';
  $app.replaceChildren(h('div', { class: 'auth' },
    h('div', { class: 'auth-art' },
      h('div', { class: 'brand' }, 'voice', h('span', { text: 'desk' })),
      h('div', {},
        h('h2', { text: 'Your phone line, answered in Hindi, English, Punjabi and Hinglish.' }),
        h('p', { text: 'Connect your number, upload your price list, and let your AI receptionist handle every call — day or night.' })),
      h('small', { class: 'muted', text: '© VoiceDesk' })),
    h('div', { class: 'auth-form' },
      h('div', { class: 'auth-card' },
        h('h1', { text: mode === 'login' ? 'Welcome back' : 'Create your workspace' }),
        h('p', { class: 'sub', text: mode === 'login' ? 'Sign in to manage your voice agent.' : 'Set up your AI receptionist in minutes.' }),
        demo, form,
        h('div', { class: 'switch' },
          mode === 'login' ? 'New here? ' : 'Already have an account? ',
          h('button', { type: 'button', text: mode === 'login' ? 'Create a workspace' : 'Sign in', onclick: () => renderAuth(mode === 'login' ? 'signup' : 'login') }))))));
  (mode === 'login' ? email : company).focus();
}

// ── shell ──
const PAGES = [
  ['overview', 'Overview'],
  ['agent', 'Agent & voice'],
  ['knowledge', 'Knowledge & data'],
  ['phone', 'Phone number'],
  ['calls', 'Call logs'],
  ['leads', 'Leads'],
  ['account', 'Account'],
];

function renderShell() {
  const nav = PAGES.map(([key, label]) => h('button', {
    class: `nav-btn${state.page === key ? ' active' : ''}`,
    onclick: () => go(key),
  }, h('span', { class: 'dot' }), label));

  const main = h('main', { class: 'main', id: 'main' });
  $app.className = '';
  $app.replaceChildren(h('div', { class: 'shell' },
    h('aside', { class: 'side' },
      h('div', { class: 'brand' }, 'voice', h('span', { text: 'desk' })),
      h('div', { class: 'workspace' }, h('small', { text: 'Workspace' }), state.me.tenant.name),
      nav,
      h('div', { class: 'spacer' }),
      h('button', { class: 'nav-btn', onclick: signOut }, h('span', { class: 'dot' }), 'Sign out')),
    main));
  return main;
}

function pageHead(title, sub, actions) {
  return h('div', { class: 'page-head' },
    h('div', {}, h('h1', { text: title }), sub && h('p', { text: sub })),
    actions && h('div', { class: 'row' }, actions));
}

async function go(page) {
  state.page = PAGES.some(([k]) => k === page) ? page : 'overview';
  history.replaceState(null, '', `#${state.page}`);
  const main = renderShell();
  main.append(h('div', { class: 'muted', text: 'Loading…' }));
  try {
    const view = await VIEWS[state.page]();
    main.replaceChildren(...[].concat(view));
  } catch (ex) {
    main.replaceChildren(h('div', { class: 'card' }, h('h2', { text: 'Could not load this page' }), h('p', { class: 'muted', text: ex.message })));
  }
}

// ── views ──
const VIEWS = {
  async overview() {
    const data = await api('/api/overview');
    const s = data.stats;
    const setup = [];
    if (!data.numbers) setup.push(['Connect your phone number', 'phone']);
    if (!data.sources) setup.push(['Upload your packages / price list', 'knowledge']);

    const stat = (label, value) => h('div', { class: 'card stat' }, h('div', { class: 'label', text: label }), h('div', { class: 'value', text: value }));

    return [
      pageHead('Overview', `How ${state.me.tenant.name}'s phone line is doing.`),
      setup.length && h('div', { class: 'callout info' },
        h('b', { text: 'Finish setup: ' }),
        setup.map(([t, p], i) => [i ? ' · ' : '', h('a', { href: `#${p}`, onclick: (e) => { e.preventDefault(); go(p); }, text: t })])),
      h('div', { class: 'grid four' },
        stat('Calls today', s.today),
        stat('Total calls', s.total),
        stat('Minutes handled', s.minutes),
        stat('Leads captured', s.leads)),
      h('div', { class: 'card' },
        h('h2', { text: 'Recent calls' }),
        callsTable(data.recentCalls)),
    ];
  },

  async agent() {
    const { agent, voiceOptions } = await api('/api/agent');
    const inp = {
      name: h('input', { type: 'text', value: agent.name, maxlength: 60 }),
      companyName: h('input', { type: 'text', value: agent.companyName, maxlength: 120 }),
      greeting: h('textarea', { maxlength: 600 }, agent.greeting),
      languageMode: h('select', {},
        [['auto', 'Automatic — match the caller'], ['hinglish', 'Start in Hinglish'], ['hi', 'Start in Hindi'], ['en', 'Start in English'], ['pa', 'Start in Punjabi']]
          .map(([v, t]) => h('option', { value: v, selected: agent.languageMode === v, text: t }))),
      pace: h('input', { type: 'number', min: 0.5, max: 2, step: 0.05, value: agent.pace }),
      escalationNumber: h('input', { type: 'tel', value: agent.escalationNumber, placeholder: '+91 98765 43210' }),
      businessHours: h('input', { type: 'text', value: agent.businessHours, maxlength: 200, placeholder: 'Mon–Sat 10am–7pm' }),
      silencePromptSec: h('input', { type: 'number', min: 3, max: 30, value: agent.silencePromptSec }),
      maxTurns: h('input', { type: 'number', min: 4, max: 100, value: agent.maxTurns }),
      instructions: h('textarea', { class: 'tall', maxlength: 4000 }, agent.instructions),
      isActive: h('input', { type: 'checkbox', checked: agent.isActive }),
    };
    const voiceSel = (lang) => h('select', {},
      [...new Set([agent.voices[lang], ...voiceOptions[lang]])].map((v) => h('option', { value: v, selected: v === agent.voices[lang], text: v })));
    const voices = { hi: voiceSel('hi'), en: voiceSel('en'), pa: voiceSel('pa'), hinglish: voiceSel('hinglish') };

    const save = h('button', { class: 'btn lime', text: 'Save changes' });
    save.addEventListener('click', () => withBusy(save, async () => {
      try {
        await api('/api/agent', {
          method: 'PUT',
          body: {
            name: inp.name.value,
            companyName: inp.companyName.value,
            greeting: inp.greeting.value,
            languageMode: inp.languageMode.value,
            pace: Number(inp.pace.value),
            escalationNumber: inp.escalationNumber.value,
            businessHours: inp.businessHours.value,
            silencePromptSec: Number(inp.silencePromptSec.value),
            maxTurns: Number(inp.maxTurns.value),
            instructions: inp.instructions.value,
            isActive: inp.isActive.checked,
            voices: { hi: voices.hi.value, en: voices.en.value, pa: voices.pa.value, hinglish: voices.hinglish.value },
          },
        });
        toast('Saved. New calls will use these settings.');
      } catch (ex) { toast(ex.message, true); }
    }));

    return [
      pageHead('Agent & voice', 'How your receptionist introduces itself and sounds on the phone.', save),
      h('div', { class: 'grid two' },
        h('div', { class: 'card' },
          h('h2', { text: 'Identity' }),
          h('p', { class: 'hint', text: 'Callers hear the greeting the moment the call connects. It plays once per call.' }),
          field('Company name', inp.companyName),
          field('Agent name', inp.name),
          field('Greeting', inp.greeting, 'Leave empty to use a standard Hinglish greeting with your company and agent name.'),
          h('div', { class: 'field' }, h('label', {}, inp.isActive, ' Answer calls (turn off to pause the agent)'))),
        h('div', { class: 'card' },
          h('h2', { text: 'Language & voice' }),
          h('p', { class: 'hint', text: 'The agent detects the caller’s language on every turn and replies in it. Pick a voice for each.' }),
          field('Greeting language', inp.languageMode),
          h('div', { class: 'grid two' },
            field('Hindi voice', voices.hi),
            field('English voice', voices.en),
            field('Punjabi voice', voices.pa),
            field('Hinglish voice', voices.hinglish)),
          field('Speaking speed', inp.pace, '1.0 is normal. 1.05–1.15 sounds brisk and professional.'))),
      h('div', { class: 'grid two' },
        h('div', { class: 'card' },
          h('h2', { text: 'Call handling' }),
          field('Transfer to a human at', inp.escalationNumber, 'When a caller asks for a person, the call is forwarded here. Leave empty to take a callback request instead.'),
          field('Business hours', inp.businessHours),
          h('div', { class: 'grid two' },
            field('Ask "are you there?" after (seconds)', inp.silencePromptSec),
            field('Max caller turns per call', inp.maxTurns))),
        h('div', { class: 'card' },
          h('h2', { text: 'Instructions' }),
          h('p', { class: 'hint', text: 'Rules the agent must follow. Keep them short and specific.' }),
          inp.instructions)),
    ];
  },

  async knowledge() {
    const [{ sources, serviceAccount }, { agent }] = await Promise.all([api('/api/sources'), api('/api/agent')]);

    const kb = h('textarea', { class: 'tall', maxlength: 8000 }, agent.knowledge);
    const saveKb = h('button', { class: 'btn', text: 'Save' });
    saveKb.addEventListener('click', () => withBusy(saveKb, async () => {
      try { await api('/api/agent', { method: 'PUT', body: { knowledge: kb.value } }); toast('Knowledge saved'); } catch (ex) { toast(ex.message, true); }
    }));

    const file = h('input', { type: 'file', accept: '.xlsx,.xls,.csv' });
    const uploadBtn = h('button', { class: 'btn', text: 'Upload' });
    uploadBtn.addEventListener('click', () => withBusy(uploadBtn, async () => {
      if (!file.files[0]) return toast('Choose a file first', true);
      const form = new FormData();
      form.append('file', file.files[0]);
      try {
        const res = await api('/api/sources/upload', { method: 'POST', form });
        toast(`Imported ${res.source.rowCount} rows`);
        go('knowledge');
      } catch (ex) { toast(ex.message, true); }
    }));

    const sheetUrl = h('input', { type: 'url', placeholder: 'https://docs.google.com/spreadsheets/d/…' });
    const sheetTab = h('input', { type: 'text', placeholder: 'Sheet1 (optional)' });
    const sheetBtn = h('button', { class: 'btn', text: 'Connect sheet' });
    sheetBtn.addEventListener('click', () => withBusy(sheetBtn, async () => {
      try {
        const res = await api('/api/sources/sheet', { method: 'POST', body: { url: sheetUrl.value, tab: sheetTab.value } });
        toast(`Connected ${res.source.rowCount} rows`);
        go('knowledge');
      } catch (ex) { toast(ex.message, true); }
    }));

    const rows = sources.map((s) => {
      const actions = [
        h('button', { class: 'btn ghost small', text: 'Preview', onclick: () => previewSource(s.id) }),
      ];
      if (s.kind === 'google_sheet') {
        const sync = h('button', { class: 'btn ghost small', text: 'Sync now' });
        sync.addEventListener('click', () => withBusy(sync, async () => {
          try { const r = await api(`/api/sources/${s.id}/sync`, { method: 'POST' }); toast(`Synced ${r.source.rowCount} rows`); go('knowledge'); } catch (ex) { toast(ex.message, true); }
        }));
        actions.push(sync);
      }
      actions.push(h('button', {
        class: 'btn danger small', text: 'Remove',
        onclick: async () => {
          if (!confirm(`Remove "${s.name}"? The agent will stop using this data.`)) return;
          try { await api(`/api/sources/${s.id}`, { method: 'DELETE' }); toast('Removed'); go('knowledge'); } catch (ex) { toast(ex.message, true); }
        },
      }));
      return h('tr', {},
        h('td', {}, h('div', { text: s.name }), s.syncError && h('div', { class: 'error-text', text: s.syncError })),
        h('td', {}, h('span', { class: 'badge', text: s.kind === 'google_sheet' ? 'Google Sheet' : 'File' })),
        h('td', { class: 'mono', text: s.rowCount }),
        h('td', { class: 'muted', text: fmtDate(s.lastSyncedAt) }),
        h('td', {}, h('div', { class: 'row end' }, actions)));
    });

    return [
      pageHead('Knowledge & data', 'Everything the agent is allowed to tell callers. It never invents prices.'),
      h('div', { class: 'card' },
        h('h2', { text: 'Connected data' }),
        h('p', { class: 'hint', text: 'Packages, prices, hotels, cabs — one row per item, column names in row 1.' }),
        sources.length
          ? h('div', { class: 'table-wrap' }, h('table', {},
            h('thead', {}, h('tr', {}, ['Name', 'Type', 'Rows', 'Updated', ''].map((t) => h('th', { text: t })))),
            h('tbody', {}, rows)))
          : h('div', { class: 'empty', text: 'No data yet. Upload a spreadsheet or connect a Google Sheet below.' })),
      h('div', { class: 'grid two' },
        h('div', { class: 'card' },
          h('h2', { text: 'Upload Excel or CSV' }),
          h('p', { class: 'hint', text: 'Up to 5,000 rows. Re-upload any time to replace prices.' }),
          field('File', file), uploadBtn),
        h('div', { class: 'card' },
          h('h2', { text: 'Connect Google Sheet' }),
          h('p', { class: 'hint', text: serviceAccount
            ? `Share the sheet with ${serviceAccount} as Viewer, then paste the link.`
            : 'In Google Sheets: Share → "Anyone with the link" → Viewer, then paste the link.' }),
          field('Sheet link', sheetUrl), field('Tab name', sheetTab), sheetBtn)),
      h('div', { class: 'card' },
        h('h2', { text: 'About the business' }),
        h('p', { class: 'hint', text: 'Office address, hours, payment terms, cancellation policy, visa rules — anything callers ask that is not in a spreadsheet.' }),
        kb, h('div', { class: 'row end', style: 'margin-top:12px' }, saveKb)),
    ];
  },

  async phone() {
    const { numbers, streamUrl, liveCalls } = await api('/api/numbers');
    const input = h('input', { type: 'tel', placeholder: 'ExoPhone, e.g. 0804 712 3456' });
    const label = h('input', { type: 'text', placeholder: 'Label (optional)' });
    const add = h('button', { class: 'btn', text: 'Add number' });
    add.addEventListener('click', () => withBusy(add, async () => {
      try { await api('/api/numbers', { method: 'POST', body: { e164: input.value, label: label.value } }); toast('Number connected'); go('phone'); } catch (ex) { toast(ex.message, true); }
    }));

    const passthru = `${location.origin}/telephony/exotel/after-stream`;

    return [
      pageHead('Phone number', 'Route calls from your number to the AI agent.', h('span', { class: `badge ${liveCalls ? 'live' : ''}`, text: `${liveCalls} live now` })),
      h('div', { class: 'card' },
        h('h2', { text: 'Your numbers' }),
        h('p', { class: 'hint', text: 'Add the Exotel number (ExoPhone) that calls arrive on. It shows "Verified" after the first real call.' }),
        numbers.length
          ? h('table', {},
            h('thead', {}, h('tr', {}, ['Number', 'Label', 'Status', ''].map((t) => h('th', { text: t })))),
            h('tbody', {}, numbers.map((n) => h('tr', {},
              h('td', { class: 'mono', text: n.pretty }),
              h('td', { text: n.label || '—' }),
              h('td', {}, n.verifiedAt ? h('span', { class: 'badge ok', text: 'Verified' }) : h('span', { class: 'badge warn', text: 'Waiting for first call' })),
              h('td', {}, h('div', { class: 'row end' }, h('button', {
                class: 'btn danger small', text: 'Remove',
                onclick: async () => {
                  if (!confirm('Remove this number? Calls to it will no longer reach the agent.')) return;
                  try { await api(`/api/numbers/${n.id}`, { method: 'DELETE' }); go('phone'); } catch (ex) { toast(ex.message, true); }
                },
              })))))))
          : h('div', { class: 'empty', text: 'No number connected yet.' }),
        h('div', { class: 'grid two', style: 'margin-top:14px' }, field('Number', input), field('Label', label)),
        add),
      h('div', { class: 'card' },
        h('h2', { text: 'Exotel setup' }),
        h('p', { class: 'hint', text: 'Do this once in your Exotel dashboard (App Bazaar → Create App).' }),
        h('ol', { class: 'steps' },
          h('li', {}, 'Add a ', h('b', { text: 'Voicebot' }), ' applet. Set its URL to:'),
          streamUrl ? copyBox(streamUrl) : h('div', { class: 'callout', text: 'Set PUBLIC_URL on the server to see your stream URL here.' }),
          h('li', {}, 'After it, add a ', h('b', { text: 'Passthru' }), ' applet (sync mode) with this URL:'),
          copyBox(passthru),
          h('li', {}, 'On the Passthru "200" branch add a ', h('b', { text: 'Connect' }), ' applet to your escalation number. On the default branch add ', h('b', { text: 'Hangup' }), '.'),
          h('li', {}, 'Assign the app to your ExoPhone, then add the ExoPhone above.'),
          h('li', {}, 'Call the ExoPhone from another phone and check it appears in Call logs.'))),
      h('div', { class: 'card' },
        h('h2', { text: 'Keep your existing Jio number' }),
        h('div', { class: 'callout', text: 'Only turn on forwarding after a test call to the ExoPhone works end to end.' }),
        h('ol', { class: 'steps' },
          h('li', {}, 'Keep the Jio SIM active in a phone. Do not port it.'),
          h('li', {}, 'From that phone dial ', h('b', { class: 'mono', text: '*21*<ExoPhone>#' }), ' to forward all calls, or ', h('b', { class: 'mono', text: '*61*<ExoPhone>#' }), ' to forward only unanswered calls.'),
          h('li', {}, 'To turn forwarding off, dial ', h('b', { class: 'mono', text: '##21#' }), '.'),
          h('li', {}, 'Jio charges forwarded calls as outgoing calls from your plan. Check your plan covers it.'))),
    ];
  },

  async calls() {
    const { calls } = await api('/api/calls?limit=100');
    return [
      pageHead('Call logs', 'Every call the agent answered, with the full transcript.', h('button', { class: 'btn ghost small', text: 'Refresh', onclick: () => go('calls') })),
      h('div', { class: 'card' }, callsTable(calls)),
    ];
  },

  async leads() {
    const { leads } = await api('/api/leads');
    const exportCsv = () => {
      const cols = ['createdAt', 'name', 'phone', 'destination', 'travelDates', 'pax', 'budget', 'status', 'notes'];
      const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const csv = [cols.join(','), ...leads.map((l) => cols.map((c) => esc(l[c])).join(','))].join('\n');
      const a = h('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: 'leads.csv' });
      a.click();
      URL.revokeObjectURL(a.href);
    };
    const statusSel = (lead) => {
      const sel = h('select', {}, ['new', 'contacted', 'won', 'lost'].map((s) => h('option', { value: s, selected: lead.status === s, text: s })));
      sel.addEventListener('change', async () => {
        try { await api(`/api/leads/${lead.id}`, { method: 'PUT', body: { status: sel.value } }); toast('Updated'); } catch (ex) { toast(ex.message, true); }
      });
      return sel;
    };
    return [
      pageHead('Leads', 'Booking enquiries the agent picked up from calls.', leads.length && h('button', { class: 'btn ghost small', text: 'Export CSV', onclick: exportCsv })),
      h('div', { class: 'card' }, leads.length
        ? h('div', { class: 'table-wrap' }, h('table', {},
          h('thead', {}, h('tr', {}, ['When', 'Name', 'Phone', 'Destination', 'Dates', 'Travellers', 'Budget', 'Status'].map((t) => h('th', { text: t })))),
          h('tbody', {}, leads.map((l) => h('tr', {},
            h('td', { class: 'muted', text: fmtDate(l.createdAt) }),
            h('td', { text: l.name || '—' }),
            h('td', { class: 'mono', text: l.phonePretty || '—' }),
            h('td', { text: l.destination || '—' }),
            h('td', { text: l.travelDates || '—' }),
            h('td', { text: l.pax || '—' }),
            h('td', { text: l.budget || '—' }),
            h('td', {}, statusSel(l)))))))
        : h('div', { class: 'empty', text: 'No leads yet. They appear here automatically after calls.' })),
    ];
  },

  async account() {
    const me = await api('/api/auth/me');
    const current = h('input', { type: 'password', autocomplete: 'current-password' });
    const next = h('input', { type: 'password', autocomplete: 'new-password' });
    const btn = h('button', { class: 'btn', text: 'Change password' });
    btn.addEventListener('click', () => withBusy(btn, async () => {
      try {
        await api('/api/auth/password', { method: 'POST', body: { currentPassword: current.value, newPassword: next.value } });
        current.value = ''; next.value = '';
        toast('Password changed');
      } catch (ex) { toast(ex.message, true); }
    }));
    return [
      pageHead('Account', `${me.tenant.name} · ${me.user.email}`),
      h('div', { class: 'grid two' },
        h('div', { class: 'card' },
          h('h2', { text: 'Change password' }),
          field('Current password', current),
          field('New password', next, 'At least 8 characters'),
          btn),
        h('div', { class: 'card' },
          h('h2', { text: 'Team' }),
          h('table', {}, h('tbody', {}, me.team.map((u) => h('tr', {},
            h('td', { text: u.name || u.email }),
            h('td', { class: 'muted', text: u.email }),
            h('td', {}, h('span', { class: 'badge', text: u.role })))))))),
    ];
  },
};

function callsTable(calls) {
  if (!calls.length) return h('div', { class: 'empty', text: 'No calls yet. Once your number is connected, calls show up here.' });
  return h('div', { class: 'table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, ['When', 'Caller', 'Language', 'Duration', 'Status', 'Summary'].map((t) => h('th', { text: t })))),
    h('tbody', {}, calls.map((c) => h('tr', { class: 'clickable', onclick: () => showCall(c.id) },
      h('td', { class: 'muted', text: fmtDate(c.startedAt) }),
      h('td', { class: 'mono', text: c.fromPretty || 'Unknown' }),
      h('td', { text: LANG[c.language] || '—' }),
      h('td', { class: 'mono', text: fmtDur(c.durationSec) }),
      h('td', {}, statusBadge(c.status)),
      h('td', { class: 'muted', text: c.summary || '—' }))))));
}

async function showCall(id) {
  try {
    const { call } = await api(`/api/calls/${id}`);
    modal(`Call from ${call.fromPretty || 'unknown'}`, h('div', {},
      h('div', { class: 'row', style: 'margin-bottom:14px' },
        statusBadge(call.status),
        h('span', { class: 'badge', text: LANG[call.language] || '—' }),
        h('span', { class: 'badge', text: fmtDur(call.durationSec) }),
        h('span', { class: 'muted', text: fmtDate(call.startedAt) })),
      call.summary && h('p', { text: call.summary }),
      call.error && h('div', { class: 'callout', text: call.error }),
      h('div', { class: 'transcript' }, call.transcript.length
        ? call.transcript.map((t) => h('div', { class: `bubble ${t.role === 'user' ? 'user' : 'agent'}` },
          h('small', { text: t.role === 'user' ? 'Caller' : 'Agent' }), t.text))
        : h('div', { class: 'empty', text: 'No speech was captured on this call.' }))));
  } catch (ex) { toast(ex.message, true); }
}

async function previewSource(id) {
  try {
    const { source, preview } = await api(`/api/sources/${id}/preview`);
    const cols = [...new Set(preview.flatMap((r) => Object.keys(r)))];
    modal(source.name, preview.length
      ? h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, cols.map((c) => h('th', { text: c })))),
        h('tbody', {}, preview.map((r) => h('tr', {}, cols.map((c) => h('td', { text: r[c] ?? '' })))))))
      : h('div', { class: 'empty', text: 'No rows.' }));
  } catch (ex) { toast(ex.message, true); }
}

// ── boot ──
async function boot() {
  if (!state.token) return renderAuth('login');
  try {
    state.me = await api('/api/auth/me');
  } catch {
    return renderAuth('login');
  }
  go(location.hash.slice(1) || 'overview');
}

window.addEventListener('hashchange', () => {
  const page = location.hash.slice(1);
  if (state.me && page && page !== state.page) go(page);
});

boot();
