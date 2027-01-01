// QA CAReAuctions — crawler con Playwright.
// Simula un utente: apre le pagine, clicca solo elementi sicuri, compila i form senza inviarli,
// controlla immagini, link, errori JavaScript e risposte HTTP. Non compra, non paga, non invia.
import { chromium, firefox, webkit } from 'playwright';
import {
  BASE, ORIGIN, WAIT, NAV_TIMEOUT, LINK_LIMIT, FAST, FAST_ROUTES, ROUTES, SMOKE_ROUTES, MOBILE_ROUTES,
  VIEWPORTS, SAFE_CLICK, DANGER_CLICK, SAFE_FIELD, QA_TEXT, QA_EMAIL, LINK_SKIP, SEO_CHECKS
} from './config.mjs';
import { buildHash, fetchJson, fetchText, makeIssue, sameOrigin, short, ageHours } from './lib.mjs';

// 18/11/2026 — WHITELIST TECNICA (non un silenziamento): il beacon RUM di Cloudflare
// (`https://careauctions.co/cdn-cgi/rum`, `cloudflareinsights.com`) lo inietta il NOSTRO edge:
// non è una risorsa della pagina e non è un guasto del sito. Va escluso dal conteggio delle
// risorse ≥400 e dagli errori di console che lo riguardano — ma SOLO lui.
const BEACON = /cdn-cgi|cloudflareinsights/i;

const UA = 'CARe-QA/1.0 (+https://careauctions.co)';  // 18/11/2026 — il QA si firma: non deve piu' contarsi come un visitatore Chrome/macOS (le visite RUM erano per il 96% i nostri crawler)

async function launch(browserName) {
  const type = { chromium, firefox, webkit }[browserName];
  if (!type) throw new Error('browser sconosciuto: ' + browserName);
  const opts = { headless: true };
  if (browserName === 'chromium' && process.env.CHROME_PATH) opts.executablePath = process.env.CHROME_PATH;
  return type.launch(opts);
}

function ctxOpts(vp) {
  return {
    viewport: { width: vp.width, height: vp.height },
    userAgent: UA,
    isMobile: !!vp.isMobile,
    hasTouch: !!vp.hasTouch,
    deviceScaleFactor: vp.deviceScaleFactor || 1,
    locale: 'it-IT',
    ignoreHTTPSErrors: false
  };
}

async function safeClick(page, collected) {
  const candidates = await page.$$('button, [role="tab"], [aria-expanded="false"], details > summary');
  let tried = 0;
  for (const el of candidates) {
    if (tried >= 4) break;
    let text = '';
    try { text = ((await el.innerText()) || (await el.getAttribute('aria-label')) || (await el.getAttribute('title')) || '').trim(); } catch (e) {}
    if (!text || text.length > 60) continue;
    if (DANGER_CLICK.test(text)) continue;
    const role = (await el.getAttribute('role')) || '';
    if (!SAFE_CLICK.test(text) && !/tab/.test(role)) continue;
    try {
      if (!(await el.isVisible())) continue;
      if (await el.isDisabled().catch(() => false)) continue;
      const before = page.url();
      await el.click({ timeout: 2500 });
      await page.waitForTimeout(250);
      tried++;
      if (page.url() !== before) break;
    } catch (e) {
      const msg = String(e.message || '');
      if (/Timeout|intercepts pointer events|not visible|not enabled|element is not attached/i.test(msg)) {
        collected.clickSkipped = (collected.clickSkipped || 0) + 1;
      } else {
        collected.clickErrors.push(short(text + ' :: ' + msg, 160));
      }
    }
  }
  return tried;
}

async function fillForms(page, collected) {
  const forms = await page.$$('form');
  collected.forms = { total: forms.length, filled: 0, invalid: [] };
  for (const form of forms.slice(0, 6)) {
    try {
      if (!(await form.isVisible())) continue;
      const fields = await form.$$('input, textarea, select');
      for (const f of fields.slice(0, 14)) {
        const tag = await f.evaluate(el => el.tagName).catch(() => '');
        const type = (await f.getAttribute('type') || '').toLowerCase();
        if (tag === 'SELECT') {
          const n = await f.$$('option');
          if (n.length > 1) { await f.selectOption({ index: 1 }, { timeout: 1500 }).catch(() => {}); collected.forms.filled++; }
        } else if (type === 'checkbox' || type === 'radio' || type === 'file' || type === 'hidden') {
          continue;
        } else if (tag === 'TEXTAREA' || SAFE_FIELD.includes(type)) {
          await f.fill(type === 'email' ? QA_EMAIL : (type === 'date' ? '2026-12-01' : (type === 'number' ? '1' : QA_TEXT)), { timeout: 1500 }).catch(() => {});
          collected.forms.filled++;
        }
      }
      const bad = await form.evaluate(f => ({
        valid: f.checkValidity(),
        invalid: [...f.querySelectorAll(':invalid')].map(e => e.getAttribute('name') || e.id || e.tagName).slice(0, 8)
      })).catch(() => ({ valid: true, invalid: [] }));
      if (bad.invalid.length) collected.forms.invalid.push(...bad.invalid);
    } catch (e) {
      collected.forms.errors = (collected.forms.errors || []).concat(short(e.message, 120));
    }
  }
}

// 18/11/2026 — BUILD CORRENTE del sito, letta una volta per giro. Serve a distinguere un guasto
// vero da un publish in corso: se la pagina è bianca ma cita una build DIVERSA da quella servita ora,
// siamo nel mezzo di una pubblicazione (il 18/11 alle 13:50 è successo esattamente questo).
let BUILD_CORRENTE = null;
async function buildCorrente() {
  if (BUILD_CORRENTE !== null) return BUILD_CORRENTE;
  try {
    const r = await fetch(BASE + '/', { headers: { 'User-Agent': UA } });
    const testo = await r.text();
    const m = testo.match(/main\.([A-Za-z0-9_-]+)\.js/);
    BUILD_CORRENTE = m ? m[1] : '';
  } catch (e) {
    BUILD_CORRENTE = '';
  }
  return BUILD_CORRENTE;
}

async function crawlOne(browser, route, vp) {
  const ctx = await browser.newContext(ctxOpts(vp));
  const page = await ctx.newPage();
  const errs = [], consoleErrs = [], badResp = [], failed = [], clickErrors = [];
  let http = null, loadMs = null, beacon = 0;
  page.on('pageerror', e => errs.push(short(e.message, 200)));
  page.on('console', m => {
    if (m.type() !== 'error') return;
    const testo = String(m.text() || '');
    let loc = ''; try { loc = (m.location && m.location() && m.location().url) || ''; } catch (e) {}
    // il beacon RUM si riconosce dalla SUA location (misurato il 18/11: m.location().url = cdn-cgi/rum)
    if (BEACON.test(testo) || BEACON.test(loc)) { beacon++; return; }
    consoleErrs.push(short(testo, 200));
  });
  // le richieste del beacon si contano e NON entrano mai fra le risorse rotte
  let docCache = null, docAge = null;
  page.on('response', r => {
    try {
      const u = r.url();
      if (BEACON.test(u)) { beacon++; return; }
      // 18/11/2026 — si guardano gli header del DOCUMENTO: `cf-cache-status: HIT` o un `age` alto con
      // il bundle citato a 404 significano «HTML in cache, attesa del TTL», non «sito rotto».
      if (r.request().resourceType() === 'document') {
        const h = r.headers() || {};
        docCache = h['cf-cache-status'] || null;
        docAge = h['age'] || null;
      }
      if (r.status() >= 400) badResp.push({ status: r.status(), url: u });
    } catch (e) {}
  });
  page.on('requestfailed', r => { if (!BEACON.test(r.url())) failed.push({ url: r.url(), error: (r.failure()?.errorText) || 'failed' }); });

  try {
    const t0 = Date.now();
    const resp = await page.goto(BASE + route.path, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
    http = resp ? resp.status() : null;
    await page.waitForTimeout(WAIT);
    loadMs = Date.now() - t0;

    // lazy images: scorri in fondo e torna su
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight)).catch(() => {});
    await page.waitForTimeout(700);
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});

    const meta = await page.evaluate(() => {
      const root = document.querySelector('#root');
      const imgs = [...document.images].map(i => ({
        src: i.currentSrc || i.src || '',
        ok: !!(i.complete && i.naturalWidth > 0),
        w: i.naturalWidth,
        alt: i.alt || ''
      }));
      return {
        title: document.title || '',
        text: (document.body?.innerText || '').length,
        rootText: root ? (root.innerText || '').length : null,
        h1: [...document.querySelectorAll('h1')].map(h => (h.innerText || '').trim()).filter(Boolean).slice(0, 3),
        canonical: document.querySelector('link[rel="canonical"]')?.href || '',
        build: (() => { const s = document.querySelector('script[src*="/static/js/main."]'); const m = s && (s.getAttribute('src') || '').match(/main\.([A-Za-z0-9_-]+)\.js/); return m ? m[1] : null; })(),
        robots: document.querySelector('meta[name="robots"]')?.content || '',
        images: { total: imgs.length, broken: imgs.filter(i => !i.ok).slice(0, 20) },
        forms: document.querySelectorAll('form').length,
        buttons: document.querySelectorAll('button').length
      };
    });

    // 18/11/2026 — TRE ESITI PER UNA PAGINA SENZA TESTO (prima erano tutti «pagina_vuota»):
    //   · publish-in-corso → la pagina cita una build diversa da quella servita ora: si aspetta e si dice;
    //   · attesa-ttl      → HTML servito dalla cache (HIT/age alto) con il bundle citato a 404: warn;
    //   · guasto          → testo assente con la build corrente: allarme vero.
    const textPrima = meta.text;
    let textFinale = meta.text;
    if (textFinale < 80) {
      // attesa mirata: l'app può montare dopo (fino a 8 s), poi si riclassifica
      for (let i = 0; i < 16 && textFinale < 80; i += 1) {
        await page.waitForTimeout(500);
        textFinale = await page.evaluate(() => (document.body?.innerText || '').length).catch(() => textFinale);
      }
    }
    const bc = await buildCorrente();
    const bundleCitato404 = (badResp || []).some((b) => meta.build && b.status >= 400 && String(b.url).includes('main.' + meta.build));
    let classificazioneVuoto = 'ok';
    if (textFinale < 80) {
      if (meta.build && bc && meta.build !== bc) classificazioneVuoto = 'publish-in-corso';
      else if (bundleCitato404 && (docCache === 'HIT' || Number(docAge) > 60)) classificazioneVuoto = 'attesa-ttl';
      else classificazioneVuoto = 'guasto';
    }

    const collected = { forms: { total: meta.forms, filled: 0, invalid: [] }, clickErrors };
    if (!FAST) await fillForms(page, collected);
    const clicked = await safeClick(page, collected);
    const links = await page.$$eval('a[href]', as => [...new Set(as.map(a => a.href))]).catch(() => []);

    return {
      route: route.path, name: route.name, viewport: vp.name, http, loadMs, clicked,
      ...meta, text: textFinale, textPrima, buildCorrente: bc, classificazioneVuoto, docCache, docAge,
      forms: collected.forms, consoleErrors: consoleErrs, pageErrors: errs,
      badResponses: badResp, requestFailed: failed, clickErrors, clickSkipped: collected.clickSkipped || 0,
      links: links.filter(u => sameOrigin(u, BASE)).slice(0, 80)
    };
  } catch (e) {
    return {
      route: route.path, name: route.name, viewport: vp.name, http, loadMs,
      pageErrors: errs, consoleErrors: consoleErrs, badResponses: badResp, requestFailed: failed, beacon,
      fatal: short(e.message, 220), links: []
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function smoke(browserName) {
  let browser;
  try { browser = await launch(browserName); } catch (e) { return { browser: browserName, skipped: short(e.message, 120), routes: [] }; }
  const out = { browser: browserName, routes: [] };
  for (const r of SMOKE_ROUTES) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, userAgent: UA, locale: 'it-IT' });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', e => errs.push(short(e.message, 200)));
    try {
      const resp = await page.goto(BASE + r, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
      await page.waitForTimeout(2500);
      const text = await page.evaluate(() => document.body.innerText.length).catch(() => 0);
      out.routes.push({ route: r, http: resp ? resp.status() : null, text, pageErrors: errs });
    } catch (e) {
      out.routes.push({ route: r, http: null, text: 0, pageErrors: errs.concat([short(e.message, 160)]) });
    } finally { await ctx.close().catch(() => {}); }
  }
  await browser.close().catch(() => {});
  return out;
}

async function checkLinks(links) {
  const uniq = [...new Set(links)].filter(u => !LINK_SKIP.some(s => u.includes(s))).slice(0, LINK_LIMIT);
  const out = [];
  let i = 0;
  async function worker() {
    while (i < uniq.length) {
      const u = uniq[i++];
      try {
        const r = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(20000), headers: { 'User-Agent': UA } });
        if (r.status >= 400) out.push({ url: u, status: r.status });
      } catch (e) {
        out.push({ url: u, status: 0, error: short(e.message, 100) });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, uniq.length) }, worker));
  return { checked: uniq.length, broken: out };
}

async function checkImageUrls(pages) {
  const urls = [...new Set(pages.flatMap(p => (p.images?.broken || []).map(i => i.src)).filter(Boolean))].slice(0, 40);
  const out = {};
  let i = 0;
  async function worker() {
    while (i < urls.length) {
      const u = urls[i++];
      try {
        const r = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'User-Agent': UA } });
        out[u] = r.status;
      } catch (e) { out[u] = 0; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, urls.length) }, worker));
  return out;
}

async function checkSeo() {
  const out = {};
  const need = async (name, url, fn) => {
    try { const r = await fetchText(url); out[name] = { status: r.status, ...fn(r) }; }
    catch (e) { out[name] = { status: 0, error: short(e.message, 100) }; }
  };
  await need('llms', BASE + SEO_CHECKS.llms, r => ({ ok: r.ok, hasPages: r.text.includes('/novita') && r.text.includes('/buynow/san-pasquale'), hasCite: r.text.includes('Come citare CAReAuctions') }));
  await need('robots', BASE + SEO_CHECKS.robots, r => ({ ok: r.ok, hasAi: /Claude-SearchBot|Perplexity-User|GPTBot/.test(r.text) }));
  await need('sitemap', BASE + SEO_CHECKS.sitemap, r => ({ ok: r.ok, hasNovita: r.text.includes('sitemap-novita.xml'), hasPagine: r.text.includes('sitemap-pagine.xml') }));
  await need('sitemapNovita', BASE + SEO_CHECKS.sitemapNovita, r => {
    const urls = [...r.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
    const aff = urls.filter(u => /\/affiliazione\/?$/.test(u) || /\/en\/affiliation\/?$/.test(u));
    const okAff = aff.length === 2 && r.text.includes('hreflang="x-default" href="https://careauctions.co/affiliazione"');
    return { ok: r.ok, urls: urls.length, hasAffiliationSelf: okAff };
  });
  await need('sitemapPagine', BASE + SEO_CHECKS.sitemapPagine, r => ({ ok: r.ok, hasBuynow: r.text.includes('/buynow/san-pasquale') }));

  // home umana + home bot
  try {
    const h = await fetchText(BASE + '/?qa=' + Date.now(), { ua: UA });
    // 14/11/2026 — la home linka in FORMA ASSOLUTA (https://careauctions.co/...): il check
    // cercava solo href="/..." e dava un falso ALTO su home_links. Accetta entrambe.
    const haLinkHome = (p) => h.text.includes('/' + p); // 14/11: link relativi, assoluti o con slash finale
    // 14/11: la home con ?qa= linka /buynow, non /buynow/san-pasquale.
    out.home = { status: h.status, strip: h.text.includes('care-scopri'), linkNovita: haLinkHome('novita'), linkAffiliazione: haLinkHome('affiliazione'), linkBuynow: haLinkHome('buynow'), build: buildHash(h.text) };
  } catch (e) { out.home = { status: 0, error: short(e.message, 100) }; }
  try {
    const b = await fetchText(BASE + '/?qa=' + Date.now(), { ua: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' });
    out.botHome = {
      status: b.status,
      links: ['/novita', '/affiliazione', '/buynow/san-pasquale', '/llms.txt'].filter(p => b.text.includes('careauctions.co' + p)),
      build: buildHash(b.text)
    };
  } catch (e) { out.botHome = { status: 0, error: short(e.message, 100) }; }

  try {
    const o = await fetchText(ORIGIN + '/', { ua: UA });
    out.origin = { status: o.status, build: buildHash(o.text) };
  } catch (e) { out.origin = { status: 0, error: short(e.message, 100) }; }
  return out;
}

async function checkFeed() {
  const out = {};
  try {
    const s = await fetchJson(BASE + '/feed/statistiche.json');
    out.statistiche = { status: s.status, aggiornato: s.json?.aggiornato || null, totale: s.json?.totale || null, ageHours: ageHours(s.json?.aggiornato) };
  } catch (e) { out.statistiche = { status: 0, error: short(e.message, 100) }; }
  try {
    // 18/11/2026 — «vuoto» NON si deduce da un parse fallito. Il file è un array di ~19.000 record
    // (~4 MB): si rilegge una volta e si tiene il numero di byte scaricati, così un corpo troncato
    // si distingue da un file vuoto (era il falso «aggiudicazioni.json vuoto»).
    let a = await fetchJson(BASE + '/feed/aggiudicazioni.json', { timeout: 60000 });
    if (!Array.isArray(a.json)) a = await fetchJson(BASE + '/feed/aggiudicazioni.json', { timeout: 60000 });
    out.aggiudicazioni = { status: a.status, count: Array.isArray(a.json) ? a.json.length : null, bytes: String(a.text || '').length };
  } catch (e) { out.aggiudicazioni = { status: 0, error: short(e.message, 100) }; }
  try { const st = await fetchText(BASE + '/stato'); out.stato = { status: st.status, ok: st.status === 200 }; }
  catch (e) { out.stato = { status: 0, error: short(e.message, 100) }; }
  return out;
}

export async function runCrawl() {
  const routes = FAST ? FAST_ROUTES.map(p => ({ path: p, name: p, critical: true })) : ROUTES;
  const browser = await launch('chromium');
  const pages = [];
  const allLinks = [];

  for (const vp of VIEWPORTS) {
    const routesVp = vp.name === 'mobile'
      ? MOBILE_ROUTES.map(p => ({ path: p, name: p, critical: true }))
      : routes;
    for (const route of routesVp) {
      const r = await crawlOne(browser, route, vp);
      pages.push(r);
      allLinks.push(...(r.links || []));
    }
  }
  await browser.close().catch(() => {});

  const links = await checkLinks(allLinks);
  const imgStatus = await checkImageUrls(pages);
  for (const p of pages) {
    const orig = p.images?.broken || [];
    const real = orig.filter(i => { const s = imgStatus[i.src]; return s === 0 || s >= 400; });
    p.images = { ...(p.images || {}), realBroken: real, notLoaded: orig.length - real.length };
  }
  const seo = await checkSeo();
  const feed = await checkFeed();
  const smokeOut = FAST ? [] : [await smoke('firefox'), await smoke('webkit')];

  const issues = [];
  const add = (x) => issues.push(makeIssue(x));

  for (const p of pages) {
    const tag = `${p.viewport} ${p.route}`;
    if (p.fatal) add({ severity: 'critical', type: 'page_fatal', route: p.route, viewport: p.viewport, message: p.fatal });
    if (p.http && p.http >= 500) add({ severity: 'critical', type: 'http_5xx', route: p.route, viewport: p.viewport, message: `HTTP ${p.http}` });
    else if (p.http && p.http >= 400) add({ severity: 'high', type: 'http_4xx', route: p.route, viewport: p.viewport, message: `HTTP ${p.http}` });
    if (!p.http) add({ severity: 'critical', type: 'http_none', route: p.route, viewport: p.viewport, message: 'nessuna risposta HTTP' });
    if ((p.text || 0) < 80) {
      const cls = p.classificazioneVuoto || 'guasto';
      const dettaglio = `testo ${p.text || 0} caratteri · build pagina ${p.build || '?'} · build servita ${p.buildCorrente || '?'}` + (p.docCache ? ` · cache ${p.docCache}${p.docAge ? ' age ' + p.docAge + 's' : ''}` : '');
      if (cls === 'publish-in-corso') add({ severity: 'low', type: 'publish_in_corso', route: p.route, viewport: p.viewport, message: 'publish in corso (' + dettaglio + '): la pagina è bianca perché la build è cambiata durante il giro, non è un guasto' });
      else if (cls === 'attesa-ttl') add({ severity: 'medium', type: 'bundle_attesa_ttl', route: p.route, viewport: p.viewport, message: 'bundle non ancora servito, attesa TTL (' + dettaglio + ')' });
      else add({ severity: 'critical', type: 'pagina_vuota', route: p.route, viewport: p.viewport, message: dettaglio });
    }
    if (p.pageErrors?.length) add({ severity: 'critical', type: 'pageerror', route: p.route, viewport: p.viewport, message: p.pageErrors[0] });
    // 18/11/2026 — TRANSIENTI DI PUBLISH, non guasti: se la pagina cita una build DIVERSA da quella
    // servita ora, un 404 sul bundle citato o un 5xx su /api/* sono l'effetto del publish in corso
    // (l'HTML viene dalla cache, il bundle nuovo non c'è ancora o il relay è in riavvio). Diventano
    // una voce INFORMATIVA; restano alti solo a build stabile, dove sono guasti veri.
    const buildCambiata = !!(p.build && p.buildCorrente && p.build !== p.buildCorrente);
    const ownBad = (p.badResponses || []).filter(b => b.status >= 400 && sameOrigin(b.url, BASE) && !/favicon/.test(b.url));
    const transitori = buildCambiata ? ownBad.filter(b => b.status >= 500 || /main\.[A-Za-z0-9_-]+\.js/.test(b.url)) : [];
    const veri = ownBad.filter(b => !transitori.includes(b));
    // 01/01/2027 — il 404 del bundle VECCHIO arriva anche come console_error generico
    // («Failed to load resource … 404»): è la stessa transizione già registrata come
    // transitorio_publish, non un secondo guasto. Si tiene alto il console_error solo se
    // la build NON è cambiata, oppure se non riguarda il bundle vecchio.
    const errConsole = p.consoleErrors || [];
    const consoleSolo404Bundle = buildCambiata && transitori.some(b => /main\.[A-Za-z0-9_-]+\.js/.test(b.url)) && errConsole.length > 0 && errConsole.every(e => /Failed to load resource: the server responded with a status of 404/.test(e));
    if (errConsole.length && !consoleSolo404Bundle) add({ severity: 'high', type: 'console_error', route: p.route, viewport: p.viewport, message: errConsole[0] });
    if (veri.length) add({ severity: 'high', type: 'risorsa_4xx', route: p.route, viewport: p.viewport, message: veri.slice(0, 3).map(b => b.status + ' ' + b.url).join(' | ') });
    if (transitori.length) add({ severity: 'low', type: 'transitorio_publish', route: p.route, viewport: p.viewport, message: 'publish in corso (build pagina ' + p.build + ' ≠ build servita ' + p.buildCorrente + '): ' + transitori.slice(0, 3).map(b => b.status + ' ' + b.url).join(' | ') });
    if (p.images?.realBroken?.length) add({ severity: 'high', type: 'immagine_rotta', route: p.route, viewport: p.viewport, message: p.images.realBroken.slice(0, 4).map(i => i.src).join(' | '), suggestion: 'Verificare che i file esistano nel deploy e che il percorso non cambi dopo una pubblicazione.' });
    if (p.forms?.invalid?.length) add({ severity: 'low', type: 'form_invalid', route: p.route, viewport: p.viewport, message: 'campi obbligatori non compilati dal QA (atteso per consenso/date): ' + p.forms.invalid.slice(0, 6).join(', '), suggestion: 'Verificare che il form sia compilabile e che i campi obbligatori abbiano un messaggio chiaro.' });
    if (p.clickErrors?.length) add({ severity: 'high', type: 'click_error', route: p.route, viewport: p.viewport, message: p.clickErrors[0] });
    if (p.loadMs > 9000) add({ severity: 'medium', type: 'lento', route: p.route, viewport: p.viewport, message: `caricamento ${Math.round(p.loadMs / 1000)} s` });
    if (!p.canonical) add({ severity: 'medium', type: 'canonical_mancante', route: p.route, viewport: p.viewport, message: 'link canonical assente' });
  }

  for (const l of links.broken) {
    add({ severity: l.status >= 500 ? 'critical' : 'medium', type: 'link_rotto', route: 'link', viewport: '', message: `${l.status} ${l.url}`, suggestion: 'Correggere il link o aggiungere un redirect 301.' });
  }

  for (const s of smokeOut) {
    if (s.skipped) continue;
    for (const r of s.routes) {
      if (r.http !== 200) add({ severity: 'high', type: 'smoke_http', route: r.route, viewport: s.browser, message: `HTTP ${r.http}` });
      if (r.pageErrors?.length) add({ severity: 'high', type: 'smoke_js', route: r.route, viewport: s.browser, message: r.pageErrors[0] });
      if ((r.text || 0) < 80) add({ severity: 'high', type: 'smoke_vuota', route: r.route, viewport: s.browser, message: `testo ${r.text} caratteri · build citata ${r.build || '?'}` });
    }
  }

  const seoChecks = [
    ['llms', seo.llms?.ok && seo.llms?.hasPages && seo.llms?.hasCite],
    ['robots', seo.robots?.ok && seo.robots?.hasAi],
    ['sitemap', seo.sitemap?.ok && seo.sitemap?.hasNovita && seo.sitemap?.hasPagine],
    ['sitemapNovita', seo.sitemapNovita?.ok && seo.sitemapNovita?.hasAffiliationSelf],
    ['sitemapPagine', seo.sitemapPagine?.ok && seo.sitemapPagine?.hasBuynow],
    ['home_links', seo.home?.linkNovita && seo.home?.linkAffiliazione && seo.home?.linkBuynow],
    ['bot_links', seo.botHome?.links?.length === 4],
    ['build_allineata', seo.home?.build && seo.origin?.build && seo.home.build === seo.origin.build]
  ];
  for (const [name, ok] of seoChecks) {
    if (!ok) add({ severity: name === 'build_allineata' ? 'critical' : 'high', type: 'seo_' + name, route: 'seo', viewport: '', message: `controllo ${name} fallito` });
  }

  if (!feed.statistiche?.totale) add({ severity: 'critical', type: 'feed_statistiche', route: 'feed', viewport: '', message: 'statistiche.json vuoto o non leggibile' });
  else if ((feed.statistiche.ageHours ?? 0) > 2) add({ severity: 'critical', type: 'feed_fermo', route: 'feed', viewport: '', message: `statistiche ferme da ${feed.statistiche.ageHours} ore` });
  if (!feed.aggiudicazioni?.count) {
    // Vuoto = corpo davvero vuoto o file non raggiungibile (HIGH). Corpo scaricato ma non leggibile =
    // troncamento/rete (MEDIUM, tipo diverso): non è un file vuoto e non deve gridare «vuoto».
    const agg = feed.aggiudicazioni || {};
    if ((agg.bytes || 0) > 1000) {
      add({ severity: 'medium', type: 'feed_aggiudicazioni_illeggibile', route: 'feed', viewport: '', message: `aggiudicazioni.json scaricato (${agg.bytes} byte) ma JSON non leggibile: file NON vuoto (corpo troncato o errore di rete)` });
    } else {
      add({ severity: 'high', type: 'feed_aggiudicazioni', route: 'feed', viewport: '', message: `aggiudicazioni.json vuoto o non raggiungibile (HTTP ${agg.status || 0} · ${agg.bytes || 0} byte)` });
    }
  }

  const summary = { critical: 0, high: 0, medium: 0, low: 0, total: issues.length };
  for (const i of issues) summary[i.severity] = (summary[i.severity] || 0) + 1;

  return {
    generatedAt: new Date().toISOString(),
    base: BASE,
    fast: FAST,
    routes: pages,
    smoke: smokeOut,
    links,
    seo,
    feed,
    issues,
    summary
  };
}
