// NeoBinz Oberfläche – reines ES-Modul, keine Abhängigkeiten.
import { t, setLang, getLang, locale, applyStatic } from './i18n.js';
import { aggregate, chartMonths, groupByYear, inNavRange, inPeriod, monthKeyOf, navRange, periodOptions, selToValue, stepPeriod, valueToSel } from './stats-view.js';

const $ = (sel, root = document) => root.querySelector(sel);

/** Kleiner DOM-Helfer: h('div', {class:'x', onclick:fn}, child, 'text') */
function h(tag, attrs, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
    else if (k === 'value') e.value = v;
    else if (k === 'checked') e.checked = !!v;
    else if (k === 'disabled') e.disabled = !!v;
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    e.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return e;
}

// ---------------------------------------------------------------- Formatierung
const num = (n, d = 1) => new Intl.NumberFormat(locale(), { maximumFractionDigits: d, minimumFractionDigits: 0 }).format(n);
function fmtBytes(b) {
  b = Number(b);
  if (!Number.isFinite(b) || b < 0) return '–';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${num(b, i === 0 ? 0 : b < 10 ? 2 : 1)} ${u[i]}`;
}
function fmtSpeed(bps) {
  bps = Number(bps);
  if (!Number.isFinite(bps) || bps <= 0) return '0 MB/s';
  const mb = bps / 1048576;
  if (mb >= 0.1) return `${num(mb, mb < 10 ? 2 : 1)} MB/s`;
  return `${num(bps / 1024, 0)} KB/s`;
}
function fmtDur(sec) {
  sec = Number(sec);
  if (!Number.isFinite(sec) || sec < 0) return '–';
  sec = Math.round(sec);
  const d = Math.floor(sec / 86400), hh = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const p = [];
  if (d) p.push(`${d} ${t('u.d')}`);
  if (hh) p.push(`${hh} ${t('u.h')}`);
  if (m && !d) p.push(`${m} ${t('u.min')}`);
  if (s && !d && !hh) p.push(`${s} ${t('u.s')}`);
  return p.length ? p.join(' ') : `0 ${t('u.s')}`;
}
const fmtEta = (s) => (s === null || s === undefined || !Number.isFinite(s) ? '–' : fmtDur(s));
function fmtDate(ms) {
  if (!ms) return '–';
  return new Date(ms).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' });
}
function fmtTime(ms) {
  return new Date(ms).toLocaleTimeString(locale(), { hour12: false });
}
const pct = (p) => `${Math.floor(Math.max(0, Math.min(1, Number(p) || 0)) * 100)} %`;

// ---------------------------------------------------------------- API
const API_HEADER = { 'X-NeoBinz': '1' };
async function api(method, path, body, opts = {}) {
  const init = { method, headers: { ...API_HEADER } };
  if (body !== undefined) {
    if (opts.raw) { init.body = body; init.headers['Content-Type'] = opts.contentType || 'application/octet-stream'; }
    else { init.body = JSON.stringify(body); init.headers['Content-Type'] = 'application/json'; }
  }
  let res;
  try { res = await fetch(path, init); }
  catch { throw new Error(t('err.network')); }
  if (opts.blob) {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.blob();
  }
  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = null; } }
  if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data ?? {};
}

/** Ruft api() auf; bei Fehler Toast. Gibt undefined bei Fehler zurück. */
async function act(method, path, body, opts) {
  try { return await api(method, path, body, opts); }
  catch (e) { toast(e.message, 'error'); return undefined; }
}

// ---------------------------------------------------------------- Toasts / Dialoge
function toast(msg, kind = 'info', ms = 4500) {
  const el = h('div', { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, msg);
  $('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? Math.max(ms, 7000) : ms);
}

function dialog({ title, body, ok, cancel, danger }) {
  const dlg = $('#dlg');
  $('#dlgTitle').textContent = title;
  const bodyEl = $('#dlgBody');
  bodyEl.replaceChildren(...[].concat(body || []).filter((x) => x != null && x !== false));
  const okBtn = $('#dlgOk'), cancelBtn = $('#dlgCancel');
  okBtn.textContent = ok || t('dlg.ok');
  cancelBtn.textContent = cancel || t('dlg.cancel');
  okBtn.classList.toggle('btn-danger', !!danger);
  okBtn.classList.toggle('btn-primary', !danger);
  return new Promise((resolve) => {
    const done = (v) => {
      dlg.removeEventListener('close', onClose);
      cancelBtn.onclick = null;
      dlg.querySelector('form').onsubmit = null;
      resolve(v);
    };
    const onClose = () => done(false);
    dlg.addEventListener('close', onClose);
    cancelBtn.onclick = () => dlg.close();
    dlg.querySelector('form').onsubmit = (ev) => {
      ev.preventDefault();
      dlg.removeEventListener('close', onClose);
      dlg.close();
      done(true);
    };
    dlg.showModal();
    const first = bodyEl.querySelector('input:not([type=checkbox])');
    (first || okBtn).focus();
  });
}

// ---------------------------------------------------------------- Zustand
const S = {
  state: null,        // StateView
  config: null,       // Config (gespeicherte Fassung)
  draft: null,        // Config (Bearbeitungsfassung)
  dirty: false,
  links: [],          // Suchen zu NZB-Links
  logs: [],
  tab: 'downloads',
  expanded: new Set(),
  histOpen: new Set(),
  editing: new Set(),
  connected: false,
  testResults: new Map(),
  integrationMsg: {},
};

// ---------------------------------------------------------------- Tabs
function setTab(name) {
  S.tab = name;
  for (const b of document.querySelectorAll('.tab')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const p of document.querySelectorAll('.panel')) p.hidden = p.id !== `panel-${name}`;
  if (name === 'log') scrollLog(true);
  if (name === 'settings') renderSettings();
  if (name === 'search') openSearch();
  if (name === 'stats') loadStats();
}
for (const b of document.querySelectorAll('.tab')) b.addEventListener('click', () => setTab(b.dataset.tab));

// ---------------------------------------------------------------- Keyed lists
/** Synchronisiert Kinder von container mit items; entries: Map key -> {el, update}. */
function syncList(container, entries, items, keyFn, create) {
  const seen = new Set();
  let ref = container.firstElementChild;
  for (const item of items) {
    const key = keyFn(item);
    seen.add(key);
    let entry = entries.get(key);
    if (!entry) { entry = create(item, key); entries.set(key, entry); }
    entry.update(item);
    if (entry.el === ref) ref = ref.nextElementSibling;
    else container.insertBefore(entry.el, ref);
  }
  for (const [key, entry] of entries) {
    if (!seen.has(key)) { entry.el.remove(); entries.delete(key); }
  }
}
/** Setzt Text nur bei Änderung (schont Textauswahl). */
function setText(el, v) { if (el.textContent !== v) el.textContent = v; }

// ---------------------------------------------------------------- Top-Leiste
const LIMITS_MB = [0, 1, 5, 10, 25, 50, 100];
const MB = 1048576;
let limitBuilt = '';
function renderLimitSelect(curBps) {
  const sel = $('#limitSelect');
  const preset = LIMITS_MB.find((m) => m * MB === curBps);
  const sig = `${getLang()}|${preset === undefined ? curBps : 'p'}`;
  if (sig !== limitBuilt) {
    limitBuilt = sig;
    sel.replaceChildren(
      ...LIMITS_MB.map((m) => h('option', { value: String(m * MB) }, m === 0 ? t('limit.none') : `${m} MB/s`)),
      preset === undefined ? h('option', { value: String(curBps) }, fmtSpeed(curBps)) : null,
      h('option', { value: 'custom' }, t('limit.custom')),
    );
  }
  if (document.activeElement !== sel) sel.value = String(curBps);
}
$('#limitSelect').addEventListener('change', async (ev) => {
  const sel = ev.target;
  let bps;
  if (sel.value === 'custom') {
    const inp = h('input', { type: 'number', min: '0.1', step: '0.1', placeholder: 'MB/s' });
    const ok = await dialog({ title: t('limit.customTitle'), body: [h('p', { class: 'hint' }, t('limit.customHint')), inp], ok: t('dlg.ok') });
    const v = parseFloat(String(inp.value).replace(',', '.'));
    if (!ok || !(v > 0)) { sel.value = String(S.state?.speedLimitBps ?? 0); return; }
    bps = Math.round(v * MB);
  } else bps = Number(sel.value);
  const r = await act('POST', '/api/speedlimit', { bps });
  if (r) { if (S.state) S.state.speedLimitBps = bps; limitBuilt = ''; renderLimitSelect(bps); }
});

$('#pauseBtn').addEventListener('click', togglePause);
async function togglePause() {
  const paused = !!S.state?.paused;
  const r = await act('POST', paused ? '/api/resume' : '/api/pause');
  if (r && S.state) { S.state.paused = !paused; renderTopbar(); }
}

function renderTopbar() {
  const st = S.state;
  if (!st) return;
  setText($('#statSpeed'), fmtSpeed(st.speedBps));
  setText($('#statLeft'), fmtBytes(st.queueBytesLeft));
  setText($('#statEta'), fmtEta(st.etaSec));
  setText($('#statDisk'), st.diskFreeBytes == null ? '–' : fmtBytes(st.diskFreeBytes));
  setText($('#pauseBtn'), st.paused ? t('top.resume') : t('top.pause'));
  renderLimitSelect(st.speedLimitBps || 0);
  if (st.version) setText($('#appVersion'), 'v' + st.version);
  document.title = st.paused ? `⏸ NeoBinz` : st.speedBps > 0 ? `↓ ${fmtSpeed(st.speedBps)} – NeoBinz` : 'NeoBinz';
}

// ---------------------------------------------------------------- Queue
const jobEntries = new Map();
const fileSets = new Map(); // jobId -> Map
const STATUS_KEYS = ['queued', 'downloading', 'paused', 'verifying', 'repairing', 'extracting', 'postprocessing', 'done', 'failed'];
const statusText = (s) => (STATUS_KEYS.includes(s) ? t(`status.${s}`) : String(s ?? ''));

function iconBtn(label, glyph, onclick, cls = '') {
  return h('button', { class: `icon-btn ${cls}`, type: 'button', title: label, 'aria-label': label, onclick }, glyph);
}

function createJob(job) {
  const id = job.id;
  const chev = iconBtn(t('job.expand'), '▸', () => {
    if (S.expanded.has(id)) S.expanded.delete(id); else S.expanded.add(id);
    entry.update(lastJob(id));
  }, 'chev');
  const name = h('div', { class: 'job-name' });
  const badge = h('span', { class: 'badge' });
  const btnPause = iconBtn('', '', () => act('POST', `/api/jobs/${encodeURIComponent(id)}/${entry.paused ? 'resume' : 'pause'}`));
  const btnUp = iconBtn(t('job.up'), '↑', () => moveJob(id, -1));
  const btnDown = iconBtn(t('job.down'), '↓', () => moveJob(id, 1));
  const btnEdit = iconBtn(t('job.edit'), '✎', () => {
    if (S.editing.has(id)) S.editing.delete(id); else { S.editing.add(id); S.expanded.add(id); }
    entry.update(lastJob(id));
  });
  const btnExport = iconBtn(t('job.export'), '⇩', () => exportNzb(id, lastJob(id)?.name));
  const btnDel = iconBtn(t('job.delete'), '✕', () => deleteJob(lastJob(id)), 'danger');
  const bar = h('div', { class: 'bar' });
  const barFail = h('div', { class: 'bar bar-fail' });
  const progress = h('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100' }, bar, barFail);
  const mPct = h('span'), mSize = h('span'), mSpeed = h('span'), mEta = h('span');
  const meta = h('div', { class: 'job-meta' }, mPct, mSize, mSpeed, mEta);
  const msg = h('div', { class: 'job-msg' });
  const spaceTxt = h('span');
  const spaceBtn = h('button', { class: 'btn btn-small', type: 'button', onclick: () => act('POST', `/api/jobs/${encodeURIComponent(id)}/ignore-space`) });
  const space = h('div', { class: 'job-space', role: 'status' }, h('span', { class: 'job-space-icon', 'aria-hidden': 'true' }, '⚠'), spaceTxt, spaceBtn);
  const detail = h('div', { class: 'job-detail' });
  const el = h('article', { class: 'card job', tabindex: '0', 'data-id': id },
    h('div', { class: 'job-head' }, chev, name, badge, h('div', { class: 'job-actions' }, btnPause, btnUp, btnDown, btnEdit, btnExport, btnDel)),
    progress, meta, space, msg, detail);
  el.addEventListener('keydown', (ev) => {
    if (ev.key === 'Delete' && ev.target === el) { ev.preventDefault(); deleteJob(lastJob(id)); }
  });
  let editForm = null;
  const filesBox = h('div', { class: 'files' });
  const fileMap = new Map();
  fileSets.set(id, fileMap);

  const entry = {
    el, paused: false,
    update(j) {
      if (!j) return;
      const open = S.expanded.has(id);
      const status = String(j.status ?? '');
      el.className = `card job st-${status}${open ? ' open' : ''}`;
      chev.setAttribute('aria-expanded', String(open));
      chev.title = chev.ariaLabel = t('job.expand');
      setText(name, j.name ?? '');
      name.title = j.name ?? '';
      setText(badge, statusText(status));
      badge.className = `badge b-${status}`;
      const total = Number(j.totalBytes) || 0;
      const p = Number.isFinite(j.progress) ? j.progress : total ? (j.doneBytes || 0) / total : 0;
      bar.style.width = `${Math.max(0, Math.min(1, p)) * 100}%`;
      const failedFrac = total ? Math.min(1, (Number(j.failedBytes) || 0) / total) : 0;
      barFail.style.width = `${failedFrac * 100}%`;
      barFail.style.left = 'auto'; barFail.style.right = '0';
      progress.setAttribute('aria-valuenow', String(Math.floor(p * 100)));
      const isDl = status === 'downloading';
      const isPost = ['verifying', 'repairing', 'extracting', 'postprocessing'].includes(status);
      if (isPost) {
        // Fortschritt der Nachbearbeitung (Prüfen/Reparieren/Entpacken) statt Download-Fortschritt
        const pp = Number.isFinite(j.postProgress) ? j.postProgress / 100 : null;
        bar.style.width = `${(pp ?? 1) * 100}%`;
        barFail.style.width = '0%';
        progress.classList.toggle('indeterminate', pp === null);
        progress.setAttribute('aria-valuenow', String(Math.floor((pp ?? 0) * 100)));
        setText(mPct, pp === null ? '' : pct(pp));
        setText(mSize, j.postDetail || statusText(status));
      } else {
        progress.classList.remove('indeterminate');
        setText(mPct, pct(p));
        setText(mSize, `${fmtBytes(j.doneBytes)} ${t('of')} ${fmtBytes(total)}`);
      }
      setText(mSpeed, isDl ? fmtSpeed(j.speedBps) : '');
      setText(mEta, isDl ? `${t('job.eta')}: ${fmtEta(j.etaSec)}` : '');
      mSpeed.hidden = mEta.hidden = !isDl;
      const m = [j.message, j.failedBytes > 0 ? `${t('job.missing')}: ${fmtBytes(j.failedBytes)}` : ''].filter(Boolean).join(' · ');
      setText(msg, m); msg.hidden = !m;
      // Speicherplatz
      space.hidden = !j.spaceNote;
      space.classList.toggle('blocked', !!j.spaceBlocked);
      setText(spaceTxt, j.spaceNote ? (j.spaceBlocked ? `${j.spaceNote}. ${t('space.hint')}` : j.spaceNote) : '');
      spaceBtn.hidden = !j.spaceBlocked;
      spaceBtn.textContent = t('space.anyway');
      if (j.spaceBlocked && status === 'queued') setText(badge, t('space.waiting'));
      // Aktionen
      entry.paused = status === 'paused';
      const canPause = status === 'paused' || status === 'queued' || status === 'downloading';
      btnPause.disabled = !canPause;
      btnPause.textContent = entry.paused ? '▶' : '⏸';
      btnPause.title = btnPause.ariaLabel = entry.paused ? t('job.resume') : t('job.pause');
      const idx = (S.state?.queue || []).findIndex((x) => x.id === id);
      btnUp.disabled = idx <= 0;
      btnDown.disabled = idx < 0 || idx >= (S.state?.queue?.length || 0) - 1;
      btnUp.title = btnUp.ariaLabel = t('job.up');
      btnDown.title = btnDown.ariaLabel = t('job.down');
      btnEdit.title = btnEdit.ariaLabel = t('job.edit');
      btnExport.title = btnExport.ariaLabel = t('job.export');
      btnDel.title = btnDel.ariaLabel = t('job.delete');
      // Details
      detail.hidden = !open;
      if (open) {
        const editing = S.editing.has(id);
        if (editing && !editForm) {
          editForm = buildEditForm(j, () => { S.editing.delete(id); entry.update(lastJob(id)); });
          detail.prepend(editForm);
        } else if (!editing && editForm) { editForm.remove(); editForm = null; }
        if (!filesBox.parentNode) detail.append(filesBox);
        const files = Array.isArray(j.files) ? j.files : [];
        if (!files.length) {
          if (!filesBox.querySelector('.muted')) filesBox.replaceChildren(h('div', { class: 'muted' }, t('job.noFiles')));
          fileMap.clear();
        } else {
          if (filesBox.querySelector('.muted')) filesBox.replaceChildren();
          syncList(filesBox, fileMap, files, (f) => f.name, createFileRow);
        }
      } else if (editForm) { editForm.remove(); editForm = null; S.editing.delete(id); }
    },
  };
  return entry;
}

function createFileRow() {
  const name = h('div', { class: 'file-name' });
  const bar = h('div', { class: 'bar' });
  const prog = h('div', { class: 'progress' }, bar);
  const seg = h('div', { class: 'file-num' });
  const size = h('div', { class: 'file-num' });
  const el = h('div', { class: 'file' }, name, prog, seg, size);
  return {
    el,
    update(f) {
      el.classList.toggle('par2', !!f.isPar2);
      setText(name, f.name ?? ''); name.title = f.name ?? '';
      const total = Number(f.totalBytes) || 0;
      bar.style.width = `${total ? Math.min(100, ((f.doneBytes || 0) / total) * 100) : 0}%`;
      const failed = Number(f.segmentsFailed) || 0;
      const txt = `${f.segmentsDone ?? 0}/${f.segmentsTotal ?? 0}`;
      seg.replaceChildren(txt, failed ? h('span', { class: `file-fail${failed * 10 >= (f.segmentsTotal || 1) ? ' severe' : ''}` }, ` · ${failed} ${t('job.failedSeg')}`) : '');
      setText(size, fmtBytes(total));
    },
  };
}

function buildEditForm(j, close) {
  const nameI = h('input', { type: 'text', value: j.name ?? '' });
  const pwI = h('input', { type: 'text', value: j.password ?? '', autocomplete: 'off', placeholder: t('job.pwPlaceholder') });
  const form = h('form', { class: 'editform' },
    h('label', {}, t('job.name'), nameI),
    h('label', {}, t('job.password'), pwI),
    h('button', { class: 'btn btn-primary', type: 'submit' }, t('dlg.save')),
    h('button', { class: 'btn', type: 'button', onclick: close }, t('dlg.cancel')));
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const body = {};
    if (nameI.value.trim() && nameI.value !== j.name) body.name = nameI.value.trim();
    if ((pwI.value || '') !== (j.password || '')) body.password = pwI.value;
    if (Object.keys(body).length) {
      const r = await act('PATCH', `/api/jobs/${encodeURIComponent(j.id)}`, body);
      if (!r) return;
      toast(t('job.saved'), 'ok');
    }
    close();
  });
  return form;
}

const lastJob = (id) => S.state?.queue?.find((j) => j.id === id);

async function moveJob(id, delta) {
  const q = S.state?.queue || [];
  const i = q.findIndex((j) => j.id === id);
  const to = i + delta;
  if (i < 0 || to < 0 || to >= q.length) return;
  await act('POST', `/api/jobs/${encodeURIComponent(id)}/move`, { index: to });
}

async function deleteJob(job) {
  if (!job) return;
  const cb = h('input', { type: 'checkbox' });
  const ok = await dialog({
    title: t('del.title'), danger: true, ok: t('job.delete'),
    body: [h('p', {}, t('del.text', { name: job.name })), h('label', { class: 'check' }, cb, t('del.files'))],
  });
  if (!ok) return;
  const r = await act('DELETE', `/api/jobs/${encodeURIComponent(job.id)}${cb.checked ? '?files=1' : ''}`);
  if (r) toast(t('del.done'), 'ok');
}

async function exportNzb(id, name) {
  try {
    const blob = await api('GET', `/api/jobs/${encodeURIComponent(id)}/nzb`, undefined, { blob: true });
    const a = h('a', { href: URL.createObjectURL(blob), download: `${(name || id).replace(/[\\/:*?"<>|]/g, '_')}.nzb` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (e) { toast(e.message, 'error'); }
}

function renderQueue() {
  const q = S.state?.queue || [];
  syncList($('#queueList'), jobEntries, q, (j) => j.id, createJob);
  for (const id of fileSets.keys()) if (!jobEntries.has(id)) fileSets.delete(id);
  $('#queueEmpty').hidden = q.length > 0;
  setText($('#queueCount'), q.length ? t('count.items', { n: q.length }) : '');
}

// ---------------------------------------------------------------- Verlauf
const histEntries = new Map();
function createHist(item) {
  const id = item.id;
  const name = h('strong', { class: 'job-name' });
  const badge = h('span', { class: 'badge' });
  const mSize = h('span'), mDate = h('span'), mDur = h('span');
  const msg = h('div', { class: 'hist-msg' });
  const log = h('pre', { class: 'hist-log' });
  const btnRetry = h('button', { class: 'btn btn-small', type: 'button', onclick: async () => {
    const r = await act('POST', `/api/history/${encodeURIComponent(id)}/retry`);
    if (r) toast(t('hist.retried'), 'ok');
  } });
  const btnFolder = h('button', { class: 'btn btn-small', type: 'button', onclick: async () => {
    const it = S.state?.history?.find((x) => x.id === id);
    if (it?.path) await act('POST', '/api/open-folder', { path: it.path });
  } });
  const btnLog = h('button', { class: 'btn btn-small btn-ghost', type: 'button', onclick: () => {
    if (S.histOpen.has(id)) S.histOpen.delete(id); else S.histOpen.add(id);
    entry.update(S.state?.history?.find((x) => x.id === id));
  } });
  const btnDel = iconBtn(t('hist.remove'), '✕', () => act('DELETE', `/api/history/${encodeURIComponent(id)}`), 'danger');
  const btnDelFiles = h('button', { class: 'btn btn-small btn-danger', type: 'button', onclick: async () => {
    const it = S.state?.history?.find((x) => x.id === id);
    if (!it?.path) return;
    const ok = await dialog({
      title: t('hist.delFilesTitle'), danger: true, ok: t('hist.delFiles'),
      body: [h('p', {}, t('hist.delFilesText', { name: it.name ?? '' })), h('p', { class: 'path' }, it.path), h('p', { class: 'hint' }, t('hist.delFilesWarn'))],
    });
    if (!ok) return;
    const r = await act('POST', `/api/history/${encodeURIComponent(id)}/delete-files`);
    if (r) toast(r.message || t('hist.delFilesDone'), 'ok');
  } });
  const el = h('article', { class: 'card hist' },
    h('div', { class: 'hist-head' }, name, badge, btnRetry, btnFolder, btnDelFiles, btnLog, btnDel),
    h('div', { class: 'hist-meta' }, mSize, mDate, mDur), msg, log);
  const entry = {
    el,
    update(it) {
      if (!it) return;
      const failed = it.status === 'failed';
      el.className = `card hist st-${it.status}`;
      setText(name, it.name ?? ''); name.title = it.name ?? '';
      setText(badge, statusText(it.status)); badge.className = `badge b-${it.status}`;
      setText(mSize, fmtBytes(it.sizeBytes));
      setText(mDate, fmtDate(it.completedAt));
      setText(mDur, `${t('hist.duration')}: ${fmtDur(it.durationSec)}`);
      setText(msg, it.message || ''); msg.hidden = !it.message;
      btnRetry.hidden = !failed; setText(btnRetry, t('hist.retry'));
      btnFolder.hidden = !it.path; setText(btnFolder, t('hist.open'));
      btnDelFiles.hidden = !it.path; setText(btnDelFiles, t('hist.delFiles'));
      const lines = Array.isArray(it.log) ? it.log : [];
      btnLog.hidden = !lines.length;
      const open = S.histOpen.has(id) && lines.length > 0;
      setText(btnLog, open ? t('hist.hideLog') : t('hist.showLog'));
      log.hidden = !open;
      if (open) setText(log, lines.join('\n'));
      btnDel.title = btnDel.ariaLabel = t('hist.remove');
    },
  };
  return entry;
}
function renderHistory() {
  const hist = S.state?.history || [];
  syncList($('#historyList'), histEntries, hist, (x) => x.id, createHist);
  $('#historyEmpty').hidden = hist.length > 0;
  $('#clearHistoryBtn').hidden = hist.length === 0;
  setText($('#historyCount'), hist.length ? t('count.items', { n: hist.length }) : '');
}
$('#clearHistoryBtn').addEventListener('click', async () => {
  const ok = await dialog({ title: t('hist.clear'), body: h('p', {}, t('hist.clearConfirm')), danger: true, ok: t('hist.clear') });
  if (ok) await act('POST', '/api/history/clear');
});

// ---------------------------------------------------------------- Welcome / Dropzone
function renderWelcome() {
  // Live-Zustand hat Vorrang (Konfiguration kann auch über die API/andere Fenster geändert werden)
  const noServers = S.state?.servers ? S.state.servers.length === 0 : (!!S.config && (S.config.servers || []).length === 0);
  $('#welcome').hidden = !noServers;
  $('#dropzone').classList.toggle('big', !noServers && (S.state?.queue?.length ?? 0) === 0 && (S.state?.history?.length ?? 0) === 0);
}
$('#welcomeBtn').addEventListener('click', () => setTab('settings'));
$('#quitBtn').addEventListener('click', async () => {
  const ok = await dialog({ title: t('app.quitTitle'), body: h('p', {}, t('app.quitBody')), danger: true, ok: t('app.quit') });
  if (!ok) return;
  S.quitting = true;
  clearTimeout(retryTimer);
  if (es) { es.close(); es = null; }
  const r = await act('POST', '/api/shutdown?update=1');
  document.body.replaceChildren(h('main', { class: 'quit-screen' }, h('p', {}, r?.installing ? t('up.quitDone', { v: r.installing }) : t('app.quitDone'))));
  setTimeout(() => window.close(), 800);
});

async function addFiles(files) {
  const list = [...files];
  if (!list.length) return;
  let okCount = 0;
  for (const f of list) {
    try {
      const body = await f.arrayBuffer();
      await api('POST', `/api/add?name=${encodeURIComponent(f.name)}`, body, { raw: true, contentType: 'application/x-nzb' });
      okCount++;
    } catch (e) { toast(`${f.name}: ${e.message}`, 'error'); }
  }
  if (okCount) toast(t('add.done', { n: okCount }), 'ok');
}
const fileInput = $('#fileInput');
$('#openBtn').addEventListener('click', (ev) => { ev.stopPropagation(); fileInput.click(); });
$('#dropzone').addEventListener('click', () => fileInput.click());
$('#dropzone').addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); fileInput.click(); } });
fileInput.addEventListener('click', (ev) => ev.stopPropagation());
fileInput.addEventListener('change', async () => { const fs = [...fileInput.files]; fileInput.value = ''; await addFiles(fs); });
$('#linkBtn').addEventListener('click', async (ev) => {
  ev.stopPropagation();
  const url = h('input', { type: 'url', placeholder: t('link.ph'), required: true });
  const nm = h('input', { type: 'text', placeholder: t('link.name') });
  const ok = await dialog({ title: t('link.title'), ok: t('link.add'), body: [h('label', { class: 'field' }, h('span', { class: 'lbl' }, t('link.url')), url), h('label', { class: 'field' }, h('span', { class: 'lbl' }, t('link.nameLbl')), nm)] });
  if (!ok || !url.value.trim()) return;
  if (/^nzblnk:/i.test(url.value.trim())) {
    if (await act('POST', '/api/nzblnk', { link: url.value.trim() })) setTab('downloads');
    return;
  }
  const body = { url: url.value.trim() };
  if (nm.value.trim()) body.name = nm.value.trim();
  const r = await act('POST', '/api/addurl', body);
  if (r) toast(t('add.done', { n: (r.ids || []).length || 1 }), 'ok');
});

let dragDepth = 0;
const hasFiles = (ev) => [...(ev.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragenter', (ev) => { if (!hasFiles(ev)) return; ev.preventDefault(); dragDepth++; $('#dropOverlay').hidden = false; });
window.addEventListener('dragover', (ev) => { if (hasFiles(ev)) ev.preventDefault(); });
window.addEventListener('dragleave', (ev) => { if (!hasFiles(ev)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('#dropOverlay').hidden = true; });
window.addEventListener('drop', async (ev) => {
  if (!hasFiles(ev)) return;
  ev.preventDefault(); dragDepth = 0; $('#dropOverlay').hidden = true;
  if (S.tab !== 'downloads') setTab('downloads');
  await addFiles(ev.dataTransfer.files);
});

// Tastatur: Leertaste = Pause/Fortsetzen
window.addEventListener('keydown', (ev) => {
  if (ev.key !== ' ' || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  const tag = (ev.target?.tagName || '').toLowerCase();
  if (['input', 'textarea', 'select', 'button', 'a', 'summary'].includes(tag) || ev.target?.isContentEditable) return;
  if ($('#dlg').open || ev.target?.id === 'dropzone') return;
  ev.preventDefault();
  togglePause();
});

// ---------------------------------------------------------------- Log
const MAX_LOG = 1500;
const logView = $('#logView');
function logMatches(e) {
  const lvl = $('#logLevel').value;
  if (lvl === 'warn' && e.level === 'info') return false;
  if (lvl === 'error' && e.level !== 'error') return false;
  const q = $('#logFilter').value.trim().toLowerCase();
  return !q || String(e.msg).toLowerCase().includes(q);
}
const logLineEl = (e) => h('div', { class: `logline ${e.level}` }, h('span', { class: 'tm' }, fmtTime(e.time)), `${e.level === 'info' ? '' : e.level.toUpperCase() + ' '}${e.msg}`);
function scrollLog(force) {
  const nearBottom = logView.scrollHeight - logView.scrollTop - logView.clientHeight < 60;
  if (force || nearBottom) logView.scrollTop = logView.scrollHeight;
}
function renderLogAll() {
  logView.replaceChildren(...S.logs.filter(logMatches).map(logLineEl));
  scrollLog(true);
}
function pushLog(e) {
  if (!e || typeof e !== 'object') return;
  e = { time: e.time || Date.now(), level: ['info', 'warn', 'error'].includes(e.level) ? e.level : 'info', msg: String(e.msg ?? '') };
  S.logs.push(e);
  if (S.logs.length > MAX_LOG) { S.logs.splice(0, S.logs.length - MAX_LOG); renderLogAll(); return; }
  if (logMatches(e)) {
    const stick = logView.scrollHeight - logView.scrollTop - logView.clientHeight < 60;
    logView.append(logLineEl(e));
    if (stick) logView.scrollTop = logView.scrollHeight;
  }
}
$('#logLevel').addEventListener('change', renderLogAll);
$('#logFilter').addEventListener('input', renderLogAll);
$('#logCopy').addEventListener('click', async () => {
  const text = S.logs.filter(logMatches).map((e) => `${new Date(e.time).toISOString()} ${e.level.toUpperCase()} ${e.msg}`).join('\n');
  try { await navigator.clipboard.writeText(text); toast(t('log.copied'), 'ok'); }
  catch {
    const ta = h('textarea', {}, text); document.body.append(ta); ta.select();
    try { document.execCommand('copy'); toast(t('log.copied'), 'ok'); } catch { toast(t('log.copyFail'), 'error'); }
    ta.remove();
  }
});
async function loadLog() {
  const r = await act('GET', '/api/log');
  if (Array.isArray(r)) { S.logs = r.slice(-MAX_LOG).map((e) => ({ time: e.time, level: e.level, msg: String(e.msg ?? '') })); renderLogAll(); }
}

// ---------------------------------------------------------------- Einstellungen
const clone = (o) => JSON.parse(JSON.stringify(o));
function markDirty(v = true) {
  S.dirty = v;
  $('#saveHint').textContent = v ? t('settings.unsaved') : '';
}
const newId = () => (crypto.randomUUID ? crypto.randomUUID().slice(0, 8) : Math.random().toString(36).slice(2, 10));

/** Eingabefeld mit Bindung an obj[key]. */
function bindInput(obj, key, { type = 'text', int = false, min, max, ph, after } = {}) {
  const inp = h('input', { type, value: obj[key] ?? '', placeholder: ph, min, max, autocomplete: 'off', spellcheck: 'false' });
  inp.addEventListener('input', () => {
    obj[key] = int ? (inp.value === '' ? NaN : Number(inp.value)) : inp.value;
    inp.classList.remove('invalid');
    markDirty();
    if (after) after(inp);
  });
  return inp;
}
// Gespeicherte Geheimnisse kommen maskiert an – beim Anklicken markieren, damit Tippen sie ersetzt
document.addEventListener('focusin', (ev) => {
  const el = ev.target;
  if (el instanceof HTMLInputElement && el.type === 'password' && /^\u2022+$/.test(el.value)) el.select();
});
function bindCheck(obj, key, label, after) {
  const cb = h('input', { type: 'checkbox', checked: !!obj[key] });
  cb.addEventListener('change', () => { obj[key] = cb.checked; markDirty(); if (after) after(cb); });
  return h('label', { class: 'check' }, cb, label);
}
const field = (label, input, cls = '') => h('label', { class: `field ${cls}` }, h('span', { class: 'lbl' }, label), input);
const section = (id, title, hint, ...kids) => h('section', { class: 'card set-section', id: `set-${id}`, 'data-title': title }, h('h2', {}, title), hint ? h('p', { class: 'hint' }, hint) : null, ...kids);
/** Sprungleiste zu den Einstellungsbereichen. */
function settingsNav(sections) {
  return h('nav', { class: 'set-nav', 'aria-label': t('set.nav') }, ...sections.map((sec) => h('button', { class: 'chip', type: 'button', onclick: () => {
    const top = sec.getBoundingClientRect().top + window.scrollY - (document.querySelector('.appbar')?.offsetHeight || 0) - 70;
    window.scrollTo({ top, behavior: 'smooth' });
  } }, sec.dataset.title)));
}

function serverCard(srv, idx) {
  const portI = bindInput(srv, 'port', { type: 'number', int: true, min: 1, max: 65535 });
  const sslBox = bindCheck(srv, 'ssl', t('srv.ssl'), (cb) => {
    if (cb.checked && Number(srv.port) === 119) { srv.port = 563; portI.value = '563'; }
    else if (!cb.checked && Number(srv.port) === 563) { srv.port = 119; portI.value = '119'; }
  });
  const pw = bindInput(srv, 'password', { type: 'password' });
  const eye = h('button', { class: 'btn', type: 'button', title: t('srv.showPw'), 'aria-label': t('srv.showPw'), onclick: () => { pw.type = pw.type === 'password' ? 'text' : 'password'; } }, '👁');
  const res = h('span', { class: 'testres', role: 'status' });
  const known = S.testResults.get(srv.id);
  if (known) { res.textContent = known.text; res.className = `testres ${known.ok ? 'ok' : 'err'}`; }
  const testBtn = h('button', { class: 'btn', type: 'button', onclick: async () => {
    if (!srv.host || !(srv.port >= 1 && srv.port <= 65535)) { res.textContent = t('srv.needHost'); res.className = 'testres err'; return; }
    testBtn.disabled = true; res.textContent = t('srv.testing'); res.className = 'testres';
    try {
      const r = await api('POST', '/api/servers/test', srv);
      const text = r.ok ? `✓ ${r.message || t('srv.ok')} (${Math.round(r.latencyMs ?? 0)} ms)` : `✗ ${r.message || t('srv.fail')}`;
      S.testResults.set(srv.id, { ok: !!r.ok, text });
      res.textContent = text; res.className = `testres ${r.ok ? 'ok' : 'err'}`;
    } catch (e) { res.textContent = `✗ ${e.message}`; res.className = 'testres err'; }
    testBtn.disabled = false;
  } }, t('srv.test'));
  const prio = h('select', {},
    h('option', { value: '0' }, t('srv.main')), h('option', { value: '1' }, t('srv.backup')));
  prio.value = srv.priority > 0 ? '1' : '0';
  prio.addEventListener('change', () => { srv.priority = Number(prio.value); markDirty(); });
  return h('div', { class: `server${srv.enabled ? '' : ' off'}` },
    h('div', { class: 'server-head' }, h('strong', {}, srv.name || srv.host || t('srv.new')),
      bindCheck(srv, 'enabled', t('srv.enabled'), (cb) => { cb.closest('.server')?.classList.toggle('off', !cb.checked); }),
      iconBtn(t('srv.delete'), '🗑', async () => {
        const ok = await dialog({ title: t('srv.delete'), danger: true, ok: t('srv.delete'), body: h('p', {}, t('srv.deleteConfirm', { name: srv.name || srv.host || '' })) });
        if (!ok) return;
        S.draft.servers.splice(idx, 1); markDirty(); renderSettings(true);
      }, 'danger')),
    h('div', { class: 'grid' },
      field(t('srv.name'), bindInput(srv, 'name', { ph: 'Mein Provider' })),
      field(t('srv.host'), bindInput(srv, 'host', { ph: 'news.example.com' })),
      field(t('srv.port'), portI),
      field(t('srv.user'), bindInput(srv, 'username')),
      field(t('srv.pass'), h('div', { class: 'inline' }, pw, eye)),
      field(t('srv.conns'), bindInput(srv, 'connections', { type: 'number', int: true, min: 1, max: 100 })),
      field(t('srv.prio'), prio),
      h('div', { class: 'checks' }, sslBox, bindCheck(srv, 'rejectUnauthorized', t('srv.cert')))),
    h('div', { class: 'server-actions' }, testBtn, res));
}

function addIndexer() {
  const d = S.draft;
  d.indexers ||= [];
  d.indexers.push({ id: newId(), name: '', type: 'newznab', url: '', apiKey: '', enabled: true });
  markDirty(); renderSettings(true);
  requestAnimationFrame(() => [...document.querySelectorAll('.indexer')].pop()?.querySelector('.grid input')?.focus());
}
function indexerCard(ix, idx) {
  const key = bindInput(ix, 'apiKey', { type: 'password' });
  key.autocomplete = 'off';
  const eye = h('button', { class: 'btn', type: 'button', title: t('srv.showPw'), 'aria-label': t('srv.showPw'), onclick: () => { key.type = key.type === 'password' ? 'text' : 'password'; } }, '👁');
  const typeSel = h('select', {}, h('option', { value: 'newznab' }, 'Newznab'), h('option', { value: 'treasuremaps' }, t('ix.typeRest')));
  typeSel.value = ix.type === 'newznab' ? 'newznab' : 'treasuremaps';
  typeSel.addEventListener('change', () => { ix.type = typeSel.value; markDirty(); });
  const res = h('span', { class: 'testres', role: 'status' });
  const known = S.testResults.get(`ix:${ix.id}`);
  if (known) { res.textContent = known.text; res.className = `testres ${known.ok ? 'ok' : 'err'}`; }
  const testBtn = h('button', { class: 'btn', type: 'button', onclick: async () => {
    testBtn.disabled = true; res.textContent = t('srv.testing'); res.className = 'testres';
    try {
      const r = await api('POST', '/api/indexers/test', ix);
      const text = `${r.ok ? '✓' : '✗'} ${r.message || ''}`;
      S.testResults.set(`ix:${ix.id}`, { ok: !!r.ok, text });
      res.textContent = text; res.className = `testres ${r.ok ? 'ok' : 'err'}`;
    } catch (e) { res.textContent = `✗ ${e.message}`; res.className = 'testres err'; }
    testBtn.disabled = false;
  } }, t('ix.test'));
  return h('div', { class: `server indexer${ix.enabled ? '' : ' off'}` },
    h('div', { class: 'server-head' }, h('strong', {}, ix.name || ix.url || t('ix.new')),
      bindCheck(ix, 'enabled', t('ix.enabled')),
      iconBtn(t('ix.delete'), '🗑', async () => {
        const ok = await dialog({ title: t('ix.delete'), danger: true, ok: t('ix.delete'), body: h('p', {}, t('ix.deleteConfirm', { name: ix.name || ix.url || '' })) });
        if (!ok) return;
        S.draft.indexers.splice(idx, 1); markDirty(); renderSettings(true);
      }, 'danger')),
    h('div', { class: 'grid' },
      field(t('ix.name'), bindInput(ix, 'name', { ph: t('ix.namePh') })),
      field(t('ix.type'), typeSel),
      field(t('ix.url'), bindInput(ix, 'url', { ph: 'https://indexer.example' })),
      field(t('ix.key'), h('div', { class: 'inline' }, key, eye))),
    h('div', { class: 'server-actions' }, testBtn, res));
}

// ---------------------------------------------------------------- Suche
const SR = { items: [], total: 0, offset: 0, q: '', loading: false, cats: null, catsFor: null, entries: new Map() };
const searchUsable = () => (S.config?.indexers || []).filter((x) => x.enabled && x.url && x.apiKey);
function fmtAgo(ms) {
  if (!ms) return '';
  const sec = Math.max(0, (Date.now() - ms) / 1000);
  const d = Math.floor(sec / 86400), y = Math.floor(d / 365), hh = Math.floor(sec / 3600), m = Math.max(1, Math.floor(sec / 60));
  const v = y >= 1 ? t(y === 1 ? 'ago.y1' : 'ago.y', { n: y }) : d >= 1 ? t(d === 1 ? 'ago.d1' : 'ago.d', { n: d }) : hh >= 1 ? t('ago.h', { n: hh }) : t('ago.min', { n: m });
  return t('search.ago', { v });
}
const normName = (s) => String(s || '').toLowerCase().replace(/\.nzb$/, '').replace(/[\s._-]+/g, '.');
function haveState(title) {
  const n = normName(title);
  if ((S.state?.queue || []).some((j) => normName(j.name) === n)) return 'queue';
  if ((S.state?.history || []).some((j) => normName(j.name) === n && j.status === 'done')) return 'done';
  return null;
}
async function openSearch() {
  const ixs = searchUsable();
  const sel = $('#searchIx');
  sel.hidden = ixs.length < 2;
  const cur = sel.value;
  sel.replaceChildren(h('option', { value: '' }, t('search.allIx')), ...ixs.map((x) => h('option', { value: x.id }, x.name)));
  sel.value = ixs.some((x) => x.id === cur) ? cur : '';
  if (!ixs.length) {
    const info = $('#searchInfo');
    info.className = 'muted search-info';
    info.replaceChildren(h('span', {}, t('search.noIndexer') + ' '), h('button', { class: 'btn btn-small', type: 'button', onclick: () => setTab('settings') }, t('search.setup')));
  } else if (!SR.items.length && !SR.loading) {
    $('#searchInfo').replaceChildren();
  }
  $('#searchQ').focus();
  // Kategorien des (ersten) Indexers einmal laden
  const ixFor = sel.value || ixs[0]?.id;
  if (ixFor && SR.catsFor !== ixFor) {
    SR.catsFor = ixFor;
    try { SR.cats = await api('GET', `/api/indexers/categories?ix=${encodeURIComponent(ixFor)}`); } catch { SR.cats = []; }
    const cs = $('#searchCat'); const keep = cs.value;
    cs.replaceChildren(h('option', { value: '' }, t('search.allCats')),
      ...(SR.cats || []).flatMap((c) => [h('option', { value: String(c.id) }, c.name),
        ...(c.subcategories || []).map((sc) => h('option', { value: String(sc.id) }, `\u00a0\u00a0${c.name} › ${sc.name}`))]));
    cs.value = keep;
  }
}
async function runSearch(more = false) {
  const q = $('#searchQ').value.trim();
  if (!q || SR.loading) return;
  if (!searchUsable().length) { openSearch(); return; }
  SR.loading = true;
  const info = $('#searchInfo');
  info.className = 'muted search-info';
  setText(info, t('search.searching'));
  $('#searchBtn').disabled = true; $('#searchMore').disabled = true;
  if (!more) { SR.items = []; SR.offset = 0; SR.q = q; SR.entries.clear(); $('#searchResults').replaceChildren(); }
  const p = new URLSearchParams({ q: SR.q, limit: '100', offset: String(SR.offset), sort: $('#searchSort').value });
  if ($('#searchCat').value) p.set('cat', $('#searchCat').value);
  if ($('#searchIx').value) p.set('ix', $('#searchIx').value);
  try {
    const r = await api('GET', `/api/search?${p}`);
    const seen = new Set(SR.items.map((x) => `${x.indexerId}|${x.guid}`));
    for (const it of r.items || []) if (!seen.has(`${it.indexerId}|${it.guid}`)) SR.items.push(it);
    SR.offset += 100;
    SR.total = r.total || SR.items.length;
    renderSearch();
    const errs = (r.errors || []).map((e) => `${e.indexer}: ${e.message}`).join(' · ');
    info.className = `muted search-info${errs ? ' err' : ''}`;
    setText(info, [SR.items.length ? t('search.count', { n: SR.items.length, total: SR.total }) : (errs ? '' : t('search.none')), errs].filter(Boolean).join(' – '));
  } catch (e) {
    info.className = 'search-info err';
    setText(info, e.message);
  } finally {
    SR.loading = false;
    $('#searchBtn').disabled = false; $('#searchMore').disabled = false;
    $('#searchMore').hidden = !(SR.items.length && SR.items.length < SR.total);
  }
}
function searchRow(it) {
  const title = h('div', { class: 'sr-title' });
  const meta = h('div', { class: 'sr-meta' });
  const grab = h('button', { class: 'btn btn-primary btn-small', type: 'button' }, t('search.grab'));
  const grabP = h('button', { class: 'btn btn-small', type: 'button', title: t('search.grabPaused'), 'aria-label': t('search.grabPaused') }, '⏸');
  const doGrab = async (paused) => {
    grab.disabled = grabP.disabled = true;
    const r = await act('POST', '/api/search/grab', { indexerId: it.indexerId, guid: it.guid, title: it.title, paused });
    if (r) toast(t('search.added', { name: it.title }), 'ok');
    grab.disabled = grabP.disabled = false;
  };
  grab.addEventListener('click', () => doGrab(false));
  grabP.addEventListener('click', () => doGrab(true));
  const el = h('article', { class: 'card sr' }, title, meta, h('div', { class: 'sr-actions' }, grabP, grab));
  return {
    el,
    update(x) {
      const have = haveState(x.title);
      const key = `${have}|${getLang()}|${Math.floor(Date.now() / 60000)}`;
      if (el.dataset.key === key) return;
      el.dataset.key = key;
      setText(title, x.title);
      title.title = x.title;
      const parts = [
        x.category ? h('span', {}, x.category) : null,
        h('span', {}, fmtBytes(x.sizeBytes)),
        x.postedAt ? h('span', { title: fmtDate(x.postedAt) }, fmtAgo(x.postedAt)) : null,
        x.grabs != null ? h('span', {}, t('search.grabs', { n: x.grabs })) : null,
        x.password === 1 ? h('span', { class: 'tag' }, `🔒 ${t('search.pw1')}`) : x.password === 2 ? h('span', { class: 'tag' }, `🔒 ${t('search.pw2')}`) : null,
        have ? h('span', { class: 'tag have' }, have === 'queue' ? t('search.inQueue') : t('search.done')) : null,
        searchUsable().length > 1 ? h('span', {}, x.indexer) : null,
        x.detailsUrl && /^https?:\/\//i.test(x.detailsUrl) ? h('a', { href: x.detailsUrl, target: '_blank', rel: 'noopener noreferrer' }, `${t('search.details')} ↗`) : null,
      ].filter(Boolean);
      meta.replaceChildren(...parts);
    },
  };
}
function renderSearch() {
  if (S.tab !== 'search' || !SR.items.length) return;
  syncList($('#searchResults'), SR.entries, SR.items, (x) => `${x.indexerId}|${x.guid}`, (x) => searchRow(x));
}
$('#searchForm').addEventListener('submit', (ev) => { ev.preventDefault(); runSearch(false); });
$('#searchMore').addEventListener('click', () => runSearch(true));
$('#searchIx').addEventListener('change', () => { SR.catsFor = null; openSearch(); });

function toolRow(label, key, pathKey, hintPh) {
  const found = S.state?.tools?.[key] ?? null;
  const dot = h('span', { class: `dot${found ? ' ok' : ''}`, 'data-tool': key });
  const txt = h('span', { 'data-tool-txt': key }, found ? t('tools.found') : t('tools.missing'));
  const path = h('span', { class: 'tool-path', 'data-tool-path': key, title: found || '' }, found || '');
  return h('div', {},
    h('div', { class: 'tool' }, h('div', { class: 'tool-status' }, dot, h('span', {}, label)),
      h('div', {}, h('div', {}, txt, ' ', path))),
    field(t('tools.override'), bindInput(S.draft.tools, pathKey, { ph: hintPh })));
}
function updateToolStatus() {
  for (const key of ['par2', 'sevenZip', 'unrar']) {
    const found = S.state?.tools?.[key] ?? null;
    const d = $(`[data-tool="${key}"]`); if (!d) continue;
    d.classList.toggle('ok', !!found);
    setText($(`[data-tool-txt="${key}"]`), found ? t('tools.found') : t('tools.missing'));
    const p = $(`[data-tool-path="${key}"]`); setText(p, found || ''); p.title = found || '';
  }
}

function renderSettings(force) {
  if (S.tab !== 'settings' && !force) return;
  const body = $('#settingsBody');
  if (!S.draft) {
    body.replaceChildren(h('div', { class: 'empty' }, S.config === null ? t('settings.loading') : ''));
    return;
  }
  const d = S.draft;
  const scrollY = window.scrollY;
  // Server
  const serverList = h('div', {}, ...d.servers.map((s, i) => serverCard(s, i)));
  const addSrv = h('button', { class: 'btn', type: 'button', onclick: () => {
    d.servers.push({ id: newId(), name: '', host: '', port: 563, ssl: true, rejectUnauthorized: true, username: '', password: '', connections: 8, priority: d.servers.length ? 1 : 0, enabled: true });
    markDirty(); renderSettings(true);
    requestAnimationFrame(() => document.querySelector('.server:last-of-type input')?.focus());
  } }, `+ ${t('srv.add')}`);
  // Integration
  const handlerMsg = h('p', { class: 'testres', role: 'status' }, S.integrationMsg.handler || '');
  const ui = d.ui;
  const copyBtn = (val) => h('button', { class: 'btn', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(String(val)); toast(t('copied'), 'ok'); } catch { toast(t('log.copyFail'), 'error'); } } }, t('copy'));
  const host = ui.host || '127.0.0.1';

  const langSel = h('select', {}, h('option', { value: 'de' }, 'Deutsch'), h('option', { value: 'en' }, 'English'));
  langSel.value = ui.language === 'en' ? 'en' : 'de';
  langSel.addEventListener('change', () => { ui.language = langSel.value; markDirty(); setLang(ui.language); applyLanguage(true); });

  const themeSel = h('select', { id: 'themeSel' }, h('option', { value: 'auto' }, t('ui.themeAuto')), h('option', { value: 'light' }, t('ui.themeLight')), h('option', { value: 'dark' }, t('ui.themeDark')));
  themeSel.value = ui.theme || 'auto';
  themeSel.addEventListener('change', () => { ui.theme = themeSel.value; markDirty(); nbTheme.set(ui.theme); });

  const rescan = h('button', { class: 'btn', type: 'button', onclick: async () => {
    rescan.disabled = true;
    if (S.dirty) { const ok = await saveConfig(true); if (!ok) { rescan.disabled = false; return; } }
    const r = await act('POST', '/api/tools/rescan');
    if (r && S.state) { S.state.tools = r; updateToolStatus(); toast(t('tools.rescanned'), 'ok'); }
    rescan.disabled = false;
  } }, t('tools.rescan'));

  const sections = [
    section('servers', t('set.servers'), t('set.serversHint'), serverList, addSrv),
    section('indexers', t('set.indexers'), t('set.indexersHint'), h('div', {}, ...(d.indexers ||= []).map((x, i) => indexerCard(x, i))),
      h('button', { class: 'btn', type: 'button', onclick: () => addIndexer() }, `+ ${t('ix.add')}`)),
    section('nzblnk', t('set.nzblnk'), t('set.nzblnkHint'),
      bindCheck(d.nzblnk ||= {}, 'nzbindex', 'NZBIndex'), bindCheck(d.nzblnk, 'nzbking', 'NZBKing'), bindCheck(d.nzblnk, 'binsearch', 'Binsearch'),
      bindCheck(d.nzblnk, 'direct', t('nl.direct')),
      h('p', { class: 'hint' }, t('nl.directHint'))),
    section('folders', t('set.folders'), t('set.foldersHint'),
      h('div', { class: 'grid' },
        field(t('dir.download'), bindInput(d, 'downloadDir', { ph: 'C:\\Downloads\\NeoBinz\\temp' }), 'wide'),
        field(t('dir.complete'), bindInput(d, 'completeDir', { ph: 'C:\\Downloads\\NeoBinz' }), 'wide'),
        field(t('dir.watch'), bindInput(d, 'watchDir', { ph: t('dir.watchPh') }), 'wide'),
        field(t('dir.minFree'), bindInput(d, 'minFreeSpaceMB', { type: 'number', int: true, min: 0 })))),
    section('post', t('set.post'), t('set.postHint'),
      bindCheck(d.post, 'par2', t('post.par2')), bindCheck(d.post, 'extract', t('post.extract')),
      bindCheck(d.post, 'deleteArchives', t('post.delArchives')), bindCheck(d.post, 'deletePar2', t('post.delPar2')),
      bindCheck(d.post, 'stripRootFolder', t('post.strip')),
      bindCheck(d.post, 'cleanupAll', t('post.cleanupAll')),
      h('p', { class: 'hint' }, t('post.cleanupAllHint')),
      field(t('post.script'), bindInput(d.post, 'script', { ph: 'myscript.sh "{dir}" "{name}" {status}' }), 'wide'),
      h('p', { class: 'hint' }, t('post.scriptHint'))),
    section('tools', t('set.tools'), t('set.toolsHint'),
      toolRow('par2cmdline-turbo (par2)', 'par2', 'par2', ''),
      toolRow('7-Zip', 'sevenZip', 'sevenZip', ''),
      toolRow('UnRAR (optional)', 'unrar', 'unrar', ''),
      h('details', { class: 'howto' }, h('summary', {}, t('tools.howWin')),
        h('pre', {}, 'winget install 7zip.7zip\nwinget install Parchive.par2cmdline-turbo   # oder: Download von github.com/animetosho/par2cmdline-turbo')),
      h('details', { class: 'howto' }, h('summary', {}, t('tools.howLinux')),
        h('pre', {}, '# Debian/Ubuntu\nsudo apt install 7zip par2\n# Fedora\nsudo dnf install 7zip par2cmdline\n# Bazzite, Silverblue, Kinoite (danach neu starten)\nrpm-ostree install 7zip par2cmdline\n# oder mit Homebrew (ohne Neustart)\nbrew install sevenzip par2\n# Arch\nsudo pacman -S 7zip par2cmdline')),
      rescan),
    section('integration', t('set.integration'), t('set.integrationHint'),
      h('div', {}, h('button', { class: 'btn', type: 'button', onclick: async () => {
        const r = await act('POST', '/api/integration/nzb-handler');
        if (r) { S.integrationMsg.handler = r.message || t('done'); handlerMsg.textContent = S.integrationMsg.handler; handlerMsg.className = 'testres ok'; toast(S.integrationMsg.handler, 'ok'); }
      } }, t('int.handler')), handlerMsg),
      h('h3', { style: 'margin-top:1.2rem' }, 'Alt.Binz'),
      h('p', { class: 'hint' }, t('ab.explain')),
      h('div', {}, h('button', { class: 'btn', type: 'button', onclick: async () => {
        if (S.dirty) { const ok = await saveConfig(true); if (!ok) return; }
        const r = await act('POST', '/api/import/altbinz');
        if (r) {
          await loadConfig();
          renderSettings();
          toast(t('ab.done'), 'ok', 8000);
          const box = $('#abResult');
          if (box) box.replaceChildren(...(r.summary || []).map((l) => h('li', {}, l)));
        }
      } }, t('ab.import'))),
      h('ul', { id: 'abResult', class: 'hint' }),
      h('details', { class: 'fold' }, h('summary', {}, t('ai.title')),
      h('p', { class: 'hint' }, t('ai.explain')),
      S.mcp ? h('div', {},
        field(t('ai.claudeCode'), h('div', { class: 'inline' }, h('input', { type: 'text', value: S.mcp.claudeCode, readonly: true, class: 'mono' }), copyBtn(S.mcp.claudeCode)), 'wide'),
        field(t('ai.desktop'), h('div', { class: 'inline' }, h('textarea', { rows: 6, readonly: true, class: 'mono' }, S.mcp.desktopJson), copyBtn(S.mcp.desktopJson)), 'wide'),
        h('p', { class: 'hint' }, t('ai.tools'))) : null),
      h('details', { class: 'fold' }, h('summary', {}, t('sab.title')),
      h('p', { class: 'hint' }, t('sab.explain')),
      h('div', { class: 'grid' },
        field('Host', h('div', { class: 'inline' }, h('input', { type: 'text', value: host, readonly: true }), copyBtn(host))),
        field('Port', h('div', { class: 'inline' }, h('input', { type: 'text', value: String(ui.port ?? ''), readonly: true }), copyBtn(ui.port))),
        field('API-Key', h('div', { class: 'inline' }, h('input', { type: 'text', value: ui.apiKey || '', readonly: true }), copyBtn(ui.apiKey || '')))))),
    section('ui', t('set.ui'), '',
      h('div', { class: 'grid' }, field(t('ui.theme'), themeSel), field(t('ui.language'), langSel), field(t('ui.port'), bindInput(ui, 'port', { type: 'number', int: true, min: 1, max: 65535 }))),
      h('p', { class: 'hint' }, t('ui.themeBar')),
      bindCheck(ui, 'openWindow', t('ui.openWindow')),
      h('p', { class: 'hint' }, t('ui.portHint'))),
    section('update', t('up.title'), t('up.hint'),
      h('p', { id: 'updateVersion' }),
      bindCheck(ui, 'autoUpdate', t('up.auto')),
      h('p', { class: 'hint', id: 'updateHint' }),
      h('div', { class: 'inline' },
        h('button', { class: 'btn', type: 'button', id: 'updateCheck', onclick: checkUpdate }, t('up.check')),
        h('button', { class: 'btn btn-primary', type: 'button', id: 'updateInstall', hidden: true, onclick: installUpdate }, t('up.install')),
        h('a', { class: 'btn', id: 'updatePage', hidden: true, target: '_blank', rel: 'noopener noreferrer' }, t('up.page'))),
      h('p', { id: 'updateStatus', role: 'status' }),
      h('p', { id: 'updateError', class: 'testres err', hidden: true })),
    section('transfer', t('tr.title'), t('tr.hint'),
      h('div', { class: 'inline' },
        h('button', { class: 'btn', type: 'button', onclick: () => exportSettingsDialog() }, t('tr.export')),
        h('button', { class: 'btn', type: 'button', onclick: () => importSettingsDialog() }, t('tr.import')))),
  ];
  body.replaceChildren(settingsNav(sections), ...sections);
  renderUpdate();
  window.scrollTo(0, scrollY);
}

// ---------------------------------------------------------------- Updates
function onUpdate(u) {
  if (!u || typeof u !== 'object') return;
  S.update = u;
  // nach „Jetzt aktualisieren“ läuft wieder die alte Version: Grund zeigen
  if (u.phase === 'installing') S.installing = true;
  else if (S.installing) { S.installing = false; if (u.error) toast(u.error, 'error', 12000); }
  if (u.updatedTo && !S.updateShown) {
    S.updateShown = true;
    toast(t('up.done', { v: u.updatedTo }), 'ok', 8000);
    api('POST', '/api/update/seen').catch(() => {});
  }
  renderUpdate();
}
async function loadUpdate() {
  try { onUpdate(await api('GET', '/api/update')); } catch { /* kommt mit der nächsten Verbindung */ }
}
async function checkUpdate() { onUpdate(await act('POST', '/api/update/check')); loadUpdate(); }
async function installUpdate() {
  // danach startet NeoBinz neu; das Fenster verbindet sich von selbst und lädt die neue Oberfläche (onState)
  await act('POST', '/api/update/install');
}
function updateText(u) {
  if (u.phase !== 'idle') return t({ checking: 'up.checking', downloading: 'up.downloading', installing: 'up.installing' }[u.phase]);
  if (u.ready) return t(S.config?.ui?.autoUpdate ? 'up.ready' : 'up.readyManual', { v: u.ready });
  if (u.latest) return t('up.available', { v: u.latest });
  return u.lastCheck ? t('up.current', { date: new Date(u.lastCheck).toLocaleString(locale()) }) : t('up.never');
}
function renderUpdate() {
  const u = S.update;
  if (!u) return;
  const idle = u.phase === 'idle', next = u.ready || u.latest;
  if ($('#updateStatus')) {
    setText($('#updateVersion'), t('up.version', { v: u.version }));
    setText($('#updateHint'), t(u.canInstall ? 'up.autoHint' : 'up.notifyOnly'));
    setText($('#updateStatus'), updateText(u));
    $('#updateError').hidden = !u.error || !idle;
    setText($('#updateError'), u.error || '');
    $('#updateCheck').disabled = !idle;
    $('#updateInstall').hidden = !next || !u.canInstall;
    $('#updateInstall').disabled = !idle;
    $('#updatePage').hidden = !u.url;
    if (u.url) $('#updatePage').href = u.url;
  }
  const box = $('#updateNotice');
  const show = u.phase === 'installing' || (idle && next);
  const key = JSON.stringify([show && updateText(u), idle, u.canInstall, u.url]);
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.replaceChildren(...(show ? [h('div', { class: 'notice info' }, h('span', {}, updateText(u)),
    !idle ? null : u.canInstall ? h('button', { class: 'btn btn-small', type: 'button', onclick: installUpdate }, t('up.install'))
      : h('a', { class: 'btn btn-small', href: u.url, target: '_blank', rel: 'noopener noreferrer' }, t('up.page')))] : []));
}

// ---------------------------------------------------------------- Statistik
let statsLoadedAt = 0;
async function loadStats() {
  const body = $('#statsBody');
  statsLoadedAt = Date.now();
  try {
    S.statsData = await api('GET', '/api/stats');
    renderStats(body, true);
  } catch (e) {
    body.replaceChildren(h('div', { class: 'empty' }, t('st.error', { msg: e.message || e })));
  }
}
// solange der Reiter offen ist, alle 10 s auffrischen
// Die aktive Auswahlliste bleibt beim Aktualisieren im DOM.
setInterval(() => {
  if (S.tab === 'stats' && !document.hidden && Date.now() - statsLoadedAt >= 10_000) loadStats();
}, 2_000);

function monthLabel(key, style = 'long') {
  const [y, m] = key.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString(locale(), style === 'long' ? { month: 'long', year: 'numeric' } : { month: 'short' });
}
function periodLabel(sel) {
  if (sel.kind === 'month') return monthLabel(sel.key);
  if (sel.kind === 'year') return t('st.yearLabel', { year: sel.key });
  return t('st.all');
}
function selectPeriod(sel) {
  S.statsSel = sel;
  if (S.statsData) renderStats($('#statsBody'));
}
/** Tastatur: Enter/Leertaste wie Klick */
const onActivate = (fn) => ({ onclick: fn, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); } } });

function renderStats(body, refresh = false) {
  const s = S.statsData;
  const now = new Date();
  const curMonth = monthKeyOf(now);
  const sel = S.statsSel ?? { kind: 'month', key: curMonth };
  const opts = periodOptions(s.months, now, sel);
  S.statsSel = sel;
  const sum = aggregate(s.months, sel);

  // Zeitraum-Auswahl mit Vor/Zurück
  const select = h('select', { id: 'statsPeriod', onchange: (e) => { const v = valueToSel(e.target.value); if (v) selectPeriod(v); } },
    h('option', { value: 'all' }, t('st.all')),
    h('optgroup', { label: t('st.years') }, opts.years.map((o) => h('option', { value: selToValue(o) }, o.key))),
    h('optgroup', { label: t('st.monthsGroup') }, opts.months.map((o) => h('option', { value: selToValue(o) }, monthLabel(o.key)))));
  select.value = selToValue(sel);
  // Grenzen der Pfeile aus Daten und Diagramm, nicht aus der Auswahlliste (dort steht auch ein gewählter leerer Monat)
  const range = navRange(s.months, sel, now);
  const inRange = (x) => inNavRange(x, range);
  const prev = stepPeriod(sel, -1), next = stepPeriod(sel, 1);
  const bar = h('div', { class: 'stat-toolbar' },
    h('label', { for: 'statsPeriod', class: 'stat-label' }, t('st.period')),
    h('button', { class: 'btn btn-small', type: 'button', 'aria-label': t('st.prev'), title: t('st.prev'), disabled: !inRange(prev), onclick: () => selectPeriod(prev) }, '‹'),
    select,
    h('button', { class: 'btn btn-small', type: 'button', 'aria-label': t('st.next'), title: t('st.next'), disabled: !inRange(next), onclick: () => selectPeriod(next) }, '›'),
    sel.kind === 'month' && sel.key === curMonth ? null
      : h('button', { class: 'btn btn-small btn-ghost', type: 'button', onclick: () => selectPeriod({ kind: 'month', key: curMonth }) }, t('st.thisMonth')));

  const update = (...content) => {
    const focused = document.activeElement?.id === 'statsPeriod';
    if (refresh && focused && body.firstElementChild?.contains(document.activeElement)) {
      // Das Ersetzen der Leiste würde ein geöffnetes natives Menü schließen.
      while (body.childElementCount > 1) body.lastElementChild.remove();
      body.append(...content);
      return;
    }
    body.replaceChildren(bar, ...content);
    if (focused) $('#statsPeriod')?.focus();
  };
  const tile = (label, value, sub) => h('div', { class: 'card stat-tile' },
    h('div', { class: 'stat-label' }, label), h('div', { class: 'stat-value' }, value), sub ? h('div', { class: 'muted stat-sub' }, sub) : null);
  const sinceDate = new Date(s.since).toLocaleDateString(locale(), { dateStyle: 'long' });
  const tiles = h('div', { class: 'stat-tiles' },
    tile(t('st.downloaded'), fmtBytes(sum.bytes), periodLabel(sel)),
    tile(t('st.done'), num(sum.done, 0), periodLabel(sel)),
    tile(t('st.failed'), num(sum.failed, 0), periodLabel(sel)),
    tile(t('st.total'), fmtBytes(s.total.bytes), t('st.sinceShort', { date: sinceDate })));
  const since = h('p', { class: 'muted stat-since' }, t('st.since', { date: sinceDate }));
  if (!s.months.length) {
    update(tiles, h('div', { class: 'empty' }, t('st.empty')), since);
    return;
  }

  // Balken: 12 Monate (siehe chartMonths), auch leere; Klick wählt den Monat
  const byMonth = new Map(s.months.map((m) => [m.month, m]));
  const shown = chartMonths(sel, now).map((k) => ({ month: k, bytes: 0, done: 0, failed: 0, ...byMonth.get(k) }));
  const max = Math.max(...shown.map((m) => m.bytes), 1);
  const tip = h('div', { class: 'stat-tip', role: 'tooltip', hidden: true });
  let chart;
  const show = (barEl, m) => {
    tip.textContent = t('st.barTip', { month: monthLabel(m.month), bytes: fmtBytes(m.bytes), done: num(m.done, 0) });
    tip.hidden = false;
    const r = barEl.getBoundingClientRect(), pr = chart.getBoundingClientRect();
    tip.style.left = `${r.left - pr.left + r.width / 2}px`;
    tip.style.top = `${Math.max(0, r.top - pr.top)}px`;
  };
  const hide = () => { tip.hidden = true; };
  const dim = sel.kind === 'month';
  const cols = shown.map((m, i) => {
    const barEl = h('div', { class: 'stat-bar' + (dim && !inPeriod(m.month, sel) ? ' dim' : '') });
    barEl.style.height = m.bytes ? `max(4px, ${(m.bytes / max) * 100}%)` : '0';
    const short = monthLabel(m.month, 'short') + (i === 0 || m.month.endsWith('-01') ? ` ${m.month.slice(2, 4)}` : '');
    const future = m.month > curMonth;
    return h('div', {
      class: 'stat-col' + (inPeriod(m.month, sel) && dim ? ' sel' : ''), tabindex: future ? null : 0, role: 'button',
      'aria-pressed': String(dim && inPeriod(m.month, sel)), 'aria-label': `${monthLabel(m.month)}: ${fmtBytes(m.bytes)}`,
      onmouseenter: () => show(barEl, m), onfocus: () => show(barEl, m), onmouseleave: hide, onblur: hide,
      ...(future ? {} : onActivate(() => selectPeriod({ kind: 'month', key: m.month }))),
    }, h('div', { class: 'stat-plot' }, barEl), h('div', { class: 'stat-x' }, short));
  });
  chart = h('div', { class: 'stat-chart' },
    h('div', { class: 'stat-grid' }, h('span', { class: 'stat-max' }, fmtBytes(max))),
    h('div', { class: 'stat-cols' }, cols), tip);
  const yearChart = shown[0].month.endsWith('-01') && shown[11].month.endsWith('-12');
  const chartTitle = yearChart ? t('st.chartYear', { year: shown[0].month.slice(0, 4) }) : t('st.chart');
  const chartCard = h('div', { class: 'card stat-card' }, h('h3', {}, chartTitle), chart);

  // Tabelle: Jahre mit Summe, darunter ihre Monate; Klick wählt Jahr bzw. Monat
  const rows = [];
  for (const y of groupByYear(s.months)) {
    const ysel = { kind: 'year', key: y.year };
    rows.push(h('tr', { class: 'stat-year' + (sel.kind === 'year' && sel.key === y.year ? ' sel' : ''), tabindex: 0, ...onActivate(() => selectPeriod(ysel)) },
      h('td', {}, t('st.yearLabel', { year: y.year })), h('td', { class: 'num' }, fmtBytes(y.total.bytes)),
      h('td', { class: 'num' }, num(y.total.done, 0)), h('td', { class: 'num' }, num(y.total.failed, 0))));
    for (const m of y.months) {
      const msel = { kind: 'month', key: m.month };
      rows.push(h('tr', { class: 'stat-month' + (sel.kind === 'month' && sel.key === m.month ? ' sel' : ''), tabindex: 0, ...onActivate(() => selectPeriod(msel)) },
        h('td', {}, monthLabel(m.month)), h('td', { class: 'num' }, fmtBytes(m.bytes)), h('td', { class: 'num' }, num(m.done, 0)), h('td', { class: 'num' }, num(m.failed, 0))));
    }
  }
  const table = h('table', { class: 'stat-table' },
    h('thead', {}, h('tr', {}, h('th', {}, t('st.period')), h('th', { class: 'num' }, t('st.bytes')), h('th', { class: 'num' }, t('st.done')), h('th', { class: 'num' }, t('st.failed')))),
    h('tbody', {}, rows));
  const tableCard = h('div', { class: 'card stat-card' }, h('h3', {}, t('st.months')), h('p', { class: 'muted stat-hint' }, t('st.clickHint')), table);
  update(tiles, chartCard, tableCard, since);
}

// ---------------------------------------------------------------- Einstellungen exportieren / importieren
const TR_SECTIONS = ['servers', 'indexers', 'folders', 'post', 'tools', 'ui', 'stats'];
const trLabel = (s) => t(`set.${s}`);

async function exportSettingsDialog() {
  if (S.dirty) { const ok = await saveConfig(true); if (!ok) return; }
  const boxes = Object.fromEntries(TR_SECTIONS.map((s) => [s, h('input', { type: 'checkbox', checked: true })]));
  const secrets = h('input', { type: 'checkbox', checked: true });
  const encrypt = h('input', { type: 'checkbox', checked: true });
  const pw = h('input', { type: 'password', autocomplete: 'new-password' });
  const pw2 = h('input', { type: 'password', autocomplete: 'new-password' });
  const pwBox = h('div', { class: 'grid' }, field(t('tr.pw'), pw), field(t('tr.pw2'), pw2));
  const pwHint = h('p', { class: 'hint' }, t('tr.pwHint'));
  const plainWarn = h('p', { class: 'testres err' }, t('tr.secretsPlain'));
  const sync = () => { pwBox.hidden = pwHint.hidden = !encrypt.checked; plainWarn.hidden = encrypt.checked || !secrets.checked; };
  encrypt.addEventListener('change', sync); secrets.addEventListener('change', sync); sync();
  const body = [
    h('p', { class: 'lbl' }, t('tr.what')),
    ...TR_SECTIONS.map((s) => h('label', { class: 'check' }, boxes[s], trLabel(s))),
    h('hr'),
    h('label', { class: 'check' }, secrets, t('tr.secrets')),
    h('label', { class: 'check' }, encrypt, t('tr.encrypt')),
    pwBox, pwHint, plainWarn,
  ];
  for (;;) {
    if (!(await dialog({ title: t('tr.export'), body, ok: t('tr.doExport') }))) return;
    const sections = TR_SECTIONS.filter((s) => boxes[s].checked);
    if (!sections.length) { toast(t('tr.none'), 'error'); continue; }
    if (encrypt.checked && [...pw.value].length < 8) { toast(t('tr.pwShort'), 'error'); continue; }
    if (encrypt.checked && pw.value !== pw2.value) { toast(t('tr.pwMismatch'), 'error'); continue; }
    const file = await act('POST', '/api/settings/export', { sections, secrets: secrets.checked, password: encrypt.checked ? pw.value : '' });
    pw.value = pw2.value = '';
    if (!file) return;
    const name = `neobinz-einstellungen-${new Date().toISOString().slice(0, 10)}.json`;
    const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }));
    const a = h('a', { href: url, download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    toast(t('tr.exported', { name }), 'ok', 7000);
    return;
  }
}

function pickFile(accept) {
  return new Promise((resolve) => {
    const inp = h('input', { type: 'file', accept, hidden: true });
    inp.addEventListener('change', () => { resolve(inp.files?.[0] ?? null); inp.remove(); });
    document.body.append(inp);
    inp.click();
  });
}

async function importSettingsDialog() {
  if (S.dirty) { const ok = await saveConfig(true); if (!ok) return; }
  const f = await pickFile('.json,application/json');
  if (!f) return;
  let file;
  try { file = JSON.parse(await f.text()); } catch { toast(t('tr.badFile'), 'error'); return; }
  let password = '';
  let p = await act('POST', '/api/settings/import-preview', { file });
  if (!p) return;
  while (p.needPassword) {
    const pw = h('input', { type: 'password', autocomplete: 'off' });
    const ok = await dialog({ title: t('tr.importTitle'), body: [h('p', {}, t('tr.encrypted')), field(t('tr.pwEnter'), pw, 'wide')], ok: t('tr.next') });
    if (!ok) return;
    password = pw.value;
    try { p = await api('POST', '/api/settings/import-preview', { file, password }); }
    catch (e) { toast(e.message, 'error'); p = { needPassword: true }; }
  }
  const boxes = Object.fromEntries(p.sections.map((s) => [s, h('input', { type: 'checkbox', checked: true })]));
  const date = p.exportedAt ? new Date(p.exportedAt).toLocaleString(locale()) : '?';
  const body = [
    h('p', { class: 'hint' }, t('tr.from', { app: p.app || '?', date }) + (p.counts ? ` – ${t('tr.counts', p.counts)}` : '')),
    h('p', { class: 'lbl' }, t('tr.choose')),
    ...p.sections.map((s) => h('label', { class: 'check' }, boxes[s], trLabel(s))),
    p.secrets ? null : h('p', { class: 'hint' }, t('tr.noSecrets')),
    h('p', { class: 'hint' }, t('tr.importHint')),
    p.warnings?.length ? h('div', { class: 'testres err' }, h('p', {}, t('tr.warnTitle')), h('ul', {}, ...p.warnings.map((w) => h('li', { class: 'mono' }, w)))) : null,
  ];
  for (;;) {
    if (!(await dialog({ title: t('tr.importTitle'), body, ok: t('tr.doImport') }))) return;
    const sections = p.sections.filter((s) => boxes[s].checked);
    if (!sections.length) { toast(t('tr.none'), 'error'); continue; }
    const r = await act('POST', '/api/settings/import', { file, password, sections });
    if (!r) return;
    if (r.config?.servers) {
      S.config = r.config; S.draft = clone(r.config); markDirty(false);
      setLang(S.config.ui?.language); nbTheme.set(S.config.ui?.theme); applyLanguage(true);
    }
    renderSettings(true);
    toast([t('tr.imported'), ...(r.notes || [])].join('\n'), 'ok', 12_000);
    return;
  }
}

function validateDraft() {
  const d = S.draft;
  const problems = [];
  const mark = (el) => el && el.classList.add('invalid');
  const inputs = document.querySelectorAll('#settingsBody .server');
  d.servers.forEach((s, i) => {
    const box = inputs[i];
    const label = s.name || s.host || `#${i + 1}`;
    const f = (n) => box?.querySelectorAll('input')[n];
    // Reihenfolge: enabled(0), name(1), host(2), port(3), ssl(4), user(5), pass(6), conns(7), cert(8)
    if (s.enabled && !String(s.host || '').trim()) { problems.push(`${label}: ${t('val.host')}`); mark(f(2)); }
    if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) { problems.push(`${label}: ${t('val.port')}`); mark(f(3)); }
    if (!Number.isInteger(s.connections) || s.connections < 1 || s.connections > 100) { problems.push(`${label}: ${t('val.conns')}`); mark(f(7)); }
  });
  if (!Number.isInteger(d.ui.port) || d.ui.port < 1 || d.ui.port > 65535) problems.push(`${t('ui.port')}: ${t('val.port')}`);
  if (!Number.isFinite(d.minFreeSpaceMB) || d.minFreeSpaceMB < 0) problems.push(`${t('dir.minFree')}: ${t('val.number')}`);
  return problems;
}

async function saveConfig(silent) {
  if (!S.draft) return false;
  const problems = validateDraft();
  if (problems.length) { toast(problems.join('\n'), 'error'); return false; }
  const btn = $('#saveBtn'); btn.disabled = true;
  try {
    const out = { ...S.draft };
    for (const s of out.servers) { s.host = String(s.host).trim(); s.name = String(s.name || '').trim() || s.host; }
    const r = await api('PUT', '/api/config', out);
    S.config = r && r.servers ? r : out;
    S.draft = clone(S.config);
    markDirty(false);
    setLang(S.config.ui?.language); nbTheme.set(S.config.ui?.theme);
    applyLanguage(true);
    if (!silent) toast(t('settings.saved'), 'ok');
    return true;
  } catch (e) { toast(`${t('settings.saveFail')}: ${e.message}`, 'error'); return false; }
  finally { btn.disabled = false; }
}
$('#saveBtn').addEventListener('click', () => saveConfig(false));
window.addEventListener('beforeunload', (ev) => { if (S.dirty) { ev.preventDefault(); ev.returnValue = ''; } });

async function loadConfig() {
  const c = await act('GET', '/api/config');
  if (c && c.servers) {
    S.config = c;
    if (!S.dirty) { S.draft = clone(c); }
    setLang(c.ui?.language);
    nbTheme.set(S.dirty ? S.draft.ui.theme : c.ui?.theme);
    applyLanguage(true);
  }
  const mcp = await act('GET', '/api/integration/mcp');
  if (mcp) { S.mcp = mcp; if (S.tab === 'settings') renderSettings(true); }
}

// ---------------------------------------------------------------- Sprache anwenden
// Umschalter in der Kopfzeile: wechselt sofort und speichert nur das Design, offene Änderungen in den Einstellungen bleiben offen
const nbTheme = window.nbTheme;
/** App-Fenster: Die Titelleiste folgt dem Browserprofil (= prefers-color-scheme) und wechselt erst beim nächsten Öffnen. */
const titleBarDiffers = (theme) => new URLSearchParams(location.search).get('app') === '1' && matchMedia('(prefers-color-scheme: dark)').matches !== (theme === 'dark');
function renderThemeBtn() {
  const b = $('#themeBtn');
  const label = t(nbTheme.current() === 'dark' ? 'app.toLight' : 'app.toDark');
  b.title = label; b.setAttribute('aria-label', label);
}
document.addEventListener('nb-theme', renderThemeBtn);
$('#themeBtn').addEventListener('click', async () => {
  const theme = nbTheme.current() === 'dark' ? 'light' : 'dark';
  nbTheme.set(theme);
  for (const c of [S.config, S.draft]) if (c?.ui) c.ui.theme = theme;
  const sel = $('#themeSel'); if (sel) sel.value = theme;
  if (await act('PUT', '/api/config', { ui: { theme } }) && titleBarDiffers(theme)) toast(t('ui.themeBar'));
});

function applyLanguage(rebuild) {
  document.documentElement.lang = getLang();
  renderThemeBtn();
  applyStatic(document);
  $('#dlgCancel').textContent = t('dlg.cancel');
  if (rebuild) {
    jobEntries.clear(); $('#queueList').replaceChildren();
    histEntries.clear(); $('#historyList').replaceChildren();
    limitBuilt = '';
    renderAll();
    renderLogAll();
    if (S.tab === 'settings') renderSettings(true);
  }
}

// ---------------------------------------------------------------- Live-Updates
// Hinweise zu Servern (z.B. Passwort fehlt, Anmeldung fehlgeschlagen)
function renderServerNotices() {
  const box = $('#serverNotices');
  if (!box) return;
  const list = (S.state?.servers || []).filter((s) => s.enabled && s.lastError);
  const blocked = (S.state?.queue || []).filter((j) => j.spaceBlocked);
  const key = JSON.stringify([list.map((s) => [s.id, s.lastError]), blocked.map((j) => [j.id, j.spaceNote])]);
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.replaceChildren(...list.map((s) => h('div', { class: 'notice' },
    h('span', {}, `${s.name}: ${s.lastError}`),
    h('button', { class: 'btn btn-small', type: 'button', onclick: () => setTab('settings') }, t('tab.settings')))),
    ...blocked.map((j) => h('div', { class: 'notice' },
      h('span', {}, `„${j.name}“: ${j.spaceNote}`),
      h('button', { class: 'btn btn-small', type: 'button', onclick: () => setTab('settings') }, t('tab.settings')))));
}
// Suchen zu NZB-Links (nzblnk:)
const linkEntries = new Map();
function linkCard() {
  const title = h('strong', { class: 'job-name' });
  const status = h('p', { class: 'ls-status' });
  const bar = h('div', { class: 'bar' });
  const progress = h('div', { class: 'progress' }, bar);
  const sources = h('ul', { class: 'hint ls-sources' });
  const buttons = h('div', { class: 'inline' });
  const el = h('div', { class: 'card linksearch' }, h('div', { class: 'ls-head' }, title, buttons), status, progress, sources);
  let key = '';
  return { el, update(l) {
    const busy = l.status === 'searching';
    setText(title, l.title);
    setText(status, busy ? l.step : l.status === 'done' ? t('nl.done', { src: l.message }) : l.message);
    el.classList.toggle('err', l.status === 'failed');
    el.classList.toggle('ok', l.status === 'done');
    progress.hidden = !busy;
    progress.classList.toggle('indeterminate', l.percent == null);
    bar.style.width = `${l.percent ?? 0}%`;
    const k = JSON.stringify([l.status, l.sources, getLang()]);
    if (k === key) return;
    key = k;
    sources.hidden = !l.sources.length;
    sources.replaceChildren(...l.sources.map((s) => h('li', {}, `${s.name}: ${s.text}`)));
    const b = (label, fn) => h('button', { class: 'btn btn-small', type: 'button', onclick: fn }, label);
    const del = () => act('DELETE', `/api/nzblnk/${l.id}`);
    buttons.replaceChildren(...(busy ? [b(t('nl.cancel'), del)]
      : l.status === 'failed' ? [b(t('nl.retry'), () => act('POST', `/api/nzblnk/${l.id}/retry`)), b(t('nl.dismiss'), del)]
        : [b(t('nl.dismiss'), del)]));
  } };
}
function onLinks(links) {
  if (!Array.isArray(links)) return;
  // Ergebnis auch melden, wenn gerade ein anderer Reiter offen ist
  for (const l of links) {
    const old = S.links.find((x) => x.id === l.id);
    if (old?.status !== 'searching' || l.status === 'searching' || S.tab === 'downloads') continue;
    if (l.status === 'done') toast(`${l.title}: ${t('nl.done', { src: l.message })}`, 'ok');
    else toast(`${l.title}: ${l.message}`, 'error');
  }
  S.links = links;
  renderLinks();
}
function renderLinks() { syncList($('#linkSearches'), linkEntries, S.links, (l) => l.id, linkCard); }
async function loadLinks() { onLinks((await act('GET', '/api/nzblnk'))?.links); }

function renderAll() {
  renderLinks();
  renderServerNotices();
  renderUpdate();
  renderSearch();
  renderTopbar();
  renderQueue();
  renderHistory();
  renderWelcome();
  updateToolStatus();
}
function onState(st) {
  if (!st || typeof st !== 'object') return;
  // nach einem Update läuft eine andere Version: passende Oberfläche laden
  if (S.state?.version && st.version && st.version !== S.state.version && !S.dirty) { location.reload(); return; }
  S.state = st;
  renderAll();
}
function setConnected(v) {
  if (S.connected === v) return;
  S.connected = v;
  const b = $('#banner');
  b.hidden = v;
  b.textContent = v ? '' : t('conn.lost');
}
let es = null, retryTimer = null;
function connectEvents() {
  if (S.quitting) return;
  if (es) es.close();
  es = new EventSource(new URLSearchParams(location.search).get('app') === '1' ? '/api/events?app=1' : '/api/events');
  es.addEventListener('open', () => { const was = S.connected; setConnected(true); loadLinks(); loadUpdate(); if (!was && S.state) { loadLog(); loadConfig(); } });
  es.addEventListener('nzblnk', (ev) => { try { onLinks(JSON.parse(ev.data).links); } catch { /* ignorieren */ } });
  es.addEventListener('update', (ev) => { try { onUpdate(JSON.parse(ev.data)); } catch { /* ignorieren */ } });
  es.addEventListener('state', (ev) => { try { onState(JSON.parse(ev.data)); setConnected(true); } catch { /* ignorieren */ } });
  // NeoBinz wird beendet (z. B. Update): App-Fenster schließen; ein normaler Tab bleibt offen und verbindet sich neu
  es.addEventListener('bye', () => { es.close(); setConnected(false); setTimeout(() => window.close(), 300); clearTimeout(retryTimer); retryTimer = setTimeout(connectEvents, 3000); });
  es.addEventListener('focus', () => { try { window.focus(); } catch { /* egal */ } });
  es.addEventListener('log', (ev) => { try { pushLog(JSON.parse(ev.data)); } catch { /* ignorieren */ } });
  es.addEventListener('error', () => {
    setConnected(false);
    if (es && es.readyState === EventSource.CLOSED) { clearTimeout(retryTimer); retryTimer = setTimeout(connectEvents, 3000); }
  });
}

// ---------------------------------------------------------------- Start
async function init() {
  setLang(navigator.language?.startsWith('en') ? 'en' : 'de');
  applyLanguage(false);
  S.connected = true; // erst bei Fehler Banner zeigen
  const st = await act('GET', '/api/state');
  if (st) onState(st); else setConnected(false);
  await loadConfig();
  await loadLog();
  connectEvents();
  renderAll();
}
window.addEventListener('error', (ev) => { console.error(ev.error || ev.message); });
window.addEventListener('unhandledrejection', (ev) => { console.error(ev.reason); });
init().catch((e) => { console.error(e); toast(String(e.message || e), 'error'); });
