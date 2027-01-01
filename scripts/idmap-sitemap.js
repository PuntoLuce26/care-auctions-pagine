// idmap-sitemap.js — rigenera dal FEED VIVO (feed/indice.json + file regionali):
//   feed/idmap/idmap-0..6.json      mappa id lotto -> file regionale (shard = id % 7)
//                                   letta da ai-proxy/worker.js:1568 (azione asta-page)
//   feed/citymap/citymap-0..12.json mappa citta -> file regionali (shard = hash(citta) % 13)
//                                   letta da ai-proxy/worker.js:1588 (ricerca per citta)
//   sitemap-aste-{it,en}-N.xml      URL asta-procedura, solo lotti LIVE, 10.000 per file
//   sitemap-aste-index.xml          indice con il numero REALE di shard per lingua
// Cadenza: ogni 15 min dal workflow feed-sync.yml, dopo sync-feed.js.
// Nota: il numero di shard dichiarato in edge/worker.js (/sitemap.xml, "i <= 32")
//       deve essere >= shard reali: oggi 322.806 lotti / 10.000 = 33 file per lingua.
// uso: node scripts/idmap-sitemap.js [--dry]   (--dry = solo conteggi, non scrive)
const fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '..');
const FEED = path.join(ROOT, 'feed');
const DRY = process.argv.includes('--dry');

const indice = JSON.parse(fs.readFileSync(path.join(FEED, 'indice.json'), 'utf8'));
const live = new Map();      // id -> file
const info = new Map();      // id -> {d: dataAsta, p: pubblicazione} per il lastmod del sitemap
const cityFiles = new Map(); // citta(lower) -> Set(file)
const cityLots = new Map();  // slug citta -> [{i,t,p,d}] lotti (per gli hub e i link interni)
const cityCount = new Map(); // slug citta -> numero lotti
const cityNome = new Map();  // slug citta -> nome leggibile
const provCount = new Map(); // slug provincia -> numero lotti (provincia letta da titolo "(Provincia)" finale)
const provNome = new Map();
const slugify = (s) => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const tribVotes = new Map(); // TRIBUNALE -> {PROVINCIA: n} — per il monitor esiti
const provVotes = new Map(); // PROVINCIA  -> {Regione: n}  — per il monitor esiti
let nLotti = 0, nFile = 0, nProvTitolo = 0;
// 22/12/2026 — i lotti mobiliari non entrano nell sitemap delle aste immobiliari (Claude/Iris 22/12:
// 4669014 «Attrezzature Varie» e 4667901 «Preziosi» erano in sitemap-aste-it-3). Restano in `live`
// per idmap/citymap: cambia solo cio' che si offre a Google come scheda immobiliare.
const mobFiles = new Set();
for (const m0 of Object.values(indice.regioni || {})) for (const f0 of (m0.filesMob || [])) mobFiles.add(f0);
const mobili = new Set();

for (const meta of Object.values(indice.regioni || {})) {
  for (const f of [...(meta.filesImm || []), ...(meta.filesMob || [])]) {
    const eMob = mobFiles.has(f);
    let arr;
    try { arr = JSON.parse(fs.readFileSync(path.join(FEED, f), 'utf8')); } catch (e) { console.error('skip', f, e.message); continue; }
    if (!Array.isArray(arr)) continue;
    nFile++;
    for (const x of arr) {
      if (!x || x.id == null) continue;
      const id = String(x.id);
      if (eMob) mobili.add(id);
      if (!live.has(id)) { live.set(id, f); nLotti++; }
      if (!info.has(id)) info.set(id, { d: String(x.dataAsta || '').slice(0, 10), p: String(x.pubblicazione || '').slice(0, 10) });
      const c = String(x.citta || '').toLowerCase().trim();
      if (c) {
        if (!cityFiles.has(c)) cityFiles.set(c, new Set());
        cityFiles.get(c).add(f);
        const cs = slugify(c);
        if (cs && !eMob) {
          cityCount.set(cs, (cityCount.get(cs) || 0) + 1);
          if (!cityNome.has(cs)) cityNome.set(cs, String(x.citta).trim());
          if (!cityLots.has(cs)) cityLots.set(cs, []);
          cityLots.get(cs).push({ i: String(id), t: String(x.titolo || '').slice(0, 70), p: Math.round(Number(x.prezzoBase) || 0), d: String(x.dataAsta || '').slice(0, 10) });
        }
      }
      const mp = /\(([^()]+)\)\s*$/.exec(String(x.titolo || ''));
      if (mp && mp[1] && slugify(mp[1])) {
        nProvTitolo++;
        const ps = slugify(mp[1]);
        provCount.set(ps, (provCount.get(ps) || 0) + 1);
        if (!provNome.has(ps)) provNome.set(ps, mp[1].trim());
      }
      // voti provincia -> regione (dal file regionale) e tribunale -> provincia (dal titolo)
      const provUp = mp && mp[1] ? mp[1].trim().toUpperCase() : '';
      const reg = String(x.regione || '').trim();
      if (provUp && reg) { if (!provVotes.has(provUp)) provVotes.set(provUp, {}); const v = provVotes.get(provUp); v[reg] = (v[reg] || 0) + 1; }
      const trib = String(x.tribunale || '').replace(/^\s*Tribunale di /i, '').split(' - ')[0].trim().toUpperCase();
      if (trib && provUp) { if (!tribVotes.has(trib)) tribVotes.set(trib, {}); const t = tribVotes.get(trib); t[provUp] = (t[provUp] || 0) + 1; }
    }
  }
}
console.log('lotti vivi:', nLotti, 'file letti:', nFile, '| provincia dal titolo:', nProvTitolo);

// sitemap attuali: quanti id, quanti fuori dal feed
const smIds = new Set();
for (const lang of ['it', 'en']) for (let i = 0; i <= 40; i++) {
  const p = path.join(ROOT, 'sitemap-aste-' + lang + '-' + i + '.xml');
  if (!fs.existsSync(p)) continue;
  const txt = fs.readFileSync(p, 'utf8');
  const re = /asta-(\d+)\.html/g; let m;
  while ((m = re.exec(txt))) smIds.add(m[1]);
}
let stale = 0; for (const id of smIds) if (!live.has(id)) stale++;
let manca = 0; for (const id of live.keys()) if (!smIds.has(id)) manca++;
console.log('sitemap: id unici', smIds.size, '| stale (non nel feed)', stale, '| vivi mancanti', manca);
if (DRY) process.exit(0);

// --- idmap 7 shard
const shard = Array.from({ length: 7 }, () => ({}));
for (const [id, f] of live) shard[Number(id) % 7][id] = f;
const idmapDir = path.join(FEED, 'idmap');
fs.mkdirSync(idmapDir, { recursive: true });
let idTot = 0;
shard.forEach((m, n) => { fs.writeFileSync(path.join(idmapDir, 'idmap-' + n + '.json'), JSON.stringify(m)); idTot += Object.keys(m).length; });
console.log('idmap: 7 shard,', idTot, 'id');

// --- citymap 13 shard (chiave = citta minuscola)
const cshard = Array.from({ length: 13 }, () => ({}));
for (const [c, set] of cityFiles) {
  let h = 0; for (const ch of c) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  cshard[h % 13][c] = [...set].sort();
}
const cmDir = path.join(FEED, 'citymap');
fs.mkdirSync(cmDir, { recursive: true });
cshard.forEach((m, n) => fs.writeFileSync(path.join(cmDir, 'citymap-' + n + '.json'), JSON.stringify(m)));
console.log('citymap: 13 shard,', cityFiles.size, 'citta');

// --- seo-slugs.json: whitelist + numeri veri per le pagine SEO dinamiche dell'edge
// (edge/worker.js: /case-asta-<slug> = citta, /aste-<slug> = provincia o regione; slug sconosciuto = 404)
const regioni = {};
for (const [r, meta] of Object.entries(indice.regioni || {})) { const s = slugify(r); if (s) regioni[s] = { n: meta.totale || 0, nome: r }; }
const seo = { generato: new Date().toISOString(), citta: {}, province: {}, regioni };
for (const [s, n] of cityCount) seo.citta[s] = { n, nome: cityNome.get(s) };
for (const [s, n] of provCount) seo.province[s] = { n, nome: provNome.get(s) };
fs.writeFileSync(path.join(FEED, 'seo-slugs.json'), JSON.stringify(seo));
console.log('seo-slugs.json:', Object.keys(seo.citta).length, 'citta,', Object.keys(seo.province).length, 'province,', Object.keys(seo.regioni).length, 'regioni');

// --- esiti-monitor.json: esiti VERI con prezzo finale di aggiudicazione, aggregati per giorno x tribunale.
// FONTE VERA (corretta il 13/11/2026): feed/aggiudicazioni.json, SOLO i record con fonte "fallcoaste"
// (il filtro qui sotto scarta tutto il resto, e li conta in esclusi.altreFonti).
// FallcoAste — fallcoaste.it — e' un portale PRIVATO che ripubblica aste: NON e' il PVP.
// Fino al 13/11/2026 questo file si dichiarava "PVP — Portale delle Vendite Pubbliche": era
// un'etichetta FALSA (i dati non vengono da pvp.giustizia.it) e si corregge qui, nel generatore.
// Le due fonti si dichiarano separate: PVP = lotti del catalogo; FallcoAste = esiti con prezzo finale.
// Regione dei tribunali ricavata dal feed vivo: provincia nel titolo -> regione (voto di maggioranza).
const provReg = {};
for (const [prov, v] of provVotes) { const best = Object.entries(v).sort((a, b) => b[1] - a[1])[0]; if (best) provReg[prov] = best[0]; }
const tribReg = {};
for (const [trib, v] of tribVotes) { const best = Object.entries(v).sort((a, b) => b[1] - a[1])[0]; if (best && provReg[best[0]]) tribReg[trib] = provReg[best[0]]; }
let aggiud = [];
try { aggiud = JSON.parse(fs.readFileSync(path.join(FEED, 'aggiudicazioni.json'), 'utf8')); } catch (e) { console.error('aggiudicazioni:', e.message); }
const esiti = []; const esclusi = { prezzoBase: 0, senzaData: 0, senzaPrezzo: 0, altreFonti: 0 };
let raccoltaMax = null;   // ultima raccolta dichiarata DAI RECORD (raccolto_il), non l'istante dello script
for (const x of aggiud) {
  if (!x || x.fonte !== 'fallcoaste') { esclusi.altreFonti++; continue; }
  if (!/Miglior offerta/i.test(String(x.prezzo_label || ''))) { esclusi.prezzoBase++; continue; }
  const m = /^(\d{2})\/(\d{2})\/(\d{2,4})/.exec(String(x.termina || ''));
  if (!m) { esclusi.senzaData++; continue; }
  const anno = m[3].length === 2 ? '20' + m[3] : m[3];
  const prezzo = Math.round(Number(x.prezzo) || 0);
  if (prezzo <= 0) { esclusi.senzaPrezzo++; continue; }
  const trib = String(x.tribunale || '').replace(/^\s*Tribunale di /i, '').split(' - ')[0].trim().toUpperCase();
  esiti.push([anno + '-' + m[2] + '-' + m[1], trib, prezzo]);
  const r = String(x.raccolto_il || '');
  if (/^\d{4}-\d{2}-\d{2}T/.test(r) && (!raccoltaMax || r > raccoltaMax)) raccoltaMax = r;
}
const tribNomi = [...new Set(esiti.map(e => e[1]).filter(Boolean))].sort();
// Se i record non portano raccolto_il, la raccolta dichiarata sta nel sidecar scritto dal merge
// (feed/aggiudicazioni-meta.json): e' l'istante di fine raccolta del collettore, non l'ora dello script.
let raccoltaMeta = null;
try {
  const meta = JSON.parse(fs.readFileSync(path.join(FEED, 'aggiudicazioni-meta.json'), 'utf8'));
  const r = String((meta && meta.ultimaRaccolta) || '');
  if (/^\d{4}-\d{2}-\d{2}T/.test(r)) raccoltaMeta = r;
} catch (e) { /* sidecar assente: si resta sul dato dei record */ }
const rilevazione = raccoltaMax || raccoltaMeta;
const tribIdx = new Map(tribNomi.map((t, i) => [t, i]));
const perGiorno = new Map();
for (const [d, t, p] of esiti) {
  if (!perGiorno.has(d)) perGiorno.set(d, new Map());
  const md = perGiorno.get(d), k = t ? tribIdx.get(t) : -1;
  const c = md.get(k) || [0, 0]; c[0]++; c[1] += p; md.set(k, c);
}
const giorniOut = [...perGiorno.keys()].sort().map(d => [d, [...perGiorno.get(d).entries()].map(([k, c]) => [k, c[0], c[1]])]);
const dateEsiti = esiti.map(e => e[0]).sort();
const regioniEsiti = [...new Set(tribNomi.map(t => tribReg[t]).filter(Boolean))].sort();
const monitor = {
  meta: { canary: 'care-canary-d2c32afaa5d5', canaryNota: 'valore di riconoscimento della copia dei dati' },
  generato: new Date().toISOString(),
  // 13/11/2026 — ETICHETTA CORRETTA. Non era il PVP: questi esiti sono i record
  // `fonte:"fallcoaste"` dell'archivio, con il loro campo "Miglior offerta" (FallcoAste).
  // Resta una stringa (non un oggetto) perche' i consumatori la stampano come testo; la forma
  // a macchina sta in fonteUrl + fonteDettaglio (con la quota di record, qui 100% FallcoAste).
  fonte: 'FallcoAste — fallcoaste.it',
  fonteUrl: 'https://www.fallcoaste.it',
  fonteDettaglio: [{ nome: 'FallcoAste — fallcoaste.it', url: 'https://www.fallcoaste.it', quota: 1, esiti: esiti.length }],
  fonteNota: 'Correzione del 13/11/2026: il file dichiarava «PVP — Portale delle Vendite Pubbliche» ma questo generatore include SOLO i record con fonte "fallcoaste" e scarta tutto il resto (esclusi.altreFonti). FallcoAste (fallcoaste.it) e\' un portale privato che ripubblica aste: NON e\' il PVP, e le due fonti si dichiarano separate.',
  // rilevazione = data VERA della raccolta: raccolto_il dei record, oppure il sidecar
  // feed/aggiudicazioni-meta.json scritto dal merge con l'istante di fine raccolta del collettore.
  // Se non c'e', meglio null + motivo dichiarato che una data inventata (l'istante dello script
  // e la data dell'ultima aggiudicazione NON sono la data della raccolta).
  rilevazione: rilevazione,
  nota: 'Conteggio solo dei lotti con prezzo finale di aggiudicazione pubblicato. I lotti con solo prezzo base, o senza data, sono esclusi e dichiarati in esclusi.',
  copertura: { dal: dateEsiti[0] || null, al: dateEsiti[dateEsiti.length - 1] || null, giorni: giorniOut.length, esiti: esiti.length, tribunali: tribNomi.length, tribunaliSenzaRegione: tribNomi.filter(t => !tribReg[t]).length },
  regioni: regioniEsiti,
  tribunali: tribNomi.map(t => [t, tribReg[t] || null]),
  esclusi,
  giorni: giorniOut
};
if (rilevazione) {
  monitor.rilevazioneProvenienza = raccoltaMax
    ? 'campo raccolto_il dei record fallcoaste usati (rilevazione massima)'
    : 'feed/aggiudicazioni-meta.json → ultimaRaccolta, scritto da scripts/aggiudicazioni-merge.js con il raccolto_il del collettore FallcoAste';
} else {
  monitor.rilevazioneMotivo = 'l\'archivio feed/aggiudicazioni.json non conserva l\'istante di raccolta: il collettore (scripts/fallco-aggiudicazioni.js) scrive raccolto_il sull\'oggetto /tmp/aggiudicazioni-fallco.json, ma il merge lo riduce a un array di record e fino al 13/11/2026 quel campo si perdeva. Dalla prima raccolta successiva il merge scrive feed/aggiudicazioni-meta.json e questo campo si valorizza da solo. Non uso la data dell\'ultima aggiudicazione relativa (' + (dateEsiti[dateEsiti.length - 1] || '?') + ') ne\' l\'istante dello script: non sono la data della raccolta.';
  monitor.rilevazioneCopertura = { ultimaAggiudicazione: dateEsiti[dateEsiti.length - 1] || null, primaAggiudicazione: dateEsiti[0] || null };
}
fs.writeFileSync(path.join(FEED, 'esiti-monitor.json'), JSON.stringify(monitor));
console.log('esiti-monitor.json:', esiti.length, 'esiti,', tribNomi.length, 'tribunali,', giorniOut.length, 'giorni |', monitor.copertura.dal, '->', monitor.copertura.al, '| esclusi:', JSON.stringify(esclusi));

// --- sitemap MULTILINGUA DINAMICHE: il repo resta leggero (niente 6,4M di URL).
// L'edge genera al volo /sitemap-aste-<lang>-<n>.xml (10.000 URL) e /sitemap-aste-<lang>-index.xml.
// Qui produciamo solo gli id in shard da 10.000 (~70 KB l'uno) + un meta di 1 KB.
// 5.950 — SITEMAP DA DIETA: solo lotti attivi, ognuno col suo lastmod.
// I lotti scaduti (nel feed dal 2019) restano navigabili ma fuori dal sitemap: erano 6,4M di URL
// (322.815 lotti x 20 lingue) che Google respingeva in blocco ("scansionate, non indicizzate").
// 17/11/2026 — la finestra dei lotti già conclusi è GIORNI_DOPO_ASTA_SITEMAP (un numero, non due).
const LIMITE_MS = Date.now() - 45 * 86400000;
// 18/11/2026 — DECISIONE DI GIANLUCA: si torna a 45 giorni indietro, com'era prima della prova.
// Motivo (sue parole): un lotto aggiudicato due settimane fa è ancora cercato e ha link in entrata;
// togliere 16.791 URL riduce la copertura sulle pagine che hanno già autorità. La prova «solo
// dataAsta >= oggi» è durata poche ore il 17/11 sera (sitemap 40.666 → 23.875 <loc>, 5 → 3 shard).
// LA LEVA È QUESTO NUMERO, e nient'altro:
//   SITEMAP_GIORNI_DOPO_ASTA=45  → lotti conclusi da al massimo 45 giorni  (DEFAULT, attuale)
//   SITEMAP_GIORNI_DOPO_ASTA=30  → finestra di 30 giorni
//   SITEMAP_GIORNI_DOPO_ASTA=0   → solo lotti con dataAsta >= oggi (le aste di oggi restano dentro)
// Gli hub città (citta-top.json) hanno la LORO finestra (LIMITE_MS, 45 giorni) e non si toccano da qui.
// 01/01/2027 — ORDINE DELLA REGIA (Claude, misura di Iris 08:30): le scadute escono dalla sitemap.
// Misura: 10.469 dei 27.770 id in sitemap avevano dataAsta gia' passata (25 su 60 nel campione).
// SUPERA la finestra di 45 giorni del 18/11 (era stata scelta per non perdere i lotti appena aggiudicati):
// ora la sitemap aste contiene SOLO lotti con dataAsta >= oggi, ordinati dal piu' vicino nel tempo.
const GIORNI_DOPO_ASTA_SITEMAP = Number(process.env.SITEMAP_GIORNI_DOPO_ASTA ?? 0);
// IL CONFINE È LA MEZZANOTTE DI OGGI, non l'istante di esecuzione: con Date.now() un lotto che si
// vende OGGI verrebbe escluso (la sua data è mezzanotte, che è < adesso). "dataAsta >= oggi" deve
// tenere dentro le aste di oggi, che sono le più vive di tutte.
const INIZIO_OGGI_MS = (() => { const d = new Date(); d.setUTCHours(0, 0, 0, 0); return d.getTime(); })();
const LIMITE_SITEMAP_MS = INIZIO_OGGI_MS - GIORNI_DOPO_ASTA_SITEMAP * 86400000;
const LIMITE_MAX = Date.now() + 3 * 365 * 86400000;
// 22/12/2026 — lo sconosciuto della sitemap: un id che l'edge serve 410 «Asta conclusa»
// (`/aste/4679032`, in sitemap-aste-it-3) perche' assente da feed/aste-indice. L'edge da 410 con
// lottoDaIndice -> esito "assente" solo se _meta.completo === true e generato < 24 h: qui si usa
// la STESSA regola, cosi' la sitemap offre solo schede che l'edge serve 200. Se l'indice non e'
// completo o e' vecchio, NON si filtra (meglio un id in piu' che una sitemap svuotata per errore).
const presenti = (() => {
  try {
    const mP = JSON.parse(fs.readFileSync(path.join(FEED, 'aste-indice', '_meta.json'), 'utf8'));
    const eta = mP && mP.generato ? Date.now() - Date.parse(mP.generato) : NaN;
    if (!(mP && mP.completo === true && isFinite(eta) && eta < 24 * 3600 * 1000)) return null;
    const nS = Number(mP.shardCount || 64) || 64;
    const s = new Set();
    for (let h = 0; h < nS; h++) {
      const jj = JSON.parse(fs.readFileSync(path.join(FEED, 'aste-indice', h.toString(16).padStart(2, '0') + '.json'), 'utf8'));
      for (const k of Object.keys((jj && jj.lotti) || {})) s.add(String(k));
    }
    return s;
  } catch (e) { return null; }
})();
const ids = [];
let nScaduti = 0, nSenzaData = 0, nMobili = 0, nAssenti = 0;
for (const id of live.keys()) {
  if (mobili.has(id)) { nMobili++; continue; }
  if (presenti && !presenti.has(String(id))) { nAssenti++; continue; }
  const i = info.get(id) || {};
  const d = i.d || '';
  let ok = true;
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
    const t = Date.parse(d + 'T00:00:00Z');
    if (!isNaN(t)) ok = t >= LIMITE_SITEMAP_MS && t <= LIMITE_MAX;
  } else nSenzaData++;
  if (ok) ids.push(id); else nScaduti++;
}
// 01/01/2027 — le FUTURE prime: ordina per data dell'asta crescente (la piu' vicina per prima), poi per id.
// Prima si ordinava per id: la sitemap era un mappazzone cronologico senza rapporto con la data dell'asta.
ids.sort((a, b) => {
  const da = (info.get(a) || {}).d || '9999-12-31';
  const db = (info.get(b) || {}).d || '9999-12-31';
  return da < db ? -1 : da > db ? 1 : Number(a) - Number(b);
});
console.log('sitemap: finestra lotti conclusi', GIORNI_DOPO_ASTA_SITEMAP, 'gg | lotti in sitemap', ids.length, '| scaduti esclusi', nScaduti, '| mobili esclusi', nMobili, '| assenti dall indice app', nAssenti, '| filtro indice', presenti ? 'attivo' : 'spento', '| senza data (tenuti)', nSenzaData);
const CH = 10000, nCh = Math.max(1, Math.ceil(ids.length / CH));

// --- HUB CITTA (link interni veri): per ogni citta con almeno 10 lotti attivi, i 12 piu vicini nel tempo.
// L'edge li rende come elenco di link nelle pagine /case-asta-<citta>: senza link interni Google
// non scopre le pagine lotto (oggi arrivano solo dalla sitemap) e gli hub restano pagine "porta" vuote.
const cittaOut = {};
for (const [cs, arr] of cityLots) {
  // 01/01/2027 — DUE PORTE DIVERSE. Misura: 655 citta' con >=10 lotti in 45 giorni, di cui 367 con >=10
  // lotti FUTURI. (1) l'INSIEME delle citta' resta quello di prima (>=10 lotti negli ultimi 45 giorni):
  // sitemap-locali e sitemap-faq-citta non perdono nessuna porta (erano 655, non 367).
  // (2) l'ELENCO mostrato negli hub e nelle FAQ e' di aste FUTURE, dalla piu' vicina nel tempo: prima i
  // 12 lotti erano i piu' vecchi (4.128 link su 7.606 puntavano ad aste concluse; Milano 12/12 scadute).
  const attivi = arr.filter((x) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(x.d)) return true;
    const t = Date.parse(x.d + 'T00:00:00Z');
    return isNaN(t) ? true : t >= LIMITE_MS;
  });
  if (attivi.length < 10) continue;
  const future = arr.filter((x) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(x.d)) return true;
    const t = Date.parse(x.d + 'T00:00:00Z');
    return isNaN(t) ? true : t >= INIZIO_OGGI_MS;
  });
  future.sort((a, b) => String(a.d).localeCompare(String(b.d)));
  cittaOut[cs] = future.slice(0, 12);
}
try { fs.writeFileSync(path.join(FEED, 'citta-top.json'), JSON.stringify({ meta: { canary: 'care-canary-d2c32afaa5d5', canaryNota: 'valore di riconoscimento della copia dei dati' }, generato: new Date().toISOString(), citta: cittaOut })); } catch (e) { console.log('citta-top: non scritto', e.message); }
console.log('citta-top.json:', Object.keys(cittaOut).length, 'citta con almeno 10 lotti attivi');

// --- sitemap-locali.xml rigenerata (la vecchia era ferma al 25/10 e conteneva varianti /en-us duplicate)
// 11/11/2026 — la sitemap elenca SOLO l'italiano finche' le varianti lingua non hanno
// contenuto tradotto (direttiva 5.950). Le altre lingue tornano in sitemap quando le pagine
// localizzate della fase C saranno vere: ora sarebbero duplicati che bruciano crawl budget.
const SEO_LANG = ['it'];
const regDaProv = new Set();
for (const m of provVotes.values()) for (const r of Object.keys(m)) regDaProv.add(slugify(r));
const righeLoc = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'];
const oggiS = new Date().toISOString().slice(0, 10);
const addU = (u) => { righeLoc.push('<url><loc>https://careauctions.co' + u + '</loc></url>'); };
for (const cs of Object.keys(cittaOut)) for (const lg of SEO_LANG) addU('/case-asta-' + cs + (lg === 'it' ? '/' : '/' + lg));
// 18/11/2026 — le province che hanno gia' un hub citta' (/case-asta-<slug>) fanno 301 su /aste-<prov>:
// non si dichiarano in sitemap (misurato: 98 su 130). Restano solo quelle che rispondono 200.
for (const ps of provCount.keys()) { if (cityCount.has(ps)) continue; for (const lg of SEO_LANG) addU('/aste-' + ps + (lg === 'it' ? '/' : '/' + lg)); }
for (const rs of regDaProv) if (rs) for (const lg of SEO_LANG) addU('/aste-' + rs + (lg === 'it' ? '/' : '/' + lg));
righeLoc.push('</urlset>');
try { fs.writeFileSync(path.join(ROOT, 'sitemap-locali.xml'), righeLoc.join('\n')); } catch (e) { console.log('sitemap-locali: non scritta', e.message); }
console.log('sitemap-locali.xml:', righeLoc.length - 3, 'URL (citta+province+regioni x', SEO_LANG.length, 'lingue)');
const idsDir = path.join(FEED, 'aste-ids');
fs.mkdirSync(idsDir, { recursive: true });
// 01/01/2027 — lastmod VERO per figlio di sitemap: il massimo dei lastmod contenuti nello shard.
// L'edge lo usa per l'indice delle aste (prima ogni figlio aveva lo stesso lastmod = oggi: inutile per Google).
const shardLastmod = [];
for (let i = 0; i < nCh; i++) {
  const part = ids.slice(i * CH, (i + 1) * CH).map((id) => {
    const i2 = info.get(id) || {};
    const lm = String(i2.p || i2.d || '').slice(0, 10);
    return lm ? [Number(id), lm] : Number(id);
  });
  let mxLm = '';
  for (const e of part) if (Array.isArray(e) && e[1] && e[1] > mxLm) mxLm = e[1];
  shardLastmod.push(mxLm);
  fs.writeFileSync(path.join(idsDir, 'shard-' + i + '.json'), JSON.stringify(part));
}
for (const f of fs.readdirSync(idsDir)) { const m = /^shard-(\d+)\.json$/.exec(f); if (m && Number(m[1]) >= nCh) fs.unlinkSync(path.join(idsDir, f)); }
const LINGUE = ['it', 'en', 'de', 'es', 'fr', 'ja', 'ru', 'zh', 'pt', 'nl', 'pl', 'ar', 'hi', 'ko', 'uk', 'vi', 'ro', 'tl', 'el', 'sv'];
const metaSitemap = {
  canary: 'care-canary-d2c32afaa5d5',
  canaryNota: 'valore di riconoscimento della copia dei dati',
  generato: new Date().toISOString(),
  totale: ids.length,
  perShard: CH,
  shard: nCh,
  esclusiMobili: nMobili,
  esclusiAssentiIndice: nAssenti,
  filtroIndice: presenti ? 'attivo (aste-indice completo e <24h)' : 'spento (indice non completo o vecchio)',
  lingue: ['it'],
  lingueNote: 'sitemap solo italiano finche le descrizioni dei lotti non sono tradotte; le altre lingue restano vive per gli umani con noindex',
  soloAttivi: true,
  shards: shardLastmod,
  ordinamento: 'dataAsta crescente (aste future per prime)',
  finestraGiorni: GIORNI_DOPO_ASTA_SITEMAP,
  nota: 'URL generati al volo dall\'edge da feed/aste-ids: nessun file di URL nel repo.'
};
fs.writeFileSync(path.join(FEED, 'sitemap-meta.json'), JSON.stringify(metaSitemap));
console.log('sitemap dinamiche:', nCh, 'shard da', CH, '|', ids.length, 'id |', LINGUE.length, 'lingue |', (ids.length * LINGUE.length).toLocaleString('it-IT'), 'URL servibili senza file nel repo');

// --- IndexNow (Bing, Yandex, Seznam): comunicazione diretta degli URL, 10.000 al giorno a rotazione.
// Google non usa IndexNow (per Google contano la sitemap e GSC): questo e' il canale degli altri motori.
// La chiave vive nell'edge: https://careauctions.co/<KEY>.txt
(async function () {
  const KEY = 'b2c9e4a7f3d15e6b8a0c4d2f6e8a1c3d';
  const fileStato = path.join(FEED, 'indexnow.json');
  let stato = {};
  try { stato = JSON.parse(fs.readFileSync(fileStato, 'utf8')); } catch (e) {}
  const oggi = new Date().toISOString().slice(0, 10);
  if (stato.giorno === oggi) { console.log('IndexNow: gia inviato oggi —', stato.inviati, 'URL'); return; }
  const perId = [...ids].sort((a, b) => Number(b) - Number(a));
  const urls = perId.map((id) => 'https://careauctions.co/asta-procedura/it/asta-' + id + '.html');
  const start = Math.min(Number(stato.prossimo || 0), Math.max(0, urls.length - 1));
  // 15/11/2026 - da 10.000 a 250 al giorno: un milione di invii in un mese ha prodotto
  // 0 scansioni e 0 indicizzazioni (dato Bing IndexNow). Il volume non era la leva.
  const batch = urls.slice(start, start + 250);
  let ok = false;
  try {
    const r = await fetch('https://api.indexnow.org/indexnow', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: 'careauctions.co', key: KEY, keyLocation: 'https://careauctions.co/' + KEY + '.txt', urlList: batch })
    });
    ok = r.ok || r.status === 202 || r.status === 200;
    console.log('IndexNow:', batch.length, 'URL (da', start, 'di', urls.length, ') — risposta', r.status);
  } catch (e) { console.log('IndexNow: errore', e.message); }
  try { fs.writeFileSync(fileStato, JSON.stringify({ giorno: oggi, inviati: ok ? batch.length : 0, prossimo: (start + batch.length) % Math.max(1, urls.length), quando: new Date().toISOString() })); } catch (e) {}
})();