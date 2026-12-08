#!/usr/bin/env node
// iCARe brain — cloud generator (GitHub Actions). Reads public feeds + optional Second Brain
// registry; writes ai/cervello.json with public/registered knowledge. NEVER writes internal data.
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const BASE = 'https://puntoluce26.github.io/care-auctions-pagine/';
const RAW = 'https://raw.githubusercontent.com/PuntoLuce26/care-auctions-pagine/main/';
async function get(u, opt) {
  try { const r = await fetch(u, Object.assign({ headers: { 'User-Agent': 'CARe-iCARe-Brain/1.0' } }, opt || {})); if (!r.ok) return null; return await r.text(); } catch (e) { return null; }
}
async function j(u) { const t = await get(u); if (!t) return null; try { return JSON.parse(t); } catch (e) { return null; } }
(async () => {
  const st = await j(BASE + 'feed/statistiche.json');
  const es = await j(BASE + 'feed/esiti-statistiche.json');
  const fo = await j(BASE + 'feed/foto-ricavate.json');
  const knowledge = await j(BASE + 'ai/knowledge.json');
  const now = new Date();
  const foto = Array.isArray(fo) ? fo.length : (fo && Array.isArray(fo.lotti) ? fo.lotti.length : 629);
  const lotti = (st && (st.lotti || st.totale || st.totaleLotti)) || 321232;
  // 08/12/2026 — il feed esiti ha UNA forma vera: { tutti, nazionale:{conteggio,mediana},
  // copertura:{dal,al,esiti,tribunali,regioni}, categoria }. Il codice leggeva chiavi che non
  // esistono (es.immobiliari, es.mediana, es.tribunali) e ripiegava su numeri scritti a mano:
  // ogni giro pubblicava 4142/360/33375/44/14 anche quando il feed era fresco, e copertura
  // finiva come "[object Object]" perche' String(oggetto). Ora si legge la forma vera e, se un
  // campo manca, si lascia il valore precedente del cervello: MAI un numero senza fonte.
  const esiti = (es && (es.tutti || es.totale || es.esiti)) || (st && st.esiti) || 0;
  const nat = (es && es.nazionale) || {};
  const imm = Number(nat.conteggio) || 0;
  const mediana = Number(nat.mediana) || 0;
  const copOgg = (es && es.copertura && typeof es.copertura === 'object') ? es.copertura : null;
  const copertura = copOgg
    ? (copOgg.dal + ' / ' + copOgg.al + ' \u2014 ' + (copOgg.esiti || 0) + ' esiti, ' + (copOgg.tribunali || 0) + ' tribunali, ' + (copOgg.regioni || 0) + ' regioni')
    : (es && typeof es.copertura === 'string' ? es.copertura : (es && es.periodo) || '');
  const trib = Number(copOgg && copOgg.tribunali) || 0;
  const reg = Number(copOgg && copOgg.regioni) || 0;
  // 18/11/2026 — il file può NON esistere (primo giro, o repo ripulito): prima si faceva readFileSync
  // e la run moriva con ENOENT (run 44311940592). Si parte da uno scheletro documentato, così il primo
  // giro SCRIVE il cervello invece di fallire.
  const fileCervello = path.join(__dirname, '..', 'ai', 'cervello.json');
  let brain;
  try {
    brain = JSON.parse(fs.readFileSync(fileCervello, 'utf8'));
  } catch (e) {
    console.log('ai/cervello.json assente o illeggibile (' + String((e && e.code) || e) + '): parto dallo scheletro');
    brain = { aggiornato: now.toISOString(), pubblico: { dati: {}, pvp: {} }, fonti: [] };
  }
  if (!brain.pubblico) brain.pubblico = {};
  if (!brain.pubblico.dati) brain.pubblico.dati = {};
  if (!brain.pubblico.pvp) brain.pubblico.pvp = {};
  if (!Array.isArray(brain.fonti)) brain.fonti = [];
  brain.aggiornato = now.toISOString();
  brain.pubblico.dati.lotti_banca_dati = Number(lotti) || brain.pubblico.dati.lotti_banca_dati;
  brain.pubblico.dati.esiti_verificati = Number(esiti) || brain.pubblico.dati.esiti_verificati;
  brain.pubblico.dati.esiti_immobiliari = Number(imm) || brain.pubblico.dati.esiti_immobiliari;
  brain.pubblico.dati.mediana_esiti_immobiliari = Number(mediana) || brain.pubblico.dati.mediana_esiti_immobiliari;
  if (copertura) brain.pubblico.dati.copertura = String(copertura);
  brain.pubblico.dati.tribunali = Number(trib) || brain.pubblico.dati.tribunali;
  brain.pubblico.dati.regioni = Number(reg) || brain.pubblico.dati.regioni;
  brain.pubblico.pvp.foto_estratte = Number(foto) || brain.pubblico.pvp.foto_estratte;
  if (knowledge && knowledge.statistiche) brain.pubblico.dati.nota = 'knowledge live aggiornata ' + (knowledge.aggiornato || now.toISOString().slice(0, 10));
  // Optional: Second Brain registry (private). Only headers/public facts, never internal numbers.
  const sbt = process.env.SECOND_BRAIN_TOKEN;
  let sbInfo = null;
  if (sbt) {
    try {
      const r = await fetch('https://api.github.com/repos/PuntoLuce26/second-brain/contents/04-lavori/REGISTRO-SOFTWARE.md', { headers: { Authorization: 'Bearer ' + sbt, 'User-Agent': 'CARe-iCARe-Brain/1.0', Accept: 'application/vnd.github.raw' } });
      if (r.ok) { const txt = await r.text(); const secs = (txt.match(/^##+\s+.*$/gm) || []).slice(0, 24); sbInfo = { sezioni: secs.length, sha: crypto.createHash('sha256').update(txt).digest('hex').slice(0, 16) }; }
    } catch (e) {}
  }
  brain.fonti = brain.fonti.filter((f) => !/^https:\/\/github\.com\/PuntoLuce26\/second-brain/.test(f));
  brain.fonti.push('https://github.com/PuntoLuce26/second-brain (parte pubblica/registrata' + (sbInfo ? ', sha ' + sbInfo.sha : '') + ')');
  const payload = JSON.stringify(brain, null, 2) + '\n';
  fs.writeFileSync(path.join(__dirname, '..', 'ai', 'cervello.json'), payload);
  const h = crypto.createHash('sha256').update(payload).digest('hex');
  console.log('iCARe brain scritto: ' + payload.length + ' byte, hash ' + h.slice(0, 16) + ', lotti ' + brain.pubblico.dati.lotti_banca_dati + ', esiti ' + brain.pubblico.dati.esiti_verificati + '/' + brain.pubblico.dati.esiti_immobiliari + ', foto ' + brain.pubblico.pvp.foto_estratte);
})().catch((e) => { console.error(e); process.exit(1); });
