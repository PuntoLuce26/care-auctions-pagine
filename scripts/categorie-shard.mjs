// categorie-shard.mjs — conta e shardizza gli immobiliari per categoria, da tutti i file regionali.
// Scrive: feed/categorie.json (totali per gruppo + dettaglio + scarto) e feed/cat-<gruppo>-<n>.json
import { writeFile, mkdir } from 'node:fs/promises';
const RAW = 'https://raw.githubusercontent.com/PuntoLuce26/care-auctions-pagine/main/feed';
const COMPLETO = process.argv.includes('--completo');
// 30/11/2026 — STADERA 3 (ordine di Gianluca): shard con id+titolo+prezzo+città+data+URL FOTO.
// Le foto NON stanno nei file regionali (campo foto vuoto): vivono in feed/foto-procedure.json
// e coprono ~1,8% dei lotti. Si caricano una volta e si agganciano per id.
// 30/11/2026 (strada a, ordine di Gianluca): le foto ricavate dalle perizie stanno in
// feed/foto-ricavate.json e in feed/foto-procedure.json con id di tipo SLUG; il suffisso numerico
// finale corrisponde all'id del lotto nel feed. Si aggancia PER SUFFISSO: copertura misurata
// ~4,4% dei lotti (710 su 16.000 nel campione). Se il suffisso non corrisponde, la foto resta null.
let FOTO = {};
let FOTO_N = 0;
if (COMPLETO) {
  for (const nome of ['foto-ricavate.json', 'foto-procedure.json']) {
    try {
      const fp = await (await fetch(RAW + '/' + nome)).json();
      for (const x of (Array.isArray(fp) ? fp : [])) {
        const url = Array.isArray(x.foto) && x.foto.length ? x.foto[0] : null;
        if (!url) continue;
        const m = /(\d{6,})$/.exec(String(x.id));
        if (!m) continue;
        if (!FOTO[m[1]]) { FOTO[m[1]] = url; FOTO_N++; }
      }
    } catch (e) { /* senza mappa si pubblica senza foto, dichiarandolo */ }
  }
}
const GRUPPI = {
  residenziale: ['APPARTAMENTO','ABITAZIONE','VILLA','VILLINO','CASA','CASALE','RUDERE','LOFT','ATTICO','MONOLOCALE','BILOCALE','TRILOCALE','QUADRILOCALE','CONDOMINIO','PALAZZO'],
  commerciale: ['NEGOZIO','NEGOZI','UFFICIO','CAPANNONE','MAGAZZINO','MAGAZZINI','DEPOSITO','LABORATORIO','ALBERGO','HOTEL','RISTORANTE','FABBRICATI_COMMERCIALI','FABBRICATO_COMMERCIALE','FABBRICATI_COSTRUITI_PER_ESIGENZE_IND','AUTORIMESSA','GARAGE','POSTO_AUTO','BOX'],
  terreno: ['TERRENO','TERRENI','SEMINATIVO','AGRICOLO','BOSCO','PASCOLO','INCOLTO','EDIFICABILE'],
};
const gruppoDi = (cat) => {
  const c = String(cat || '').toUpperCase();
  if (!c) return 'altro';
  for (const g of ['terreno','commerciale','residenziale'])
    for (const p of GRUPPI[g]) if (c === p || c.startsWith(p + '_')) return g;
  return 'altro';
};
const get = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(u + ' ' + r.status); return r.json(); };
const idx = await get(RAW + '/indice.json');
const perCat = {}, perGruppo = { residenziale: 0, commerciale: 0, terreno: 0, altro: 0 };
const out = { residenziale: [], commerciale: [], terreno: [], altro: [] };
let letti = 0, errori = [];
for (const [regione, meta] of Object.entries(idx.regioni || {})) {
  for (const f of (meta.filesImm || [])) {
    let arr;
    try { arr = await get(RAW + '/' + f); } catch (e) { errori.push(f); continue; }
    for (const a of arr) {
      letti++;
      const cat = String(a.cat || '');
      perCat[cat] = (perCat[cat] || 0) + 1;
      const g = gruppoDi(cat);
      perGruppo[g]++;
      // leggero (default): solo id — i dettagli si chiedono all'API per id.
      // con --completo: anche i campi che servono a disegnare la lista (pesa ~53 MB in totale).
      out[g].push(COMPLETO
        ? { i: String(a.id), t: String(a.titolo || '').slice(0, 90), p: a.prezzoBase ?? null, ci: a.citta || '', d: a.dataAsta || null, f: FOTO[String(a.id)] || FOTO[String(a.id).replace(/^0+/,'')] || null, c: cat }
        : String(a.id));
    }
  }
}
await mkdir('/tmp/catshards', { recursive: true });
const PER = 5000;
const files = {};
for (const [g, lista] of Object.entries(out)) {
  let n = 0;
  for (let i = 0; i < lista.length; i += PER) {
    n++;
    const nome = `cat-${g}-${n}.json`;
    const contenuto = JSON.stringify({ gruppo: g, parte: n, totale: lista.length, completo: COMPLETO, record: lista.slice(i, i + PER) });
    await writeFile('/tmp/catshards/' + nome, contenuto);
    files[nome] = Buffer.byteLength(contenuto);
  }
}
const totale = letti;
const scarto = (idx.immobiliari || 0) - totale;
const top = Object.entries(perCat).sort((a, b) => b[1] - a[1]).slice(0, 25);
const indiceCat = { generato: new Date().toISOString(), fonte: RAW + '/indice.json',
  dichiaratoImmobiliari: idx.immobiliari || null, contati: totale, scarto,
  gruppi: perGruppo, categorieDistinte: Object.keys(perCat).length, top,
  shard: files, fotoInMappa: FOTO_N, formato: COMPLETO ? (FOTO_N === 0 ? 'record completi, foto non disponibili (mappa foto-procedure con id non combacianti)' : 'record completi con foto dove disponibili') : 'soli id', nota: scarto === 0 ? 'conteggio uguale all indice' : `scarto di ${scarto} fra indice (${idx.immobiliari}) e record letti (${totale})` };
await writeFile('/tmp/catshards/categorie.json', JSON.stringify(indiceCat, null, 1));
console.log(JSON.stringify({ letti: totale, gruppi: perGruppo, scarto, errori: errori.length, shard: Object.keys(files).length,
  byteShard: Object.values(files).reduce((a, b) => a + b, 0) }, null, 1));
