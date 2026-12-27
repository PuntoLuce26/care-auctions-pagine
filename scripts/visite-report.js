#!/usr/bin/env node
/** visite-report.js — il software che guarda il sito e ne parla due volte al giorno.
 *
 *  27/12/2026 — FONTE PRIMARIA: D1 care-aste / stats_eventi, letta dalla rotta PROTETTA del worker
 *  careauctions-edge (GET /statistiche?formato=json + header x-regia-chiave; senza chiave: 404).
 *  Il token del workflow non ha il permesso D1 (errore 7403): si usa la rotta protetta che esiste,
 *  nessuna rotta pubblica nuova.
 *
 *  Due siti SEPARATI: CAReAuctions (careauctions.co) e Anyta (anytaofficial.co).
 *  Per ciascuno: oggi, ieri, ultimi 7 giorni, ultima riga, paesi, pagine, lingue, fonti di arrivo.
 *  Per Anyta anche i tocchi: promo, idream, ascolta, stampa.
 *
 *  NUMERI ONESTI: bot=0 non significa umano. Tre righe distinte —
 *   · arrivi riconosciuti  (referrer esterno: motori di ricerca, social, altri siti)
 *   · pagine aperte navigando dentro il sito (navigazione interna)
 *   · accessi diretti da verificare (senza referrer: persona o automazione)
 *  Dal 27/12/2026 i nostri runner (user-agent o header x-care-check) e le pagine di scansione
 *  (/wp-includes, /wordpress, *.js) sono marcati automatici. Le righe precedenti NON sono riscritte.
 *
 *  PostHog 330135 resta come riga «chi ha accettato i cookie»; uno zero si scrive come zero.
 *  Cloudflare RUM e' una nota secondaria CAMPIONATA, senza totale cumulato.
 *
 *  «DATI FERMI» nell'oggetto SOLO se l'ultima riga D1 (la piu' recente dei due siti) e' piu' vecchia
 *  di 2 ore. Scrive lo stato su R2 care-stato (privato, mai nel repo pubblico) e manda l'email interna a Gianluca.
 */
const K = process.env.REGIA_KEY || '';
const WORKER = 'https://icare-ai.misty-mode-1cbc.workers.dev';
const STATS = 'https://careauctions.co/statistiche';
const PH_KEY = process.env.POSTHOG_API_KEY || '';
const PH_PROJECT = process.env.POSTHOG_PROJECT_ID || '330135';
const PH_HOSTS = [process.env.POSTHOG_HOST || 'https://eu.posthog.com', 'https://us.posthog.com'];
// Stato PRIVATO su R2 care-stato (mai nel repo pubblico).
const R2_PREFISSO = process.env.R2_PREFIX || 'stato/visite/';
const CF_ACCOUNT = process.env.CF_ACCOUNT_ID || 'd5d20864ee7f83c32c9eeb5fcbda6edb';
const CF_BUCKET = 'care-stato';
const CF_TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';
const FILTRO_DAL = '2026-12-27';
const SOGLIA_FERMO_MIN = 120;

// ---- i parametri economici (VAL e LAVORI) vivono su R2 privato: stato/visite/economia.json ----

const nf = (n) => Number(n || 0).toLocaleString('it-IT');
const oraLocale = () => new Date().toLocaleString('it-IT', { timeZone: 'Europe/Rome' });
const oggiRoma = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' });

function liste(rows, max) {
  if (!rows || !rows.length) return 'nessun dato';
  return rows.slice(0, max || 8).map((r) => r.k + ' ' + nf(r.n)).join(' · ');
}

// ---- fonte primaria: D1 stats_eventi (rotta protetta del worker edge) ----
async function d1() {
  if (!K) return { errore: 'REGIA_KEY assente' };
  try {
    const r = await fetch(STATS + '?formato=json', {
      headers: { 'x-regia-chiave': K, 'user-agent': 'CARe-visite-report/1.0' },
      signal: AbortSignal.timeout(45000),
    });
    if (!r.ok) return { errore: 'HTTP ' + r.status };
    const j = await r.json();
    if (!j || j.ok !== true || !j.siti) return { errore: 'risposta senza i due siti' };
    return j;
  } catch (e) {
    return { errore: (e && e.message) || 'rete' };
  }
}

// ---- Cloudflare RUM: solo nota secondaria CAMPIONATA, mai totale cumulato ----
async function rum() {
  if (!K) return { errore: 'REGIA_KEY assente' };
  try {
    const r = await fetch(WORKER, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ azione: 'visite-rum', chiave: K }),
      signal: AbortSignal.timeout(45000),
    });
    const j = await r.json();
    if (!j || !j.dati || !j.dati.giorni) return { errore: (j && (j.errore || j.stato)) || 'dati assenti' };
    const g = j.dati.giorni || {};
    const chiavi = Object.keys(g).sort();
    const ultima = chiavi[chiavi.length - 1] || null;
    return {
      campionata: true,
      giorno: ultima,
      pv: ultima ? Number(g[ultima].pv || 0) : 0,
      visite: ultima ? Number(g[ultima].visite || 0) : 0,
      giorniMisurati: chiavi.length,
      errore: null,
    };
  } catch (e) {
    return { errore: (e && e.message) || 'rete' };
  }
}

// ---- PostHog 330135: chi ha accettato i cookie (uno zero e' uno zero) ----
const PH_QUERY = "SELECT toDate(timestamp) AS d, count() AS pv, uniq(distinct_id) AS persone, uniq(properties.$session_id) AS sessioni FROM events WHERE event = '$pageview' AND timestamp >= now() - INTERVAL 30 DAY GROUP BY d ORDER BY d";
function ultimi7Date() {
  const out = [];
  const ora = Date.now();
  for (let i = 6; i >= 0; i--) out.push(new Date(ora - i * 86400000).toISOString().slice(0, 10));
  return out;
}
async function posthog() {
  if (!PH_KEY) return { errore: 'POSTHOG_API_KEY assente' };
  let ultimoErrore = null;
  for (const host of PH_HOSTS) {
    try {
      const r = await fetch(host + '/api/projects/' + PH_PROJECT + '/query/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + PH_KEY },
        body: JSON.stringify({ query: { kind: 'HogQLQuery', query: PH_QUERY } }),
        signal: AbortSignal.timeout(45000),
      });
      const j = await r.json();
      if (!r.ok) { ultimoErrore = 'HTTP ' + r.status + ' ' + JSON.stringify(j).slice(0, 200); continue; }
      const rows = (j && j.results) || [];
      const giorni = {};
      for (const row of rows) {
        const d = String(row[0] || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
        giorni[d] = { pv: Number(row[1] || 0), persone: Number(row[2] || 0), sessioni: Number(row[3] || 0) };
      }
      const serie7 = ultimi7Date().map((d) => ({
        giorno: d,
        persone: giorni[d] ? giorni[d].persone : 0,
        pv: giorni[d] ? giorni[d].pv : 0,
        sessioni: giorni[d] ? giorni[d].sessioni : 0,
      }));
      const oggi = serie7[6];
      const ieri = serie7[5];
      const settimana = serie7.reduce((s, x) => ({ persone: s.persone + x.persone, pv: s.pv + x.pv, sessioni: s.sessioni + x.sessioni }), { persone: 0, pv: 0, sessioni: 0 });
      const conDati = Object.keys(giorni).sort();
      return {
        host,
        giorno: oggi.giorno,
        personeOggi: oggi.persone, pvOggi: oggi.pv, sessioniOggi: oggi.sessioni,
        personeIeri: ieri.persone, pvIeri: ieri.pv,
        settimana, serie7,
        ultimoConDati: conDati.length ? conDati[conDati.length - 1] : null,
        giorniMisurati: conDati.length,
        errore: null,
      };
    } catch (e) { ultimoErrore = (e && e.message) || 'rete'; }
  }
  return { errore: ultimoErrore || 'PostHog non raggiungibile' };
}

async function r2get(chiave) {
  if (!CF_TOKEN) return { errore: 'CLOUDFLARE_API_TOKEN assente' };
  try {
    const r = await fetch('https://api.cloudflare.com/client/v4/accounts/' + CF_ACCOUNT + '/r2/buckets/' + CF_BUCKET + '/objects/' + chiave, { headers: { Authorization: 'Bearer ' + CF_TOKEN }, signal: AbortSignal.timeout(45000) });
    if (r.status === 404) return { ok: true, testo: null };
    if (!r.ok) return { errore: 'R2 HTTP ' + r.status };
    return { ok: true, testo: await r.text() };
  } catch (e) { return { errore: (e && e.message) || 'rete' }; }
}

async function r2put(chiave, testo) {
  if (!CF_TOKEN) return { ok: false, errore: 'CLOUDFLARE_API_TOKEN assente' };
  try {
    const r = await fetch('https://api.cloudflare.com/client/v4/accounts/' + CF_ACCOUNT + '/r2/buckets/' + CF_BUCKET + '/objects/' + chiave, { method: 'PUT', headers: { Authorization: 'Bearer ' + CF_TOKEN, 'Content-Type': 'text/plain; charset=utf-8' }, body: testo, signal: AbortSignal.timeout(45000) });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok && j.success === true, errore: (j && j.errors && j.errors[0] && j.errors[0].message) || null };
  } catch (e) { return { ok: false, errore: (e && e.message) || 'rete' }; }
}

function valutazione(eco) {
  if (!eco || !eco.val) return null;
  const v = eco.val;
  const costo = v.ricostruzione.totale;
  const societa = Math.round((costo - v.debiti.totale) * 100) / 100;
  const scen = {};
  for (const [nome, s] of Object.entries(v.scenari)) {
    const ricavo = s.icare * v.prezzi.icare + s.ishop * v.prezzi.ishop + s.ipartner * v.prezzi.ipartner + s.pratiche * v.prezzi.successFeeMedia;
    scen[nome] = { ricavoAnno5: ricavo, multiplo: s.multiplo, valore: ricavo * s.multiplo };
  }
  return { metodo: 'costo di ricostruzione per il costruito; scenari di ricavo x3-4 per la proiezione a 5 anni (assunzioni dichiarate, non promesse)', costoRicostruzione: costo, debiti: v.debiti.totale, valoreSocietaOggi: societa, scenari5Anni: scen };
}

const TITOLI = { careauctions: 'CAReAuctions\u2122 — careauctions.co', anyta: 'Anyta — anytaofficial.co' };

function periodo(nome, p) {
  return '- ' + nome + ': arrivi riconosciuti ' + nf(p.arrivi)
    + ' · pagine aperte navigando dentro il sito ' + nf(p.interno)
    + ' · accessi diretti da verificare ' + nf(p.diretto)
    + ' · totale non-bot ' + nf(p.pv) + ' · bot ' + nf(p.bot);
}

(async () => {
  const D = await d1();
  const cf = await rum();
  const ph = await posthog();

  const fermi = [];
  if (D.errore) fermi.push('D1 non disponibile');
  else if (D.ultimaRiga && D.ultimaRiga.oltreDueOre) fermi.push('D1 fermo all\'ultima riga del ' + (D.ultimaRiga.roma || 'n/d'));

  const stR2 = await r2get(R2_PREFISSO + 'stato.json');
  let prec = null;
  if (stR2.ok && stR2.testo) { try { prec = JSON.parse(stR2.testo); } catch (e) { prec = null; } }
  const ecR2 = await r2get(R2_PREFISSO + 'economia.json');
  let eco = null;
  if (ecR2.ok && ecR2.testo) { try { eco = JSON.parse(ecR2.testo); } catch (e) { eco = null; } }
  const reportPrec = prec && prec.ultimoReport ? prec.ultimoReport : null;
  const phOut = ph.errore ? { giorno: null, persone: 0, pv: 0, sessioni: 0, personeIeri: 0, settimana: { persone: 0, pv: 0, sessioni: 0 }, serie7: [], ultimoConDati: null, giorniMisurati: 0, errore: ph.errore }
    : { giorno: ph.giorno, persone: ph.personeOggi, pv: ph.pvOggi, sessioni: ph.sessioniOggi, personeIeri: ph.personeIeri, pvIeri: ph.pvIeri, settimana: ph.settimana, serie7: ph.serie7, ultimoConDati: ph.ultimoConDati, giorniMisurati: ph.giorniMisurati, errore: null };

  const report = {
    quando: new Date().toISOString(),
    fontePrimaria: 'D1 care-aste/stats_eventi (rotta protetta /statistiche del worker careauctions-edge)',
    filtroDal: D.filtroDal || FILTRO_DAL,
    d1: D.errore ? { errore: D.errore } : { ultimaRiga: D.ultimaRiga, siti: { careauctions: D.siti.careauctions, anyta: D.siti.anyta } },
    posthog: phOut,
    cloudflare: { campionata: true, giorno: cf.giorno || null, pv: cf.pv || 0, visite: cf.visite || 0, giorniMisurati: cf.giorniMisurati || 0, errore: cf.errore || null },
    fontiFerme: fermi,
    limite: 'Le fonti non si sommano. D1 e\' il conteggio del nostro edge; PostHog conta chi accetta i cookie; Cloudflare RUM e\' campionato.',
    valutazione: valutazione(eco),
    lavori: eco && Array.isArray(eco.lavori) ? eco.lavori : null,
  };
  const storico = ((prec && prec.report) || []).concat([report]).slice(-60);
  const nuovo = { aggiornato: new Date().toISOString(), ultimoReport: report, report: storico };

  const V = report.valutazione;
  const righe = [];
  righe.push('CARe — rapporto visite · ' + oraLocale());
  righe.push('');
  righe.push('FONTE PRIMARIA — D1 care-aste / stats_eventi (conteggio del nostro edge: senza cookie, senza IP)');
  if (D.errore) {
    righe.push('- NON DISPONIBILE: ' + D.errore);
  } else {
    righe.push('- Ultima riga D1: ' + (D.ultimaRiga && D.ultimaRiga.roma ? D.ultimaRiga.roma : 'nessuna') + (D.ultimaRiga && D.ultimaRiga.etaMinuti != null ? ' (' + D.ultimaRiga.etaMinuti + ' min fa)' : '') + (D.ultimaRiga && D.ultimaRiga.oltreDueOre ? ' · NESSUN EVENTO da oltre 2 ore' : ' · dati in tempo reale'));
    righe.push('- Filtro automatico in vigore dal ' + (D.filtroDal || FILTRO_DAL) + ': i nostri runner (user-agent o header x-care-check) e le pagine di scansione (/wp-includes, /wordpress, *.js) sono marcati bot. Le righe precedenti NON sono riscritte.');
    righe.push('- bot=0 non significa umano. Tre righe distinte per ciascun sito:');
    righe.push('   · arrivi riconosciuti = referrer esterno (motori di ricerca, social, altri siti)');
    righe.push('   · pagine aperte navigando dentro il sito = navigazione interna');
    righe.push('   · accessi diretti da verificare = ingresso senza referrer (persona che scrive l\'indirizzo, oppure automazione)');
    righe.push('');
    for (const chiave of ['careauctions', 'anyta']) {
      const s = D.siti[chiave];
      if (!s) { righe.push('== ' + TITOLI[chiave] + ' =='); righe.push('- dati assenti'); righe.push(''); continue; }
      righe.push('== ' + TITOLI[chiave] + ' ==');
      righe.push('- Ultima riga: ' + (s.ultima.roma || 'nessuna') + (s.ultima.etaMinuti != null ? ' (' + s.ultima.etaMinuti + ' min fa)' : '') + (s.ultima.oltreDueOre ? ' · NESSUN EVENTO da oltre 2 ore' : ' · dati in tempo reale'));
      righe.push(periodo('Oggi (' + oggiRoma() + ')', s.oggi));
      righe.push(periodo('Ieri', s.ieri));
      righe.push(periodo('Ultimi 7 giorni', s.sette));
      righe.push('- Paesi (7 gg): ' + liste(s.paesi));
      righe.push('- Pagine (7 gg): ' + liste(s.pagine));
      righe.push('- Lingue (7 gg): ' + liste(s.lingue));
      righe.push('- Fonti di arrivo (7 gg): ' + liste(s.provenienze));
      if (chiave === 'anyta') {
        const t = s.tocchi || {};
        const quattro = ['promo', 'idream', 'ascolta', 'stampa'].map((k) => k + ' ' + nf(t[k])).join(' · ');
        const altri = Object.keys(t).filter((k) => !['promo', 'idream', 'ascolta', 'stampa'].includes(k)).map((k) => k + ' ' + nf(t[k]));
        righe.push('- Tocchi (7 gg): ' + quattro + (altri.length ? ' · altri: ' + altri.join(' · ') : ''));
      }
      righe.push('');
    }
  }
  righe.push('FONTI SEPARATE (non si sommano a D1)');
  righe.push('');
  righe.push('PostHog 330135 — chi ha accettato i cookie (uno zero e\' uno zero)');
  if (phOut.errore) {
    righe.push('- NON DISPONIBILE: ' + phOut.errore);
  } else {
    righe.push('- Oggi (' + phOut.giorno + '): ' + nf(phOut.persone) + ' persone · ' + nf(phOut.pv) + ' pagine viste · ' + nf(phOut.sessioni) + ' sessioni');
    righe.push('- Ieri: ' + nf(phOut.personeIeri) + ' persone');
    righe.push('- Ultimi 7 giorni: ' + nf(phOut.settimana.persone) + ' persone · ' + nf(phOut.settimana.pv) + ' pagine viste · ' + nf(phOut.settimana.sessioni) + ' sessioni');
    righe.push('- Serie 7 giorni (persone): ' + phOut.serie7.map((x) => x.giorno.split('-').reverse().join('/') + ' ' + x.persone).join(' · '));
    righe.push('- Ultimo giorno con dati: ' + (phOut.ultimoConDati || 'nessuno') + ' · giorni con eventi negli ultimi 30: ' + nf(phOut.giorniMisurati));
  }
  righe.push('');
  righe.push('Cloudflare RUM — CAMPIONATA (nota secondaria, nessun totale cumulato)');
  if (cf.errore) {
    righe.push('- NON DISPONIBILE: ' + cf.errore);
  } else {
    righe.push('- Ultimo giorno (' + (cf.giorno || 'n/d') + '): ' + nf(cf.pv) + ' pagine viste · ' + nf(cf.visite) + ' visite');
    righe.push('- Dato campionato: non si usa il cumulato e non si somma al conteggio edge. Il feed e\' giornaliero.');
  }
  righe.push('');
  righe.push('VALORE');
  if (!V) {
    righe.push('- configurazione economica non disponibile (R2 ' + R2_PREFISSO + 'economia.json)');
  } else {
    righe.push('- Costruito (costo di ricostruzione): ' + nf(V.costoRicostruzione) + ' EUR');
    righe.push('- Societa oggi (patrimoniale, debiti ' + nf(V.debiti) + '): ' + nf(V.valoreSocietaOggi) + ' EUR');
    for (const [k, s] of Object.entries(V.scenari5Anni)) righe.push('- 5 anni · ' + k + ': ricavo anno 5 ' + nf(s.ricavoAnno5) + ' EUR · valore ' + nf(s.valore) + ' EUR (x' + s.multiplo + ')');
  }
  righe.push('');
  righe.push('AVANZAMENTO');
  const LAV = Array.isArray(report.lavori) ? report.lavori : null;
  if (!LAV) {
    righe.push('- configurazione non disponibile');
  } else {
    for (const [n, p] of LAV) righe.push('- ' + n + ': ' + p + '%');
    const mediaLav = Math.round(LAV.reduce((s, x) => s + x[1], 0) / LAV.length * 10) / 10;
    righe.push('- Media complessiva: ' + mediaLav + '%');
  }
  righe.push('');
  righe.push('— rapporto automatico CARe (cloud, due volte al giorno)');
  const body = righe.join('\n');
  const wStato = await r2put(R2_PREFISSO + 'stato.json', JSON.stringify(nuovo, null, 1));
  const wQuadro = await r2put(R2_PREFISSO + 'QUADRO.md', body + '\n');
  const salvataggioOk = !!(wStato.ok && wQuadro.ok);
  if (!salvataggioOk) console.error('stato R2 NON salvato:', ((wStato.errore || '') + ' ' + (wQuadro.errore || '')).trim());

  // ---- oggetto: DATI FERMI solo se l'ultima riga D1 e' piu' vecchia di 2 ore ----
  let subject;
  if (D.errore) {
    subject = 'CARe — rapporto visite · D1 non disponibile';
  } else if (D.ultimaRiga && D.ultimaRiga.oltreDueOre) {
    const dataFermo = String(D.ultimaRiga.roma || '').slice(0, 10) || 'n/d';
    subject = 'CARe — rapporto visite · DATI FERMI dal ' + dataFermo;
  } else {
    const c = D.siti.careauctions, a = D.siti.anyta;
    const totC = c ? c.oggi.pv : 0;
    const totA = a ? a.oggi.pv : 0;
    subject = 'CARe — visite · CAReAuctions oggi ' + nf(totC) + ' non-bot · Anyta oggi ' + nf(totA) + ' non-bot';
  }

  const CID = process.env.GMAIL_CLIENT_ID, CSEC = process.env.GMAIL_CLIENT_SECRET, RT = process.env.GMAIL_REFRESH_TOKEN;
  if (CID && CSEC && RT) {
    const tr = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ client_id: CID, client_secret: CSEC, refresh_token: RT, grant_type: 'refresh_token' }) });
    const tj = await tr.json();
    if (!tr.ok) { console.error('refresh fallito:', tj.error); process.exit(1); }
    const H = { Authorization: 'Bearer ' + tj.access_token };
    const prof = await (await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', { headers: H })).json();
    const mime = ['From: ' + prof.emailAddress, 'To: ' + (process.env.MAIL_TO || prof.emailAddress),
      'Subject: =?UTF-8?B?' + Buffer.from(subject, 'utf8').toString('base64') + '?=',
      'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: 8bit', '', body].join('\r\n');
    const raw = Buffer.from(mime, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const s = await (await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, H), body: JSON.stringify({ raw }) })).json();
    console.log(s.id ? 'EMAIL INVIATA · id ' + s.id : 'invio fallito: ' + JSON.stringify(s).slice(0, 200));
  } else {
    console.log('(secret Gmail assenti: rapporto salvato su R2)');
  }
  if (!salvataggioOk) process.exitCode = 1;
})().catch((e) => { console.error('errore:', e && e.message); process.exit(1); });
