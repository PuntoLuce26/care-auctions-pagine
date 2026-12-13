#!/usr/bin/env node
/** visite-report.js — il software che guarda il sito e ne parla due volte al giorno.
 *
 *  DUE FONTI, MAI SOMMATE (decisione di Gianluca, 13/12/2026 12:24):
 *   (1) VISITE UMANE da PostHog (progetto 330135) — solo chi accetta i cookie;
 *   (2) RICHIESTE TOTALI da Cloudflare Web Analytics (via worker icare-ai, azione visite-rum).
 *
 *  Regola meccanica: se una fonte ha l'ultimo giorno più vecchio di 2 giorni, l'OGGETTO della mail
 *  dice «DATI FERMI dal GG/MM» invece dei numeri, e il corpo dichiara quale fonte è ferma.
 *
 *  Scrive visite/stato.json + visite/QUADRO.md e manda l'email. Nessuna fonte disponibile non è un
 *  errore: il rapporto esce lo stesso, dichiarando cosa manca. */
const fs = require('fs');
const path = require('path');
const K = process.env.REGIA_KEY || '';
const WORKER = 'https://icare-ai.misty-mode-1cbc.workers.dev';
const PH_KEY = process.env.POSTHOG_API_KEY || '';
const PH_PROJECT = process.env.POSTHOG_PROJECT_ID || '330135';
const PH_HOSTS = [process.env.POSTHOG_HOST || 'https://eu.posthog.com', 'https://us.posthog.com'];
const DIR = path.join(process.cwd(), 'visite');
const STATO = path.join(DIR, 'stato.json');
const QUADRO = path.join(DIR, 'QUADRO.md');
const SOGLIA_FERMO_GIORNI = 2;

// ---- parametri del valore (si toccano qui, non nel codice sparso) ----
const VAL = {
  ricostruzione: { ore: 1400, tariffa: 45, software: 63000, dati: 12000, brand: 6000, totale: 81000 },
  debiti: { finanziamentoSoci: 1000, klarna: 50.31, totale: 1050.31 },
  prezzi: { icare: 179, ishop: 129, ipartner: 799, successFeeMedia: 3000 },
  scenari: {
    prudente: { icare: 200, ishop: 40, ipartner: 4, pratiche: 12, multiplo: 3 },
    base: { icare: 500, ishop: 150, ipartner: 10, pratiche: 36, multiplo: 3 },
    ottimista: { icare: 1200, ishop: 400, ipartner: 25, pratiche: 72, multiplo: 4 },
  },
};
// ---- avanzamento dei lavori (percentuali dichiarate, aggiornate a mano quando si chiude un blocco) ----
const LAVORI = [
  ['Piattaforma CAReAuctions (aste, iCARe, iDati)', 92],
  ['Feed dati (321k lotti, 22 software cloud)', 95],
  ['SEO Italia (A chiuso, B in corso)', 55],
  ['SEO mondo (8 lingue, C avviata)', 20],
  ['iShop (struttura Emergent, dati e link nostri)', 35],
  ['Affiliazioni (programmi, /vai, click)', 40],
  ['Pagamenti e abbonamenti', 55],
  ['Automazioni e QA (cloud, 2 report/giorno)', 85],
  ['Secondo Cervello e memoria', 90],
  ['Marchi e affidabilità legale', 60],
];

const pct = (a, b) => (b ? Math.round((a - b) / b * 1000) / 10 : null);
const nf = (n) => Number(n || 0).toLocaleString('it-IT');
const pctTxt = (v) => (v === null ? 'n/d' : (v > 0 ? '+' : '') + v.toLocaleString('it-IT') + '%');
const oraLocale = () => new Date().toLocaleString('it-IT', { timeZone: 'Europe/Rome' });
const oggiRoma = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' }); // AAAA-MM-GG

/** età in giorni fra una data AAAA-MM-GG e oggi (Roma) */
function etaGiorni(data) {
  if (!data) return null;
  const a = Date.parse(data + 'T12:00:00Z'), b = Date.parse(oggiRoma() + 'T12:00:00Z');
  if (!isFinite(a) || !isFinite(b)) return null;
  return Math.max(0, Math.round((b - a) / 86400000));
}

// ---- fonte 1: richieste totali (Cloudflare RUM via worker) ----
async function rum() {
  if (!K) return { fonte: 'Cloudflare Web Analytics (RUM)', errore: 'REGIA_KEY assente' };
  try {
    const r = await fetch(WORKER, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ azione: 'visite-rum', chiave: K }), signal: AbortSignal.timeout(45000) });
    const j = await r.json();
    if (!j || !j.dati || !j.dati.giorni) return { fonte: 'Cloudflare Web Analytics (RUM)', errore: (j && (j.errore || j.stato)) || 'dati assenti' };
    const g = j.dati.giorni || {};
    const chiavi = Object.keys(g).sort();
    const pv = chiavi.map((k) => Number(g[k].pv || 0));
    return {
      fonte: 'Cloudflare Web Analytics (RUM)', giorno: chiavi[chiavi.length - 1] || null,
      pvOggi: pv.length ? pv[pv.length - 1] : 0,
      visiteOggi: chiavi.length ? Number(g[chiavi[chiavi.length - 1]].visite || 0) : 0,
      pvIeri: pv.length > 1 ? pv[pv.length - 2] : 0,
      visiteIeri: chiavi.length > 1 ? Number(g[chiavi[chiavi.length - 2]].visite || 0) : 0,
      ultimi7: chiavi.slice(-7).map((k) => Number(g[k].pv || 0)),
      giorniMisurati: chiavi.length,
      totalePv: j.dati.totale ? j.dati.totale.pv : null,
      totaleVisite: j.dati.totale ? j.dati.totale.visite : null,
      errore: null,
    };
  } catch (e) {
    return { fonte: 'Cloudflare Web Analytics (RUM)', errore: (e && e.message) || 'rete' };
  }
}

// ---- fonte 2: visite umane (PostHog 330135) ----
const PH_QUERY = "SELECT toDate(timestamp) AS d, count() AS pv, uniq(distinct_id) AS persone, uniq(properties.$session_id) AS sessioni FROM events WHERE event = '$pageview' AND timestamp >= now() - INTERVAL 30 DAY GROUP BY d ORDER BY d";
async function posthog() {
  if (!PH_KEY) return { fonte: 'PostHog 330135 (visite umane)', errore: 'POSTHOG_API_KEY assente' };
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
      if (!rows.length) return { fonte: 'PostHog 330135 (visite umane)', errore: 'nessuna riga' };
      const giorni = {};
      for (const row of rows) {
        const d = String(row[0] || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
        giorni[d] = { pv: Number(row[1] || 0), persone: Number(row[2] || 0), sessioni: Number(row[3] || 0) };
      }
      const chiavi = Object.keys(giorni).sort();
      const u = chiavi[chiavi.length - 1] || null, i = chiavi[chiavi.length - 2] || null;
      return {
        fonte: 'PostHog 330135 (visite umane, solo chi accetta i cookie)', host,
        giorno: u, personeOggi: u ? giorni[u].persone : 0, pvOggi: u ? giorni[u].pv : 0, sessioniOggi: u ? giorni[u].sessioni : 0,
        personeIeri: i ? giorni[i].persone : 0, pvIeri: i ? giorni[i].pv : 0,
        settimana: chiavi.slice(-7).reduce((s, k) => ({ persone: s.persone + giorni[k].persone, pv: s.pv + giorni[k].pv, sessioni: s.sessioni + giorni[k].sessioni }), { persone: 0, pv: 0, sessioni: 0 }),
        giorniMisurati: chiavi.length, errore: null,
      };
    } catch (e) { ultimoErrore = (e && e.message) || 'rete'; }
  }
  return { fonte: 'PostHog 330135 (visite umane)', errore: ultimoErrore };
}

function leggiStato() { try { return JSON.parse(fs.readFileSync(STATO, 'utf8')); } catch (e) { return null; } }

function valutazione() {
  const v = VAL;
  const costo = v.ricostruzione.totale;
  const societa = Math.round((costo - v.debiti.totale) * 100) / 100;
  const scen = {};
  for (const [nome, s] of Object.entries(v.scenari)) {
    const ricavo = s.icare * v.prezzi.icare + s.ishop * v.prezzi.ishop + s.ipartner * v.prezzi.ipartner + s.pratiche * v.prezzi.successFeeMedia;
    scen[nome] = { ricavoAnno5: ricavo, multiplo: s.multiplo, valore: ricavo * s.multiplo };
  }
  return { metodo: 'costo di ricostruzione per il costruito; scenari di ricavo ×3-4 per la proiezione a 5 anni (assunzioni dichiarate, non promesse)', costoRicostruzione: costo, debiti: v.debiti.totale, valoreSocietaOggi: societa, scenari5Anni: scen };
}

(async () => {
  const cf = await rum();
  const ph = await posthog();
  const etaCf = etaGiorni(cf.giorno);
  const etaPh = etaGiorni(ph.giorno);
  const fermi = [];
  if (etaCf === null) fermi.push('Cloudflare (nessun giorno)'); else if (etaCf > SOGLIA_FERMO_GIORNI) fermi.push('Cloudflare fermo al ' + cf.giorno);
  if (etaPh === null) fermi.push('PostHog (non disponibile)'); else if (etaPh > SOGLIA_FERMO_GIORNI) fermi.push('PostHog fermo al ' + ph.giorno);

  const prec = leggiStato();
  const reportPrec = prec && prec.ultimoReport ? prec.ultimoReport : null;
  const media7 = cf.ultimi7 && cf.ultimi7.length ? Math.round(cf.ultimi7.reduce((a, b) => a + b, 0) / cf.ultimi7.length) : 0;
  const report = {
    quando: new Date().toISOString(),
    fontiSeparate: true,
    limite: 'le due fonti non si sommano: PostHog conta le persone che accettano i cookie, Cloudflare conta tutte le richieste (bot e prerender compresi)',
    cloudflare: { giorno: cf.giorno, etaGiorni: etaCf, pv: cf.pvOggi, visite: cf.visiteOggi, pvIeri: cf.pvIeri, visiteIeri: cf.visiteIeri, media7, totalePv: cf.totalePv, totaleVisite: cf.totaleVisite, giorniMisurati: cf.giorniMisurati, errore: cf.errore, vsGiornoPrima: { pv: pct(cf.pvOggi, cf.pvIeri), visite: pct(cf.visiteOggi, cf.visiteIeri) }, vsReportPrecedente: reportPrec && reportPrec.cloudflare ? { pv: pct(cf.pvOggi, reportPrec.cloudflare.pv), visite: pct(cf.visiteOggi, reportPrec.cloudflare.visite) } : { pv: null, visite: null } },
    posthog: { giorno: ph.giorno, etaGiorni: etaPh, persone: ph.personeOggi, pv: ph.pvOggi, sessioni: ph.sessioniOggi, personeIeri: ph.personeIeri, settimana: ph.settimana, giorniMisurati: ph.giorniMisurati, errore: ph.errore },
    fontiFerme: fermi,
    valutazione: valutazione(),
    lavori: LAVORI,
  };
  const storico = ((prec && prec.report) || []).concat([report]).slice(-60);
  const nuovo = { aggiornato: new Date().toISOString(), ultimoReport: report, report: storico };
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(STATO, JSON.stringify(nuovo, null, 1));

  const V = report.valutazione;
  const righe = [];
  righe.push('CARe — rapporto visite · ' + oraLocale());
  righe.push('');
  righe.push('VISITE UMANE — PostHog 330135 (solo chi accetta i cookie)');
  if (ph.errore) {
    righe.push('- NON DISPONIBILE: ' + ph.errore);
    righe.push('- per attivarla serve la chiave PostHog (secret POSTHOG_API_KEY, progetto 330135)');
  } else {
    righe.push('- Ultimo giorno (' + ph.giorno + (etaPh ? ', ' + etaPh + ' giorni fa' : '') + '): ' + nf(ph.personeOggi) + ' persone · ' + nf(ph.pvOggi) + ' pagine viste · ' + nf(ph.sessioniOggi) + ' sessioni');
    righe.push('- Ieri: ' + nf(ph.personeIeri) + ' persone');
    righe.push('- Ultimi 7 giorni: ' + nf(ph.settimana.persone) + ' persone · ' + nf(ph.settimana.pv) + ' pagine viste · ' + nf(ph.settimana.sessioni) + ' sessioni');
  }
  righe.push('');
  righe.push('RICHIESTE TOTALI — Cloudflare Web Analytics (bot, prerender e monitor compresi)');
  if (cf.errore) {
    righe.push('- NON DISPONIBILE: ' + cf.errore);
  } else {
    righe.push('- Ultimo giorno (' + cf.giorno + (etaCf ? ', ' + etaCf + ' giorni fa' : '') + '): ' + nf(cf.pvOggi) + ' pagine viste · ' + nf(cf.visiteOggi) + ' visite');
    righe.push('- Doppia percentuale: vs giorno prima ' + pctTxt(report.cloudflare.vsGiornoPrima.pv) + ' · vs report precedente ' + pctTxt(report.cloudflare.vsReportPrecedente.pv));
    righe.push('- Totale cumulato: ' + nf(cf.totalePv) + ' pagine viste · ' + nf(cf.totaleVisite) + ' visite');
    righe.push('- Media ultimi 7 giorni: ' + nf(media7) + ' pagine viste/giorno');
  }
  righe.push('- NOTA: le due fonti NON si sommano. Cloudflare conta le richieste, PostHog le persone che hanno accettato i cookie.');
  if (fermi.length) { righe.push(''); righe.push('ATTENZIONE — FONTI FERME: ' + fermi.join(' · ')); }
  righe.push('');
  righe.push('VALORE');
  righe.push('- Costruito (costo di ricostruzione): ' + nf(V.costoRicostruzione) + ' EUR');
  righe.push('- Società oggi (patrimoniale, debiti ' + nf(V.debiti) + '): ' + nf(V.valoreSocietaOggi) + ' EUR');
  for (const [k, s] of Object.entries(V.scenari5Anni)) righe.push('- 5 anni · ' + k + ': ricavo anno 5 ' + nf(s.ricavoAnno5) + ' EUR · valore ' + nf(s.valore) + ' EUR (×' + s.multiplo + ')');
  righe.push('');
  righe.push('AVANZAMENTO');
  for (const [n, p] of LAVORI) righe.push('- ' + n + ': ' + p + '%');
  const mediaLav = Math.round(LAVORI.reduce((s, x) => s + x[1], 0) / LAVORI.length * 10) / 10;
  righe.push('- Media complessiva: ' + mediaLav + '%');
  righe.push('');
  righe.push('— rapporto automatico CARe (cloud, due volte al giorno)');
  const body = righe.join('\n');
  fs.writeFileSync(QUADRO, body + '\n');
  console.log(body);

  // ---- oggetto: se una fonte è ferma, l'oggetto NON mostra numeri che sembrano di oggi ----
  let subject;
  if (fermi.length) {
    const dataFermo = [cf.giorno, ph.giorno].filter(Boolean).sort().pop() || 'n/d';
    subject = 'CARe — rapporto visite · DATI FERMI dal ' + dataFermo.split('-').reverse().join('/');
  } else {
    subject = 'CARe — visite umane ' + nf(ph.personeOggi) + ' persone (ultimo giorno) · richieste Cloudflare ' + nf(cf.pvOggi) + ' pv';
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
    console.log(s.id ? 'EMAIL INVIATA · id ' + s.id + ' · oggetto: ' + subject : 'invio fallito: ' + JSON.stringify(s));
  } else {
    console.log('(secret Gmail assenti: rapporto scritto in visite/QUADRO.md)');
  }
})().catch((e) => { console.error('errore:', e && e.message); process.exit(1); });
