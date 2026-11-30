#!/usr/bin/env node
// categorie-shard.mjs — SHARD DI CATEGORIA (dall'1/12 due set, ordine di Gianluca del 30/11 16:31).
//
// SET PRINCIPALE (default, feed/categorie.json + feed/cat-*.json):
//   SOLO LE ASTE DA SVOLGERE (dataAsta >= oggi): è quello che l'app carica quando l'utente
//   cerca per categoria senza luogo. Pesa ~2,7 MB invece di 39 MB.
// ARCHIVIO (feed/archivio/categorie-completo.json + feed/archivio/cat-*.json):
//   TUTTE le 270.681 schede immobiliari, comprese le aste passate. NON si carica mai da solo:
//   l'app lo chiede solo su richiesta esplicita dell'utente («mostra anche le aste concluse»).
//
// Campi per record: i id · t titolo (90 car.) · p prezzo base · ci città · d data asta · f foto · c categoria
// Foto: agganciate per SUFFISSO NUMERICO dell'id da feed/foto-ricavate.json + feed/foto-procedure.json
// (le mappe usano slug: l'incrocio diretto dà 0, il suffisso funziona).
import fs from 'node:fs';
import path from 'node:path';

const RAW = 'https://raw.githubusercontent.com/PuntoLuce26/care-auctions-pagine/main/feed';
const OUT_DEF = process.env.CAT_OUT_DEF || '/tmp/catshards';
const OUT_ARC = process.env.CAT_OUT_ARC || '/tmp/catarchivio';
const PER = 5000;

const GRUPPI = {
  residenziale: ['APPARTAMENTO','ABITAZIONE','VILLA','VILLINO','CASALE','CASTELLO','PALAZZO','RUSTICO','STABILE','IMMOBILE_RESIDENZIALE','ALLOGGIO','ATTICO','LOFT','BIFAMILIARE','TRIFAMILIARE','QUADRIFAMILIARE','UNITA_ABITATIVA','CASA','ABITAZIONE_TIPO_CIV','ABITAZIONE_TIPO_ECO','ABITAZIONE_TIPO_POP','ABITAZIONE_TIPO_LUS','ABITAZIONE_TIPO_SIGN','ABITAZIONE_TIPO_ULT','ABITAZIONE_TIPO_RUR','ABITAZIONE_TIPO_ALT'],
  commerciale: ['NEGOZIO','UFFICIO','MAGAZZINO','CAPANNONE','FABBRICATI_COMMERCIALI','IMMOBILE_COMMERCIALE','LABORATORIO','ALBERGO','PENSIONE','HOTEL','BAR','RISTORANTE','DISCOTECA','CINEMA','TEATRO','SUPERMERCATO','CENTRO_COMMERCIALE','STABILIMENTO','OPIFICIO','ARTIGIANALE','COMMERCIALE','BENI_COMMERCIALI'],
  terreno: ['TERRENO','TERRENI','AGRICOLO','BOSCHIVO','PASCOLO','SEMINATIVO','FRUTTETO','VIGNETO','ORTO','AREA_EDIFICABILE','LOTTO_EDIFICABILE','EDIFICABILE','TERRENO_AGRICOLO','TERRENO_EDIFICABILE','QUOTA_TERRENO'],
  altro: []
};
const PREFISSI = [
  ['residenziale', /^(APPARTAMENT|ABITAZION|VILL|CASAL|CASTELL|PALAZZ|RUSTIC|STABIL|ALLOGG|ATTIC|LOFT|BIFAMILIAR|TRIFAMILIAR|QUADRIFAMILIAR|IMMOBILE_RESID|CASA|UNITA_ABITATIVA|BOX|SOFFITT|CANTIN|MANSARD)/],
  ['commerciale', /^(NEGOZ|UFFIC|MAGAZZ|CAPANNON|FABBRICATI_COMM|IMMOBILE_COMM|LABORATOR|ALBERG|PENSION|HOTEL|BAR|RISTORANT|DISCOTEC|CINEMA|TEATRO|SUPERMERC|CENTRO_COMM|STABILIMENT|OPIFIC|ARTIGIAN|COMMERCIAL|BENI_COMM)/],
  ['terreno', /^(TERREN|AGRICOL|BOSCHIV|PASCOL|SEMINATIV|FRUTTET|VIGNET|ORTO|AREA_EDIFICAB|LOTTO_EDIFICAB|EDIFICAB|QUOTA_TERREN)/]
];
function gruppoDi(cat) {
  const C = String(cat || '').toUpperCase();
  if (!C) return 'altro';
  for (const [g, re] of PREFISSI) if (re.test(C)) return g;
  return 'altro';
}
const OGGI = new Date().toISOString().slice(0, 10);

async function get(u) {
  const r = await fetch(u);
  if (!r.ok) throw new Error(`${u} → ${r.status}`);
  return r.json();
}

const idx = await get(RAW + '/indice.json');
const regioni = idx.regioni || {};
let fileImm = [];
for (const r of Object.keys(regioni)) fileImm.push(...(regioni[r].filesImm || []));
fileImm = [...new Set(fileImm)];

// FOTO per suffisso numerico
const FOTO = {};
for (const nome of ['foto-ricavate.json', 'foto-procedure.json']) {
  try {
    for (const x of await get(RAW + '/' + nome)) {
      const url = Array.isArray(x.foto) && x.foto.length ? x.foto[0] : null;
      if (!url) continue;
      const m = /(\d{6,})$/.exec(String(x.id));
      if (m && !FOTO[m[1]]) FOTO[m[1]] = url;
    }
  } catch (e) { console.error('  foto ' + nome + ': ' + e.message); }
}

const aperte = { residenziale: [], commerciale: [], terreno: [], altro: [] };
const tutte = { residenziale: [], commerciale: [], terreno: [], altro: [] };
const catCount = new Map();
let letti = 0, errori = 0, conFoto = 0;

for (const f of fileImm) {
  let arr;
  try { arr = await get(RAW + '/' + f); } catch (e) { errori++; continue; }
  for (const a of arr) {
    const cat = String(a.cat || '').toUpperCase();
    if (!cat) continue;
    letti++;
    catCount.set(cat, (catCount.get(cat) || 0) + 1);
    const g = gruppoDi(cat);
    const fu = FOTO[String(a.id)] || null;
    if (fu) conFoto++;
    const rec = { i: String(a.id), t: String(a.titolo || '').slice(0, 90), p: a.prezzoBase ?? null,
                  ci: a.citta || '', d: a.dataAsta || null, f: fu, c: cat };
    tutte[g].push(rec);
    if (rec.d && rec.d >= OGGI) aperte[g].push(rec);
  }
}

function scrivi(dest, gruppi, extra) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  const files = {};
  let byte = 0, record = 0;
  const shardMap = {};
  for (const g of Object.keys(gruppi)) {
    const lista = gruppi[g];
    record += lista.length;
    const n = Math.max(1, Math.ceil(lista.length / PER));
    for (let i = 0; i < n; i++) {
      const parte = lista.slice(i * PER, (i + 1) * PER);
      const nome = `cat-${g}-${i + 1}.json`;
      const contenuto = JSON.stringify({ gruppo: g, parte: i + 1, parti: n, totale: lista.length, record: parte });
      fs.writeFileSync(path.join(dest, nome), contenuto);
      // byte REALI, non lunghezza della stringa: i caratteri accentati e l'euro valgono 2 byte
      // in UTF-8 e 1 in una stringa JS (il primo manifesto dichiarava 2.554.340 B contro 2.572.706 reali)
      const nByte = Buffer.byteLength(contenuto, 'utf8');
      byte += nByte;
      files[nome] = nByte;
    }
    shardMap[g] = { file: n, record: lista.length };
  }
  const manifest = Object.assign({
    generato: new Date().toISOString(),
    fonte: 'feed del sito (indice.json → file regionali immobiliari)',
    modalita: extra.modalita,
    nota: extra.nota,
    contati: letti,
    scarto: extra.dichiarato ? letti - extra.dichiarato : 0,
    dichiaratoImmobiliari: extra.dichiarato ?? null,
    record: record,
    gruppi: Object.fromEntries(Object.entries(gruppi).map(([k, v]) => [k, v.length])),
    categorieDistinte: catCount.size,
    fotoInMappa: Object.keys(FOTO).length,
    recordConFoto: conFoto,
    shard: files,
    mappa: shardMap,
    byteTotali: byte
  }, extra.campi);
  fs.writeFileSync(path.join(dest, 'categorie.json'), JSON.stringify(manifest, null, 2));
  return { manifest, file: Object.keys(files).length, byte: byte + Buffer.byteLength(JSON.stringify(manifest, null, 2), 'utf8'), record };
}

const a = scrivi(OUT_DEF, aperte, {
  modalita: 'solo-aste-da-svolgere',
  nota: `Solo le aste con data >= ${OGGI}: è il set che l'app carica di default per la ricerca per categoria senza luogo. Il set completo è in feed/archivio/ (si carica solo su richiesta dell'utente).`,
  dichiarato: idx.immobiliari,
  campi: {}
});
const b = scrivi(OUT_ARC, tutte, {
  modalita: 'archivio-completo',
  nota: 'Tutte le schede immobiliari, comprese le aste già svolte. NON si carica da solo: solo su richiesta esplicita dell utente.',
  dichiarato: idx.immobiliari,
  campi: {}
});
console.log(JSON.stringify({
  letti, errori, conFoto, categorie: catCount.size,
  default: { file: a.file, record: a.record, byte: a.byte, gruppi: a.manifest.gruppi },
  archivio: { file: b.file, record: b.record, byte: b.byte, gruppi: b.manifest.gruppi },
  scarto: a.manifest.scarto
}, null, 1));
