#!/usr/bin/env node
/** Uptime probe: una misura ogni 15 min, storico 7 giorni su R2 stato/uptime/stato.json. */
import fs from 'node:fs';
import { leggiStato, pubblicaStato } from './stato-pubblica.mjs';
const BASE = process.env.BASE || 'https://careauctions.co';
const letto = await leggiStato('uptime/stato.json');
const storico = letto.ok && letto.json ? letto.json : { checks: [] };
const t0 = Date.now();
let status = 0, qa = null;
try {
  const r = await fetch(BASE + '/?uptime=' + Date.now(), { headers: { 'User-Agent': 'CARe-uptime/1.0' }, signal: AbortSignal.timeout(15000) });
  status = r.status;
} catch { status = 0; }
// 01/01/2027 — /qa/stato.json e' 410 per scelta dal 16/11: qui si legge l'oggetto R2
// (stato/qa/stato.json), non la rotta pubblica. Prima qaHigh/qaCritical restavano null in silenzio.
try {
  const l = await leggiStato('qa/stato.json');
  if (l.ok && l.json) qa = l.json;
} catch {}
const ms = Date.now() - t0;
const checks = [...(storico.checks || []), { ts: new Date().toISOString(), status, ms, qaHigh: qa?.summary?.high ?? null, qaCritical: qa?.summary?.critical ?? null }]
  .filter(c => Date.now() - new Date(c.ts).getTime() < 7 * 86400000).slice(-1000);
const out = { aggiornato: new Date().toISOString(), finestraGiorni: 7, checks };
fs.writeFileSync('/tmp/uptime-probe.json', JSON.stringify(out, null, 2) + '\n');
const res = await pubblicaStato('/tmp/uptime-probe.json', { chiave: 'uptime/stato.json', verifica: true });
console.log(JSON.stringify({ ok: true, status, ms, checks: checks.length, chiave: res.chiave }));
