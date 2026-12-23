#!/usr/bin/env node
/* Anyta — dizionari delle 91 lingue (LINGUE91 di careauctions.co) da en.json.
 * Fonte: https://anytaofficial.co/i18n/en.json (e it.json per l'italiano).
 * Traduzione: worker icare-ai, azione `traduci` (Workers AI m2m100, costo zero), da en.
 * Output: anyta/i18n/<code>.json + anyta/i18n/languages.json + _meta.json.
 * Regole: locale/slugs intatti; brand, URL, placeholder, HTML e «AI» protetti;
 * l'italiano esistente viene usato così com'è, con «intelligenza artificiale» → «AI».
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const WORKER = process.env.TRADUTTORE_URL || 'https://icare-ai.misty-mode-1cbc.workers.dev';
const KEY = process.env.REGIA_KEY || '';
const BASE = process.env.ANYTA_BASE || 'https://anytaofficial.co';
const OUT = process.env.ANYTA_OUT || 'anyta/i18n';
const ONLY = String(process.env.ONLY || '').split(',').map(s => s.trim()).filter(Boolean);
const FORZA = /^(1|true|si|sì)$/i.test(String(process.env.FORZA || ''));
const BATCH = Math.min(40, Number(process.env.BATCH) || 25);
const CONC = Math.max(1, Math.min(8, Number(process.env.CONCORRENZA) || 3));
const MAX_MS = (Number(process.env.MAX_MINUTES) || 240) * 60000;

const CODES = ['af','am','ar','az-Latn','az','bg','bn','bs','ca-ES','ca','cs','cy','da','de','el','en-GB','en','es-419','es-ES','es','et','eu','fa','fi','fil','fr','ga','gl','gu','ha','he','hi','hr','hu','hy','id','ig','is','it','ja','ka','kk','km','kn','ko','lo','lt','lv','mg','mk','ml','mn','mr','ms','mt','my','nb','ne','nl','no','pa','pl','ps','pt-PT','pt','ro','ru','si','sk','sl','so','sq','sr-Latn','sr','sv','sw','ta','te','th','tl','tr','uk','ur','uz-Latn','uz','vi','yo','zh-CN','zh-TW','zh','zu'];
// m2m100 preferisce i codici base (come scripts/traduzioni.js)
const LING = { 'zh-CN':'zh','zh-TW':'zh','zh-Hans':'zh','zh-Hant':'zh','pt-PT':'pt','es-419':'es','es-419':'es','es-ES':'es','ca-ES':'ca','az-Latn':'az','sr-Latn':'sr','uz-Latn':'uz','fil':'tl','nb':'no','no':'no','en-US':'en','en-GB':'en','he':'he','yi':'yi' };
const RTL = new Set(['ar','fa','he','ps','ur','yi']);

const RE = /^[A-Za-zÀ-ÿ]{1,}$/;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function code(l) { return LING[l] || l; }
function hash(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

const PHRASES = [
  'PUNTO LUCE S.R.L.S.','CAReAuctions™ TV','CAReAuctions™','CAReAuctions','CARe','iDream','ArtistAI',
  'iCAReWall','iCARe','iHouse','iShop','CAReIndex','CAReOS','PVP','iDati','Anyta','La Redazione',
  'La casa è adesso','careauctions.co','anytaofficial.co','Instagram','TikTok','YouTube','LinkedIn',
  'Facebook','WhatsApp','Telegram','Vimeo','Threads','Spotify','IT','EN','AI','™'
];
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PHRASE_RE = PHRASES.slice().sort((a,b)=>b.length-a.length).map(esc).join('|');
const PROT = '(?:' + PHRASE_RE + ')';
const SEG_RE = new RegExp(
  '(https?:\\/\\/[^\\s"\'<>]+' +
  '|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}' +
  '|(?<![A-Za-z0-9.-])[A-Za-z0-9-]+\\.(?:co|com|it|net|org|tv)(?![A-Za-z0-9])' +
  '|\\{\\{[^{}]+\\}\\}|\\{[^{}]+\\}|<[^>]+>|%[sd]|%|\\+|−|™' +
  '|(?<![A-Za-z0-9])(?:' + PHRASE_RE + ')(?![A-Za-z0-9]))', 'g');

function aggiungi(out, t) {
  if (!t) return;
  const lead = (t.match(/^[^\p{L}\p{N}]*/u) || [''])[0];
  const trail = (t.match(/[^\p{L}\p{N}]*$/u) || [''])[0];
  if (lead.length + trail.length >= t.length) { out.push({ t, prot: true }); return; }
  if (lead) out.push({ t: lead, prot: true });
  const core = t.slice(lead.length, t.length - trail.length);
  if (core) out.push({ t: core, prot: false });
  if (trail) out.push({ t: trail, prot: true });
}
function segments(s) {
  const out = []; let last = 0; let m; SEG_RE.lastIndex = 0;
  while ((m = SEG_RE.exec(s))) {
    if (m.index > last) aggiungi(out, s.slice(last, m.index));
    out.push({ t: m[0], prot: true });
    last = m.index + m[0].length;
  }
  if (last < s.length) aggiungi(out, s.slice(last));
  return out;
}
function* leaves(v, p = '') {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const k of Object.keys(v)) yield* leaves(v[k], p ? p + '.' + k : k);
  } else if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) yield* leaves(v[i], p + '[' + i + ']');
  } else yield [p, v];
}
// Raccoglie i frammenti traducibili (dedupe per stringa) e ricorda la struttura.
function piani(dict) {
  const jobs = new Map(); const piano = new Map();
  for (const [p, v] of leaves(dict)) {
    if (typeof v !== 'string' || !v) continue;
    if (p === 'locale' || p.startsWith('slugs.')) continue;
    const segs = segments(v);
    const ids = [];
    for (const s of segs) {
      if (s.prot) { ids.push({ prot: true, t: s.t }); continue; }
      const core = s.t.trim();
      if (!core || !/[A-Za-zÀ-ÿ]/.test(core)) { ids.push({ prot: true, t: s.t }); continue; }
      if (!jobs.has(core)) jobs.set(core, { id: jobs.size, core });
      ids.push({ prot: false, id: jobs.get(core).id, lead: /^\s/.test(s.t) ? ' ' : '', trail: /\s$/.test(s.t) ? ' ' : '' });
    }
    piano.set(p, ids);
  }
  return { jobs: [...jobs.values()], piano };
}
async function traduci(testi, target) {
  const out = [];
  for (let i = 0; i < testi.length; i += BATCH) {
    const chunk = testi.slice(i, i + BATCH);
    let lastErr = '';
    for (let t = 0; t < 3; t++) {
      try {
        const r = await fetch(WORKER, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'CARe-Anyta-i18n/1.0' }, body: JSON.stringify({ azione: 'traduci', chiave: KEY, testi: chunk, da: 'en', a: code(target) }) });
        const j = await r.json();
        if (j && j.ok && Array.isArray(j.traduzioni)) { out.push(...j.traduzioni); lastErr = ''; break; }
        lastErr = (j && j.errore) || ('HTTP ' + r.status);
      } catch (e) { lastErr = e.message; }
      await sleep(900 * (t + 1));
    }
    if (lastErr) throw new Error('worker non disponibile per ' + target + ': ' + lastErr);
    await sleep(60);
  }
  return out;
}
function applica(dict, piano, jobs, trad) {
  const out = JSON.parse(JSON.stringify(dict));
  for (const [p, ids] of piano) {
    let val = '';
    for (const id of ids) {
      if (id.prot) val += id.t;
      else {
        const tr = String(trad[id.id] || '').trim();
        val += (id.lead || '') + (tr || jobs[id.id].core) + (id.trail || '');
      }
    }
    val = val.replace(/[ \t]{2,}/g, ' ').replace(/\s+([.,;:])/g, '$1').replace(/\.{2,}/g, '.');
    // scrive nel punto del percorso
    const parts = p.split('.'); let cur = out;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts[i].replace(/\[(\d+)\]$/, ''); const idx = parts[i].match(/\[(\d+)\]$/);
      cur = idx ? cur[key][Number(idx[1])] : cur[key];
    }
    const lastKey = parts[parts.length - 1].replace(/\[(\d+)\]$/, ''); const idx2 = parts[parts.length - 1].match(/\[(\d+)\]$/);
    if (idx2) cur[lastKey][Number(idx2[1])] = val; else cur[lastKey] = val;
  }
  return out;
}
async function main() {
  if (!KEY) { console.error('REGIA_KEY mancante'); process.exit(2); }
  const t0 = Date.now();
  const en = await (await fetch(BASE + '/i18n/en.json?ts=' + Date.now(), { headers: { 'User-Agent': 'CARe-Anyta-i18n/1.0' } })).json();
  const itRaw = await (await fetch(BASE + '/i18n/it.json?ts=' + Date.now(), { headers: { 'User-Agent': 'CARe-Anyta-i18n/1.0' } })).json();
  if (!en || !en.ui || !en.home) throw new Error('en.json non valido');
  if (!itRaw || !itRaw.ui || !itRaw.home) throw new Error('it.json non valido');
  const it = JSON.parse(JSON.stringify(itRaw));
  const fixAI = s => typeof s === 'string' ? s.replace(/intelligenza artificiale/gi, 'AI') : s;
  for (const [p, v] of leaves(it)) { if (typeof v === 'string' && p !== 'locale' && !p.startsWith('slugs.')) { const parts = p.split('.'); let cur = it; for (let i = 0; i < parts.length - 1; i++) cur = cur[parts[i]]; cur[parts[parts.length - 1]] = fixAI(v); } }
  const srcHash = hash(JSON.stringify(en)) + '-' + hash(JSON.stringify(itRaw));
  fs.mkdirSync(OUT, { recursive: true });
  const meta = (() => { try { return JSON.parse(fs.readFileSync(path.join(OUT, '_meta.json'), 'utf8')); } catch { return null; } })();
  const tutto = !ONLY.length;
  if (!FORZA && tutto && meta && meta.sourceHash === srcHash) {
    const ok = CODES.every(c => fs.existsSync(path.join(OUT, c + '.json')));
    if (ok) { console.log('sorgente invariata e dizionari presenti: nulla da fare'); return; }
  }
  let targets = CODES.slice();
  if (ONLY.length) targets = targets.filter(c => ONLY.includes(c));
  // en / en-GB / it già disponibili
  const en2 = JSON.parse(JSON.stringify(en)); en2.locale = 'en_GB';
  for (const c of targets) {
    if (c === 'en' || c === 'en-GB') { fs.writeFileSync(path.join(OUT, c + '.json'), JSON.stringify(en2, null, 2)); console.log(c, 'base en'); continue; }
    if (c === 'it') { fs.writeFileSync(path.join(OUT, c + '.json'), JSON.stringify(it, null, 2)); console.log('it', 'base it (AI)'); continue; }
  }
  // gruppi per lingua base: una traduzione per base (es-ES/es-419 usano es, ecc.)
  const groups = new Map();
  for (const c of targets) {
    if (c === 'en' || c === 'en-GB' || c === 'it') continue;
    const b = code(c);
    if (!groups.has(b)) groups.set(b, []);
    groups.get(b).push(c);
  }
  console.log('lingue da tradurre:', [...groups.values()].flat().length, '· basi:', groups.size);
  const keys = [...groups.keys()];
  let i = 0; let errori = 0; let fatte = 0;
  async function worker() {
    while (i < keys.length) {
      const b = keys[i++];
      const tgt = groups.get(b);
      if (Date.now() - t0 > MAX_MS) { console.log('tempo esaurito'); return; }
      try {
        const { jobs, piano } = piani(en);
        const testi = jobs.map(j => j.core);
        const trad = testi.length ? await traduci(testi, b) : [];
        const base = applica(en, piano, jobs, trad);
        base.locale = b;
        for (const c of tgt) {
          const d = JSON.parse(JSON.stringify(base)); d.locale = c; d.slugs = JSON.parse(JSON.stringify(en.slugs || {}));
          fs.writeFileSync(path.join(OUT, c + '.json'), JSON.stringify(d, null, 2));
          console.log(c, 'ok', b, 'fragmenti', testi.length);
        }
        fatte += tgt.length;
      } catch (e) {
        errori++;
        console.error('ERRORE ' + tgt.join(',') + ': ' + e.message);
      }
    }
  }
  await Promise.all(Array.from({ length: CONC }, () => worker()));
  if (errori) { console.error('errori:', errori); process.exitCode = 1; }
  // languages.json (solo se completo o se ci sono tutti i file)
  const filesOk = CODES.every(c => fs.existsSync(path.join(OUT, c + '.json')));
  if (filesOk) {
    const names = {};
    for (const c of CODES) {
      let n = c;
      try { n = new Intl.DisplayNames([c], { type: 'language' }).of(c) || c; n = n.charAt(0).toUpperCase() + n.slice(1); } catch {}
      names[c] = n;
    }
    const order = ['en','it', ...CODES.filter(c => c !== 'en' && c !== 'it')];
    const list = order.map(c => ({ code: c, name: names[c], dir: RTL.has(c) ? 'rtl' : 'ltr' }));
    fs.writeFileSync(path.join(OUT, 'languages.json'), JSON.stringify(list, null, 2));
    fs.writeFileSync(path.join(OUT, '_meta.json'), JSON.stringify({ sourceHash: srcHash, generato: new Date().toISOString(), lingue: CODES.length, nota: 'Generato da scripts/anyta-i18n.mjs via worker icare-ai (m2m100). it da it.json con intelligenza artificiale -> AI.' }, null, 2));
    console.log('languages.json:', list.length, 'lingue · meta aggiornata');
  } else {
    console.log('languages.json non scritto: mancano dizionari');
  }
  console.log('fatto', fatte, 'lingue · errori', errori);
}
main().catch(e => { console.error('FATALE', e); process.exit(1); });
