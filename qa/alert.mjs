#!/usr/bin/env node
/* QA email-alert: riceve gli allarmi dal mail-qa, li registra e attiva i soccorsi noti. */
import fs from 'node:fs';
import path from 'node:path';
const AI = JSON.parse(process.env.AI_ALERT_JSON || '{}');
const AI_ANOM = Array.isArray(AI.anomalie) ? AI.anomalie : [];
const A = JSON.parse(process.env.ALERT_JSON || '{}');
const alerts = A.alerts || [];
const REPO_LAVORO = process.env.GITHUB_REPOSITORY || 'PuntoLuce26/care-auctions-pagine';
// 23/12/2026 — Gli allarmi NON si scrivono più sulle issue del repo pubblico (sorgente di
// GitHub Pages e della raw letta dall'edge): vivono nel repo privato PuntoLuce26/care-qa.
// Le Issues del repo pubblico sono disabilitate; il tracciamento interno continua qui.
const REPO = process.env.QA_REPO || 'PuntoLuce26/care-qa';
const GIORNO = new Date().toISOString().slice(0, 10);
const GH = process.env.GITHUB_TOKEN;
const RUN = process.env.GITHUB_RUN_ID || '';
const api = async (u, opt = {}) => { const r = await fetch('https://api.github.com' + u, { ...opt, headers: { Authorization: 'Bearer ' + GH, Accept: 'application/vnd.github+json', 'User-Agent': 'care-qa-alert', 'Content-Type': 'application/json', ...(opt.headers || {}) } }); return { status: r.status, text: await r.text() }; };
// 23/12/2026 — un solo thread al giorno per tipo: se esiste già si commenta, non si duplica.
const apriOAggiungi = async (titolo, corpo) => {
  const l = await api('/repos/' + REPO + '/issues?state=open&per_page=100');
  let esistente = null;
  try { const a = JSON.parse(l.text); if (Array.isArray(a)) esistente = a.find(i => String(i.title || '').startsWith(titolo)); } catch (e) {}
  if (esistente) return api('/repos/' + REPO + '/issues/' + esistente.number + '/comments', { method: 'POST', body: JSON.stringify({ body: corpo }) });
  return api('/repos/' + REPO + '/issues', { method: 'POST', body: JSON.stringify({ title: titolo, body: corpo }) });
};
(async () => {
  fs.mkdirSync(path.join(process.cwd(), 'qa', 'out'), { recursive: true });
  fs.writeFileSync(path.join(process.cwd(), 'qa', 'out', 'alert.json'), JSON.stringify(A, null, 2));
  const azioni = [];
  for (const a of alerts) {
    let z = '';
    if (a.componente === 'pages') { const r = await api('/repos/' + REPO + '/pages/builds', { method: 'POST', body: '{}' }); z = 'rebuild Pages HTTP ' + r.status; }
    else if (a.componente === 'prerender') { const r = await api('/repos/' + REPO + '/actions/workflows/prerender.yml/dispatches', { method: 'POST', body: JSON.stringify({ ref: 'main' }) }); z = 'dispatch prerender HTTP ' + r.status; }
    else if (a.componente === 'feed') { const r = await api('/repos/' + REPO + '/actions/workflows/feed-sync.yml/dispatches', { method: 'POST', body: JSON.stringify({ ref: 'main' }) }); z = 'dispatch feed-sync HTTP ' + r.status; }
    else if (a.componente === 'app-ci') { const r = await api('/repos/PuntoLuce26/care-aste-app/actions/workflows/ci.yml/dispatches', { method: 'POST', body: JSON.stringify({ ref: 'main' }) }); z = 'dispatch app-ci HTTP ' + r.status; }
    else if (a.componente === 'guardiano' || a.componente === 'edge' || a.componente === 'emergent') { z = 'QA crawl + issue (serve intervento)'; }
    else { z = 'QA crawl + issue'; }
    azioni.push({ componente: a.componente, gravita: a.gravita, oggetto: a.oggetto, azione: z });
  }
  const body = '## Allarmi mail ricevuti dal QA\n\n' + alerts.map((a, i) => `${i + 1}. **${a.gravita}** · ${a.componente} · ${a.oggetto}\n   da ${a.da} · ${a.data}${a.link ? ' · ' + a.link : ''}`).join('\n') + '\n\n## Azioni\n\n' + azioni.map(a => `- ${a.componente}: ${a.azione}`).join('\n') + '\n\nQA run: https://github.com/' + REPO_LAVORO + '/actions/runs/' + RUN;
  const r = alerts.length ? await apriOAggiungi('[QA] Allarme mail — ' + GIORNO, body) : { status: 'nessuna issue (se non ci sono allarmi non si apre una issue)' };
  console.log(JSON.stringify({ alerts: alerts.length, azioni, issue: r.status }));
  if (AI_ANOM.length) {
    const aiBody = '## AI Sentinel — anomalie rilevate\n\n' + AI_ANOM.map((a, i) => `${i + 1}. **${a.gravita || 'high'}** · ${a.componente || 'ai'} · ${a.oggetto || ''}`).join('\n') + '\n\nRun: https://github.com/' + REPO_LAVORO + '/actions/runs/' + RUN + '\n\nIl QA e\' stato attivato: crawl, fix rules e issue.';
    const ar = await apriOAggiungi('[QA] Allarme AI — ' + GIORNO, aiBody);
    console.log(JSON.stringify({ aiAnomalie: AI_ANOM.length, issue: ar.status }));
  }
})().catch(e => { console.error('QA ALERT ERRORE', e.message); process.exit(1); });
