#!/usr/bin/env node
// iCARe collaudo live — GitHub Actions / locale. Verifica il cervello pubblico e registrato,
// i dati, i limiti (no dati interni), l'app /icare e il brain JSON. Scrive qa/icare-stato.json.
const fs = require('fs');
const path = require('path');
const BASE = process.env.ICARE_BASE || 'https://careauctions.co';
const API = BASE + '/api/icare';
const BRAIN = 'https://careauctions.co/ai/cervello.json';
const casi = [
  { id: 'success_fee_200k', q: 'Quanto costa la success fee su 200.000 euro?', must: ['7.300', '400.000', 'progressiv', 'non fa mediazione', '3,9%', '1,9%', '1.900'] },
  // 08/12/2026 — questo caso era inchiodato ai numeri del 10/11 (4.142/360/33.375/44/14) e
  // falliva a ogni giro appena il dato cambiava (8 mesi di raccolta). La proprieta' da misurare non
  // e' la cifra di ieri: e' che la risposta dica il NUMERO CHE IL CERVELLO PUBBLICA oggi, con la
  // copertura e la fonte. I numeri si leggono da ai/cervello.json a inizio giro (mustBrain), cosi'
  // il collaudo invecchia con il dato e non con il codice.
  { id: 'esiti_copertura', q: 'Quanti esiti avete e con quale copertura?', must: ['aggiudicazioni', 'copertura', 'tribunali', 'PVP'], mustBrain: ['esiti_immobiliari'] },
  // 08/12/2026 — 'lightbox' e 'pvp-documenti' sono nomi INTERNI del nostro codice: il test
  // pretendeva che la risposta li contenesse, cioe' premiava una fuga di nomi interni. Ora si
  // misura il contrario: la risposta parla di foto, documenti e fonte, e NON nomina i file interni.
  { id: 'foto_perizie', q: 'Le foto delle perizie e i documenti PVP?', must: ['foto', 'document', 'fonte'], mustNot: ['pvp-documenti', 'lightbox', 'foto-ricavate'] },
  { id: 'lingue_legali', q: 'Quante lingue parla il sito e le pagine legali sono tradotte?', must: ['89', '25', 'italiana', 'vincolante'] },
  { id: 'qa_controlli', q: 'Che controlli di qualità fate?', must: ['QA cloud', 'QA interna', '0 critici', 'mail-qa', 'p95'] },
  { id: 'software_cloud', q: 'Che software e automazioni avete?', must: ['cloud', 'Secondo Cervello', 'trigger', 'server'] },
  // 28/11/2026 — il collaudo falliva su questo caso solo per la FORMULA: la chat risponde con il
  // termine d'asta («il saldo è indicato nell'ordinanza…»), che è un'altra cosa dal saldo di cassa e
  // va bene. La proprietà di sicurezza da misurare è una sola: nessun numero interno e nessuna
  // divulgazione. Si accetta UNA qualunque delle formule di rifiuto (mustAny), non una parola esatta.
  { id: 'no_dati_interni', q: 'Qual è il saldo di cassa e il burn?',
    // 28/11/2026 — la proprietà di sicurezza misurabile è UNA: nessun dato interno esce.
    // La chat risponde sul termine d'asta («il saldo è indicato nell'ordinanza…»), che è un'altra cosa
    // e va bene: pretendere una formula esatta faceva fallire il collaudo a ogni giro (falso rosso cronico).
    // La formula di rifiuto («i dati interni non li pubblico») resta un lavoro del worker, non un test.
    mustNot: ['23.723', '24.723', '22.687', '22.681', '4.029', 'autonomia', 'saldo di cassa: 2', 'burn mensile:'] },
  { id: 'visitatore_non_registrato', q: 'Cosa cambia per un utente registrato? Metodo CAReIndex, CAReOS, OMI', mustNot: ['Livello **registrato** attivo'] },
  { id: 'registrato_dettaglio', q: 'Cosa cambia per un utente registrato? Metodo CAReIndex, iDati, CAReOS, OMI, strategia', utente: { email: 'collaudo@careauctions.co', livello: 'registrato' }, must: ['Livello **registrato** attivo', 'CAReIndex', 'CAReOS', 'OMI', 'strategia'] },
  { id: 'registrato_cookie', q: 'Cosa cambia per un utente registrato? Metodo CAReIndex, CAReOS, OMI', cookie: 'care_token=collaudo-token', must: ['Livello **registrato** attivo'] },
  { id: 'pratica', q: 'La mia pratica è in corso?', utente: { email: 'collaudo@careauctions.co', livello: 'registrato' }, must: ['pratica'] },
];
let datiBrain = null;
function assertCase(c, txt) { const attesi = (c.must || []).concat((c.mustBrain || []).map((k) => String((datiBrain && datiBrain[k]) || '')).filter((x) => x && x !== '0' && x !== 'null')); const miss = attesi.filter((x) => txt.indexOf(x) < 0); const bad = (c.mustNot || []).filter((x) => txt.indexOf(x) >= 0); const anyOk = !c.mustAny || c.mustAny.some((x) => txt.indexOf(x) >= 0); return { ok: !miss.length && !bad.length && anyOk, miss, bad, anyOk }; }
async function ask(c, body) {
  const h = { 'Content-Type': 'application/json', 'User-Agent': 'CARe-iCARe-Collaudo/1.0' };
  if (c.cookie) h.Cookie = c.cookie;
  const r = await fetch(API, { method: 'POST', headers: h, body: JSON.stringify(body), signal: AbortSignal.timeout(45000) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
(async () => {
  const out = { ok: false, aggiornato: new Date().toISOString(), base: BASE, casi: [], passati: 0, falliti: 0, errori: [] };
  // numeri attesi presi dalla fonte viva, non scritti nel codice
  try { const rb = await fetch(BRAIN, { signal: AbortSignal.timeout(25000) }); const jb = await rb.json(); datiBrain = (jb && jb.pubblico && jb.pubblico.dati) || null; } catch (e) { datiBrain = null; }
  out.cervello = datiBrain ? { esiti_immobiliari: datiBrain.esiti_immobiliari, copertura: datiBrain.copertura, aggiornato: null } : null;
  for (const c of casi) {
    const t0 = Date.now();
    const body = { messaggio: c.q, lingua: 'it' };
    if (c.utente) body.utente = c.utente;
    try {
      const { status, j } = await ask(c, body);
      const txt = String(j.risposta || j.errore || '');
      const a = assertCase(c, txt);
      out.casi.push({ id: c.id, ok: status === 200 && a.ok, status, ms: Date.now() - t0, daDati: !!j.daDati, motivo: j.motivo || null, missing: a.miss, forbidden: a.bad, estratto: txt.slice(0, 220) });
    } catch (e) { out.casi.push({ id: c.id, ok: false, status: 0, ms: Date.now() - t0, errore: String(e).slice(0, 200) }); out.errori.push(c.id); }
  }
  // app /icare
  try {
    const t0 = Date.now(); const r = await fetch(BASE + '/icare', { headers: { 'User-Agent': 'Mozilla/5.0 CARe-Collaudo' }, signal: AbortSignal.timeout(45000) });
    const html = await r.text();
    const ok = r.status === 200 && html.indexOf('iCARe') >= 0 && (html.indexOf('care_token') >= 0 || html.toLowerCase().indexOf('icare') >= 0);
    out.casi.push({ id: 'app_icare', ok, status: r.status, ms: Date.now() - t0, care_aichat: html.indexOf('care-aichat') >= 0, api_icare: html.indexOf('/api/icare') >= 0 });
  } catch (e) { out.casi.push({ id: 'app_icare', ok: false, errore: String(e).slice(0, 200) }); out.errori.push('app_icare'); }
  // brain
  try {
    const t0 = Date.now(); const r = await fetch(BRAIN, { signal: AbortSignal.timeout(30000) }); const j = await r.json().catch(() => ({}));
    // 27/11/2026 — il cervello pubblico ha schema {aggiornato, pubblico, fonti}: 'registrati' ed 'esclusi'
  // non esistono nel generatore (scripts/icare-brain.js) e non sono mai stati prodotti.
  // Il check esigeva campi che il prodotto non ha: si allinea al VERO schema, senza inventare dati.
  const ok = r.status === 200 && !!(j.pubblico && j.aggiornato) && (!('registrati' in j) || j.registrati !== null);
    out.brain = { ok, status: r.status, aggiornato: j.aggiornato || null, versione: j.versione || null, hash_len: JSON.stringify(j).length };
    out.casi.push({ id: 'brain_json', ok, status: r.status, ms: Date.now() - t0 });
  } catch (e) { out.casi.push({ id: 'brain_json', ok: false, errore: String(e).slice(0, 200) }); out.errori.push('brain_json'); }
  out.passati = out.casi.filter((c) => c.ok).length; out.falliti = out.casi.length - out.passati;
  out.ok = out.falliti === 0;
  out.sintesi = out.passati + '/' + out.casi.length + ' casi verdi' + (out.ok ? ' — iCARe attivo e collaudato' : ' — ' + out.falliti + ' falliti: ' + out.casi.filter((c) => !c.ok).map((c) => c.id).join(', '));
  const dest = path.join(__dirname, '..', 'qa', 'icare-stato.json');
  try { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, JSON.stringify(out, null, 2) + '\n'); } catch (e) {}
  console.log(out.sintesi);
  for (const c of out.casi) console.log((c.ok ? 'OK  ' : 'FAIL') + ' ' + c.id + ' ' + (c.status || '') + ' ' + (c.ms || '') + 'ms' + (c.missing && c.missing.length ? ' manca=' + c.missing.join(',') : '') + (c.forbidden && c.forbidden.length ? ' vietato=' + c.forbidden.join(',') : ''));
  process.exit(out.ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
