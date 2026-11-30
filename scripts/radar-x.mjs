#!/usr/bin/env node
// radar-x.mjs — RADAR SOCIAL su X: raccolta in sola lettura con Apify, giudizio con Grok.
// 30/11/2026 — ordine di Gianluca («ok radar»): si costruisce Apify+Grok come proposto.
// REGOLE FERME: sola lettura (nessun post, nessun like, nessuna risposta, nessun follow), tetto di
// spesa controllato PRIMA e DOPO, output in radar/ e niente testi che non siano fatti e link.
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.env.RADAR_OUT || '/tmp/radar';
const APIFY = process.env.APIFY_TOKEN || '';
const XAI = process.env.XAI_API_KEY || '';
const TETTO_MESE = Number(process.env.RADAR_TETTO_USD_MESE || 3);      // tetto deciso da Gianluca
const MAX_POST = Number(process.env.RADAR_MAX_POST || 24);
const MODELLO = process.env.RADAR_MODELLO || 'grok-4.20-0309-non-reasoning';
// 30/11/2026 — «ok parole radar» (ordine di Gianluca): frasi da COMPRATORE e città,
// non parole da addetti ai lavori. Le ricerche generiche portavano cronaca giudiziaria.
const CERCA = ['cerco casa all\'asta Milano', 'vendo casa all\'asta Roma', 'asta casa Torino',
  'comprare casa all\'asta Napoli', 'casa all\'asta Firenze', 'investire aste immobiliari Lombardia'];
const OGGI = new Date().toISOString().slice(0, 10);

if (!APIFY || !XAI) { console.error('radar: APIFY_TOKEN o XAI_API_KEY mancante'); process.exit(1); }
fs.mkdirSync(OUT, { recursive: true });

const spesaFile = path.join(OUT, '_spesa.json');
let spesa = { ciclo: OGGI.slice(0, 7), apify: 0, grok: 0 };
try { spesa = JSON.parse(fs.readFileSync(spesaFile, 'utf8')); } catch {}
if (spesa.ciclo !== OGGI.slice(0, 7)) spesa = { ciclo: OGGI.slice(0, 7), apify: 0, grok: 0 };
const speso = +(spesa.apify + spesa.grok).toFixed(4);
if (speso >= TETTO_MESE) {
  console.log(JSON.stringify({ ok: true, fermato: true, motivo: `tetto mensile raggiunto (${speso} $ su ${TETTO_MESE} $)` }));
  fs.writeFileSync(path.join(OUT, 'radar-stato.json'), JSON.stringify({ oggi: OGGI, fermato: true, speso, tetto: TETTO_MESE }, null, 2));
  process.exit(0);
}

// 1) RACCOLTA — Apify, un solo run sincrono, sola lettura
const perCerca = Math.max(4, Math.round(MAX_POST / CERCA.length));
let post = [];
let costoApify = 0;
let costoApifyStimato = false;
let runId = null;
// il costo del run si misura come DIFFERENZA dell'uso mensile dell'account prima/dopo:
// l'endpoint run-sync non restituisce i metadati del run, e leggere «l'ultimo run» sbaglia bersaglio.
const t0 = Date.now();
async function usoMese() {
  try {
    const r = await fetch('https://api.apify.com/v2/users/me/usage/monthly', { headers: { 'Authorization': 'Bearer ' + APIFY } });
    const d = await r.json();
    return Number(((d.data || {}).totalUsageCreditsUsdAfterVolumeDiscount) || 0);
  } catch { return null; }
}
const usoPrima = await usoMese();
try {
  const u = `https://api.apify.com/v2/acts/apidojo~tweet-scraper/run-sync-get-dataset-items?maxItems=${perCerca * CERCA.length}&timeout=300`;
  const r = await fetch(u, {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + APIFY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ searchTerms: CERCA, maxItems: perCerca * CERCA.length, sort: 'Latest', tweetLanguage: 'it' })
  });
  const j = await r.json();
  if (!Array.isArray(j)) throw new Error('apify: risposta non lista ' + JSON.stringify(j).slice(0, 200));
  // costo del NOSTRO run: il run compare subito nella lista ma il suo usageTotalUsd viene
  // calcolato qualche secondo DOPO la fine, quindi si rilegge fino a 3 volte con 5 s di attesa.
  // Se resta 0 si stima dal numero di post (misurato 0,0044 $ per 10 post) e si dichiara «stimato».
  for (let giro = 0; giro < 3 && !costoApify; giro++) {
    if (giro) await new Promise(r => setTimeout(r, 5000));
    try {
      const lr = await fetch('https://api.apify.com/v2/actor-runs?limit=5&desc=true', { headers: { 'Authorization': 'Bearer ' + APIFY } });
      const l = await lr.json();
      for (const r of ((l.data || {}).items || [])) {
        const st = Date.parse(r.startedAt || r.createdAt || 0);
        if (st >= t0 - 5000) { runId = runId || r.id; costoApify = Number(r.usageTotalUsd || 0) || 0; break; }
      }
    } catch {}
  }
  if (!costoApify) {
    const usoDopo = await usoMese();
    if (usoPrima != null && usoDopo != null) costoApify = Math.max(0, +(usoDopo - usoPrima).toFixed(4));
  }
  costoApifyStimato = !costoApify;
  if (!costoApify) costoApify = +(j.length * 0.00044).toFixed(4);   // stima dichiarata
  const visti = new Set();
  post = j.filter(x => {
    const k = String(x.id || x.url || '');
    if (!k || visti.has(k)) return false;
    visti.add(k); return true;
  }).slice(0, MAX_POST).map(x => ({
    autore: '@' + String((x.author && (x.author.userName || x.author.username)) || 'sconosciuto'),
    testo: String(x.text || '').replace(/\s+/g, ' ').slice(0, 240),
    link: x.url || (x.id ? `https://x.com/i/web/status/${x.id}` : ''),
    quando: x.createdAt || null,
    like: x.likeCount ?? null,
    cerca: x.searchTerm || null
  }));
} catch (e) {
  console.error('radar: raccolta fallita —', String(e.message).slice(0, 200));
}

// 2) GIUDIZIO — Grok senza ricerca live (solo lettura dei post già raccolti: costa pochi centesimi)
let giudizi = [];
let costoGrok = 0;
if (post.length) {
  const elenco = post.map((p, i) => `${i + 1}. ${p.autore}: ${p.testo}`).join('\n');
  const input = `Sei il radar di CAReAuctions (consulenza di parte per chi compra case all'asta giudiziaria in Italia; NON mediazione, nessuna provvigione).
Qui sotto ci sono ${post.length} post pubblici su X delle ultime 24 ore. Per OGNI post dammi UNA riga sola, formato esatto:
<n>. <sì|no> — <perché in massimo 10 parole, in italiano>
Regole: "sì" solo se il post mostra una persona o un'impresa che sta comprando/valutando una casa all'asta, o un professionista che ne parla ai clienti. "no" per cronaca, politica, spam, aste di altri Paesi, annunci generici. Nessun commento fuori dalle righe.
POST:
${elenco}`;
  try {
    const r = await fetch('https://api.x.ai/v1/responses', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + XAI, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODELLO, input, max_output_tokens: 900 })
    });
    const d = await r.json();
    if (d.error) throw new Error(String(d.error).slice(0, 160));
    let testo = '';
    for (const o of (d.output || [])) for (const c of (o.content || [])) if (c.type === 'output_text' || c.type === 'text') testo += String(c.text || '');
    const u = d.usage || {};
    costoGrok = +(((u.cost_in_usd_ticks || 0) / 1e9)).toFixed(4);
    giudizi = testo.split('\n').map(r => r.trim()).filter(r => /^\d+\./.test(r));
  } catch (e) {
    console.error('radar: giudizio fallito —', String(e.message).slice(0, 200));
  }
}

// 3) USCITA
const mappa = new Map();
for (const g of giudizi) {
  const m = /^(\d+)\.\s*(sì|si|no)\s*[—-]?\s*(.*)$/i.exec(g);
  if (m) mappa.set(Number(m[1]), { occasione: /^s/i.test(m[2]), perche: m[3].trim() });
}
const righe = post.map((p, i) => ({ ...p, ...(mappa.get(i + 1) || { occasione: null, perche: 'non giudicato' }) }));
const dati = {
  generato: new Date().toISOString(), fonte: 'X (Apify) + giudizio Grok', modello: MODELLO,
  solaLettura: true, cercato: CERCA, post: righe.length,
  occasioni: righe.filter(p => p.occasione === true).length,
  costo: { apify: +costoApify.toFixed(4), apifyStimato: costoApifyStimato, grok: +costoGrok.toFixed(4) }, runApify: runId,
  post_: righe
};
fs.writeFileSync(path.join(OUT, `x-${OGGI}.json`), JSON.stringify(dati, null, 2));

const md = [];
md.push(`# Radar X — ${OGGI}`);
md.push(`> sola lettura · ${righe.length} post · ${dati.occasioni} occasioni · costo ${(costoApify + costoGrok).toFixed(3)} $ (Apify ${costoApify.toFixed(3)} + Grok ${costoGrok.toFixed(3)})`);
md.push('');
for (const p of righe.slice(0, 12)) {
  md.push(`- **${p.autore}** · ${p.occasione === true ? '**occasione**' : p.occasione === false ? 'no' : '?'} · ${p.perche}`);
  md.push(`  ${p.testo.slice(0, 150)}`);
  md.push(`  ${p.link}`);
}
fs.writeFileSync(path.join(OUT, 'ULTIMO.md'), md.join('\n') + '\n');

spesa.apify = +(spesa.apify + costoApify).toFixed(4);
spesa.grok = +(spesa.grok + costoGrok).toFixed(4);
fs.writeFileSync(spesaFile, JSON.stringify(spesa, null, 2));
fs.writeFileSync(path.join(OUT, 'radar-stato.json'), JSON.stringify({
  oggi: OGGI, post: righe.length, occasioni: dati.occasioni,
  costoGiorno: +(costoApify + costoGrok).toFixed(4), spesoMese: +(spesa.apify + spesa.grok).toFixed(4), tettoMese: TETTO_MESE
}, null, 2));
console.log(JSON.stringify({ ok: true, post: righe.length, occasioni: dati.occasioni, costoApify, costoGrok, spesoMese: +(spesa.apify + spesa.grok).toFixed(4), tetto: TETTO_MESE }));
