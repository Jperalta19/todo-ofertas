#!/usr/bin/env node
/**
 * Bot horario de mantenimiento y descubrimiento de ofertas para Todo Ofertas.
 *
 * Funciones por ejecución:
 *   1. Valida las ofertas existentes en src/data/deals.json:
 *      - Actualiza precio, precio de lista y porcentaje de ahorro.
 *      - ELIMINA automáticamente las ofertas que ya no existen (404/410) o están agotadas.
 *   2. Busca nuevas ofertas y las agrega a la categoría correspondiente (sin duplicados):
 *      - Amazon PA-API 5.0 (SearchItems + GetItems)
 *      - Keepa API (Deals + Product)
 *      - Rainforest API (Search + Product)
 *      - Feed JSON externo opcional (EXTRA_DEALS_FEED_URL)
 *      - Respaldo HTTP educado (http-meta) si no hay API keys (solo valida metadatos públicos;
 *        si la tienda responde con CAPTCHA/anti-bot, se omite de forma segura sin borrar nada).
 *   3. Actualiza public/version.json para que los navegadores abiertos recarguen solos
 *      en cuanto el nuevo deploy esté publicado.
 *
 * Uso:
 *   node scripts/verify-deals.mjs [--dry-run] [--limit=10] [--provider=paapi|keepa|rainforest|http-meta] [--no-discover]
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_PATH = path.resolve(__dirname, '../src/data/deals.json');
const CONFIG_PATH = path.resolve(__dirname, '../src/data/bot-config.json');
const VERSION_PATH = path.resolve(__dirname, '../public/version.json');

// --- CLI args ---
const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const NO_DISCOVER = args.includes('--no-discover');
const limitArg = args.find((a) => a.startsWith('--limit='));
const LIMIT = limitArg ? Math.max(1, Number.parseInt(limitArg.split('=')[1], 10)) : Infinity;
const providerArg = args.find((a) => a.startsWith('--provider='));
const FORCED_PROVIDER = providerArg ? providerArg.split('=')[1] : null;

const TIMEZONE = 'America/Santo_Domingo';

function formatSantoDomingoNow(date = new Date()) {
  const datePart = new Intl.DateTimeFormat('es-DO', {
    timeZone: TIMEZONE,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(date);

  const timePart = new Intl.DateTimeFormat('es-DO', {
    timeZone: TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(date);

  return {
    iso: date.toISOString(),
    datePart,
    timePart,
    shortLabel: `${datePart} · ${timePart} (Santo Domingo)`,
  };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function computeSavings(price, oldPrice) {
  if (typeof price !== 'number' || typeof oldPrice !== 'number' || oldPrice <= price || oldPrice <= 0) {
    return { savingsPercent: null, savingsLabel: '' };
  }
  const pct = Math.round(((oldPrice - price) / oldPrice) * 100);
  if (pct <= 0) return { savingsPercent: null, savingsLabel: '' };
  return { savingsPercent: pct, savingsLabel: `Ahorras ${pct}%` };
}

function extractAsin(deal) {
  const m = (deal.url || '').match(/\/dp\/([A-Z0-9]{10})/i);
  if (m) return m[1].toUpperCase();
  if (/^[A-Z0-9]{10}$/i.test(deal.id || '')) return deal.id.toUpperCase();
  return null;
}

function normalizeUrl(url) {
  return String(url || '').trim().replace(/[?#].*$/, '').toLowerCase();
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function detectProvider() {
  if (FORCED_PROVIDER) return FORCED_PROVIDER;
  if (process.env.AMAZON_ACCESS_KEY && process.env.AMAZON_SECRET_KEY && process.env.AMAZON_PARTNER_TAG) {
    return 'paapi';
  }
  if (process.env.KEEPA_API_KEY) {
    return 'keepa';
  }
  if (process.env.RAINFOREST_API_KEY) {
    return 'rainforest';
  }
  return 'http-meta';
}

// ============================================================================
// Proveedor 1: Amazon PA-API 5.0 (AWS SigV4 nativo sin dependencias externas)
// ============================================================================
function hmac(key, msg, encoding) {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest(encoding);
}

function sha256Hex(msg) {
  return crypto.createHash('sha256').update(msg, 'utf8').digest('hex');
}

async function callPaApi(operation, bodyObj) {
  const accessKey = process.env.AMAZON_ACCESS_KEY;
  const secretKey = process.env.AMAZON_SECRET_KEY;
  const partnerTag = process.env.AMAZON_PARTNER_TAG;
  const region = process.env.AMAZON_REGION || 'us-east-1';
  const host = process.env.AMAZON_HOST || 'webservices.amazon.com';
  const marketplace = process.env.AMAZON_MARKETPLACE || 'www.amazon.com';
  const service = 'ProductAdvertisingAPI';
  const target = `com.amazon.paapi5.v1.ProductAdvertisingAPIv1.${operation}`;
  const apiPath = `/paapi5/${operation.toLowerCase()}`;

  const payload = JSON.stringify({
    ...bodyObj,
    PartnerTag: partnerTag,
    PartnerType: 'Associates',
    Marketplace: marketplace,
  });

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const canonicalHeaders =
    `content-encoding:amz-1.0\n` +
    `content-type:application/json; charset=utf-8\n` +
    `host:${host}\n` +
    `x-amz-date:${amzDate}\n` +
    `x-amz-target:${target}\n`;

  const signedHeaders = 'content-encoding;content-type;host;x-amz-date;x-amz-target';
  const canonicalRequest = [
    'POST',
    apiPath,
    '',
    canonicalHeaders,
    signedHeaders,
    sha256Hex(payload),
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = hmac(kSigning, stringToSign, 'hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(`https://${host}${apiPath}`, {
    method: 'POST',
    headers: {
      'content-encoding': 'amz-1.0',
      'content-type': 'application/json; charset=utf-8',
      host,
      'x-amz-date': amzDate,
      'x-amz-target': target,
      Authorization: authorization,
    },
    body: payload,
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`PA-API ${operation} HTTP ${res.status}: ${body.slice(0, 200)}`);
  }

  return res.json();
}

async function verifyPaApi(deals) {
  const amazonDeals = deals.filter((d) => d.store === 'Amazon' && extractAsin(d));
  const asins = [...new Set(amazonDeals.map(extractAsin))];
  const map = new Map();

  for (const batch of chunk(asins, 10)) {
    const json = await callPaApi('GetItems', {
      ItemIds: batch,
      Resources: [
        'ItemInfo.Title',
        'Offers.Listings.Price',
        'Offers.Listings.SavingBasis',
        'Offers.Listings.Availability.Type',
      ],
    });

    const returnedAsins = new Set();
    for (const item of json?.ItemsResult?.Items || []) {
      const asin = item.ASIN.toUpperCase();
      returnedAsins.add(asin);
      const listing = item?.Offers?.Listings?.[0];
      const price = listing?.Price?.Amount;
      const oldPrice = listing?.SavingBasis?.Amount ?? null;
      const availType = listing?.Availability?.Type;
      const available = availType === 'Now' && typeof price === 'number';
      map.set(asin, {
        verified: true,
        exists: true,
        available,
        price: typeof price === 'number' ? round2(price) : null,
        oldPrice: typeof oldPrice === 'number' ? round2(oldPrice) : null,
        url: item.DetailPageURL || null,
      });
    }

    // Los ASINs que Amazon reporta en Errors como InvalidParameterValue / ItemNotAccessible ya no existen
    for (const err of json?.Errors || []) {
      const m = String(err.Message || '').match(/([A-Z0-9]{10})/);
      if (m && !returnedAsins.has(m[1])) {
        map.set(m[1], { verified: true, exists: false, available: false, price: null, oldPrice: null });
      }
    }

    await sleep(1100);
  }
  return map;
}

async function discoverPaApi(config, categoriesById) {
  const found = [];
  for (const q of config.categoryQueries || []) {
    const category = categoriesById.get(q.categoryId);
    if (!category) continue;
    try {
      const json = await callPaApi('SearchItems', {
        Keywords: q.keywords,
        SearchIndex: q.searchIndex || 'All',
        MinSavingPercent: config.minSavingsPercent || 15,
        ItemCount: 6,
        Resources: [
          'ItemInfo.Title',
          'Images.Primary.Large',
          'Offers.Listings.Price',
          'Offers.Listings.SavingBasis',
          'Offers.Listings.Availability.Type',
        ],
      });

      for (const item of json?.SearchResult?.Items || []) {
        const listing = item?.Offers?.Listings?.[0];
        const price = listing?.Price?.Amount;
        const oldPrice = listing?.SavingBasis?.Amount ?? null;
        const image = item?.Images?.Primary?.Large?.URL;
        const title = item?.ItemInfo?.Title?.DisplayValue;
        const avail = listing?.Availability?.Type === 'Now';
        if (!avail || typeof price !== 'number' || !image || !title) continue;

        const savings = computeSavings(round2(price), typeof oldPrice === 'number' ? round2(oldPrice) : null);
        if ((savings.savingsPercent ?? 0) < (config.minSavingsPercent || 15)) continue;

        found.push({
          id: item.ASIN.toUpperCase(),
          categoryId: category.id,
          store: 'Amazon',
          title,
          image,
          price: round2(price),
          oldPrice: typeof oldPrice === 'number' ? round2(oldPrice) : null,
          url: item.DetailPageURL || `https://www.amazon.com/dp/${item.ASIN.toUpperCase()}`,
          ctaLabel: 'Ver en Amazon',
        });
      }
    } catch (err) {
      console.warn(`⚠️  PA-API búsqueda omitida en "${category.name}": ${err.message}`);
    }
    await sleep(1100);
  }
  return found;
}

// ============================================================================
// Proveedor 2: Keepa API (verificación + descubrimiento de ofertas)
// ============================================================================
function keepaPriceToUsd(val) {
  if (typeof val !== 'number' || val <= 0) return null;
  return round2(val / 100);
}

async function verifyKeepa(deals) {
  const apiKey = process.env.KEEPA_API_KEY;
  const amazonDeals = deals.filter((d) => d.store === 'Amazon' && extractAsin(d));
  const asins = [...new Set(amazonDeals.map(extractAsin))];
  const map = new Map();

  for (const batch of chunk(asins, 50)) {
    const url = `https://api.keepa.com/product?key=${encodeURIComponent(apiKey)}&domain=1&asin=${batch.join(',')}&stats=1&buybox=1`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Keepa API HTTP ${res.status}`);
    const json = await res.json();

    const seen = new Set();
    for (const product of json?.products || []) {
      const asin = String(product.asin).toUpperCase();
      seen.add(asin);
      const current = product?.stats?.current || [];
      const price =
        keepaPriceToUsd(current[18]) ??
        keepaPriceToUsd(current[0]) ??
        keepaPriceToUsd(current[1]);
      const oldPrice = keepaPriceToUsd(current[4]);
      const exists = Boolean(product.title);
      map.set(asin, {
        verified: true,
        exists,
        available: exists && price !== null,
        price,
        oldPrice,
      });
    }

    for (const asin of batch) {
      if (!seen.has(asin)) {
        map.set(asin, { verified: true, exists: false, available: false, price: null, oldPrice: null });
      }
    }
    await sleep(500);
  }
  return map;
}

function guessCategoryFromTitle(title, fallbackId = '15') {
  const t = title.toLowerCase();
  if (/(fire tv|smart tv|soundbar|sound bar|qled|oled|television|roku)/.test(t)) return '0';
  if (/(laptop|chromebook|tablet|ipad|macbook|notebook)/.test(t)) return '1';
  if (/(iphone|galaxy|pixel|smartphone|power bank|magsafe|charger|phone stand)/.test(t)) return '2';
  if (/(headphone|earbud|speaker|airpods|beats|bose|sony wh|jbl)/.test(t)) return '3';
  if (/(echo|alexa|blink|ring |smart plug|smart bulb|thermostat)/.test(t)) return '4';
  if (/(ps5|xbox|nintendo|gaming|controller|rtx|steam deck)/.test(t)) return '5';
  if (/(air fryer|blender|espresso|coffee|instant pot|microwave|kitchen)/.test(t)) return '6';
  if (/(vacuum|purifier|lamp|chair|desk|shelf|furniture)/.test(t)) return '7';
  if (/(mattress|pillow|sheet|comforter|blanket|bedding)/.test(t)) return '8';
  if (/(lego|toy|doll|puzzle|board game|nerf|barbie)/.test(t)) return '9';
  if (/(shoe|sneaker|jacket|hoodie|watch|sunglass|backpack|shirt)/.test(t)) return '10';
  if (/(dumbbell|treadmill|yoga|fitness|bike|camping|tent)/.test(t)) return '11';
  if (/(serum|shampoo|perfume|moisturizer|hair dryer|makeup|skincare)/.test(t)) return '12';
  if (/(dog |cat |pet |litter|leash|kibble)/.test(t)) return '13';
  if (/(drill|dewalt|milwaukee|wrench|saw|tool |screwdriver)/.test(t)) return '14';
  if (/(ssd|nvme|hard drive|microsd|flash drive|usb-c|sd card)/.test(t)) return '15';
  if (/(hardcover|paperback|novel|book|kindle edition)/.test(t)) return '16';
  return fallbackId;
}

async function discoverKeepa(config) {
  const apiKey = process.env.KEEPA_API_KEY;
  const selection = encodeURIComponent(
    JSON.stringify({
      page: 0,
      domainId: 1,
      priceTypes: [0, 18],
      deltaPercentRange: [config.minSavingsPercent || 15, 95],
      isRangeEnabled: true,
      hasReviews: true,
      sortType: 4,
    })
  );
  const url = `https://api.keepa.com/deal?key=${encodeURIComponent(apiKey)}&selection=${selection}`;
  const res = await fetch(url);
  if (!res.ok) return [];
  const json = await res.json();
  const found = [];

  for (const deal of (json?.deals?.dr || []).slice(0, 40)) {
    const asin = String(deal.asin || '').toUpperCase();
    const title = deal.title;
    const price = keepaPriceToUsd(deal.current?.[18]) ?? keepaPriceToUsd(deal.current?.[0]);
    const oldPrice = keepaPriceToUsd(deal.current?.[4]) ?? keepaPriceToUsd(deal.avg?.[0]?.[0]);
    const imgCode = deal.image ? String.fromCharCode(...deal.image) : '';
    const image = imgCode ? `https://m.media-amazon.com/images/I/${imgCode}` : '';
    if (!asin || !title || !price || !image) continue;

    found.push({
      id: asin,
      categoryId: guessCategoryFromTitle(title),
      store: 'Amazon',
      title,
      image,
      price,
      oldPrice: oldPrice && oldPrice > price ? oldPrice : null,
      url: `https://www.amazon.com/dp/${asin}`,
      ctaLabel: 'Ver en Amazon',
    });
  }
  return found;
}

// ============================================================================
// Proveedor 3: Rainforest API (verificación + descubrimiento)
// ============================================================================
async function verifyRainforest(deals) {
  const apiKey = process.env.RAINFOREST_API_KEY;
  const amazonDeals = deals.filter((d) => d.store === 'Amazon' && extractAsin(d));
  const map = new Map();

  for (const deal of amazonDeals) {
    const asin = extractAsin(deal);
    if (!asin || map.has(asin)) continue;
    const url = `https://api.rainforestapi.com/request?api_key=${encodeURIComponent(apiKey)}&type=product&amazon_domain=amazon.com&asin=${asin}`;
    const res = await fetch(url);
    if (res.status === 404) {
      map.set(asin, { verified: true, exists: false, available: false, price: null, oldPrice: null });
      continue;
    }
    if (!res.ok) continue;
    const json = await res.json();
    const exists = Boolean(json?.product?.title);
    const buybox = json?.product?.buybox_winner;
    const price = buybox?.price?.value ?? null;
    const oldPrice = buybox?.rrp?.value ?? null;
    const available = Boolean(exists && buybox?.availability?.type === 'in_stock' && typeof price === 'number');
    map.set(asin, {
      verified: true,
      exists,
      available,
      price: typeof price === 'number' ? round2(price) : null,
      oldPrice: typeof oldPrice === 'number' ? round2(oldPrice) : null,
    });
    await sleep(250);
  }
  return map;
}

async function discoverRainforest(config, categoriesById) {
  const apiKey = process.env.RAINFOREST_API_KEY;
  const found = [];
  for (const q of (config.categoryQueries || []).slice(0, 6)) {
    const category = categoriesById.get(q.categoryId);
    if (!category) continue;
    try {
      const url = `https://api.rainforestapi.com/request?api_key=${encodeURIComponent(apiKey)}&type=search&amazon_domain=amazon.com&search_term=${encodeURIComponent(q.keywords)}&sort_by=featured`;
      const res = await fetch(url);
      if (!res.ok) continue;
      const json = await res.json();
      for (const item of (json?.search_results || []).slice(0, 5)) {
        const price = item?.price?.value;
        const oldPrice = item?.prices?.find((p) => p?.is_rrp)?.value ?? null;
        if (!item.asin || !item.title || !item.image || typeof price !== 'number') continue;
        const savings = computeSavings(round2(price), typeof oldPrice === 'number' ? round2(oldPrice) : null);
        if ((savings.savingsPercent ?? 0) < (config.minSavingsPercent || 15)) continue;

        found.push({
          id: item.asin.toUpperCase(),
          categoryId: category.id,
          store: 'Amazon',
          title: item.title,
          image: item.image,
          price: round2(price),
          oldPrice: typeof oldPrice === 'number' ? round2(oldPrice) : null,
          url: item.link || `https://www.amazon.com/dp/${item.asin.toUpperCase()}`,
          ctaLabel: 'Ver en Amazon',
        });
      }
    } catch {
      // Continuar con siguiente categoría
    }
    await sleep(300);
  }
  return found;
}

// ============================================================================
// Proveedor adicional: Feed JSON externo opcional (EXTRA_DEALS_FEED_URL)
// Formato esperado: [{ title, url, price, oldPrice, image, store, categoryId? }]
// ============================================================================
async function discoverFromExternalFeed(config) {
  const feedUrl = process.env.EXTRA_DEALS_FEED_URL;
  if (!feedUrl) return [];
  try {
    const res = await fetch(feedUrl, {
      headers: { Accept: 'application/json', 'User-Agent': 'TodoOfertasBot/1.0' },
    });
    if (!res.ok) return [];
    const items = await res.json();
    if (!Array.isArray(items)) return [];

    return items
      .filter((x) => x && x.title && x.url && typeof x.price === 'number' && x.image)
      .map((x, idx) => {
        const asin = extractAsin({ url: x.url, id: x.id });
        return {
          id: asin || x.id || `feed-${Date.now()}-${idx}`,
          categoryId: x.categoryId ? String(x.categoryId) : guessCategoryFromTitle(x.title),
          store: x.store || 'Amazon',
          title: String(x.title).trim(),
          image: String(x.image).trim(),
          price: round2(x.price),
          oldPrice: typeof x.oldPrice === 'number' && x.oldPrice > x.price ? round2(x.oldPrice) : null,
          url: String(x.url).trim(),
          ctaLabel: x.ctaLabel || (x.store === 'Amazon' || !x.store ? 'Ver en Amazon' : 'Ver oferta'),
        };
      })
      .filter((x) => {
        const s = computeSavings(x.price, x.oldPrice);
        return (s.savingsPercent ?? 0) >= (config.minSavingsPercent || 15);
      });
  } catch (err) {
    console.warn(`⚠️  No se pudo leer EXTRA_DEALS_FEED_URL: ${err.message}`);
    return [];
  }
}

// ============================================================================
// Proveedor 4 (respaldo): Lectura educada de metadatos públicos JSON-LD / meta
// Respeta bloqueos/CAPTCHA sin intentar evadirlos.
// ============================================================================
function looksLikeBotGate(html) {
  const sample = html.slice(0, 8000).toLowerCase();
  return (
    sample.includes('captcha') ||
    sample.includes('robot check') ||
    sample.includes('validatecaptcha') ||
    sample.includes('cf-turnstile') ||
    sample.includes('access denied')
  );
}

function parseJsonLdPrice(html) {
  const scripts = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const match of scripts) {
    try {
      const parsed = JSON.parse(match[1].trim());
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const obj of items) {
        const offers = obj?.offers;
        const offer = Array.isArray(offers) ? offers[0] : offers;
        if (offer && offer.price !== undefined) {
          const price = Number.parseFloat(String(offer.price).replace(/[^0-9.]/g, ''));
          if (!Number.isNaN(price) && price > 0) {
            const availStr = String(offer.availability || '').toLowerCase();
            const available = !availStr || availStr.includes('instock');
            return { price: round2(price), available };
          }
        }
      }
    } catch {
      // JSON-LD malformado en página externa
    }
  }
  const metaMatch = html.match(/<meta[^>]+property=["']product:price:amount["'][^>]+content=["']([0-9.,]+)["']/i);
  if (metaMatch) {
    const price = Number.parseFloat(metaMatch[1].replace(/,/g, ''));
    if (!Number.isNaN(price) && price > 0) {
      return { price: round2(price), available: true };
    }
  }
  return null;
}

async function verifyHttpMeta(deals) {
  const map = new Map();
  let blockedCount = 0;

  for (const deal of deals) {
    const key = extractAsin(deal) || deal.id;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(deal.url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'TodoOfertasBot/1.0 (+https://github.com/Jperalta19/todo-ofertas)',
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'en-US,en;q=0.9,es;q=0.8',
        },
        redirect: 'follow',
      });
      clearTimeout(timeout);

      if (res.status === 404 || res.status === 410) {
        map.set(key, { verified: true, exists: false, available: false, price: null, oldPrice: null });
        continue;
      }
      if (!res.ok) {
        blockedCount++;
        if (blockedCount >= 5) {
          console.warn(
            '⚠️  Las tiendas están bloqueando solicitudes HTTP directas desde este entorno. ' +
              'Configura AMAZON_ACCESS_KEY/SECRET/PARTNER_TAG (PA-API), KEEPA_API_KEY, RAINFOREST_API_KEY o EXTRA_DEALS_FEED_URL.'
          );
          break;
        }
        continue;
      }

      const html = await res.text();
      if (looksLikeBotGate(html)) {
        blockedCount++;
        if (blockedCount >= 3) {
          console.warn(
            '⚠️  La tienda respondió con verificación anti-bot/CAPTCHA. Se omite la lectura directa (sin evasión) ' +
              'y se conservan los últimos precios verificados.'
          );
          break;
        }
        continue;
      }

      const parsed = parseJsonLdPrice(html);
      if (parsed) {
        map.set(key, {
          verified: true,
          exists: true,
          available: parsed.available,
          price: parsed.price,
          oldPrice: null,
        });
      }
    } catch {
      // Timeout o error puntual: conservar oferta sin borrar
    }
    await sleep(350);
  }
  return map;
}

// ============================================================================
// Orquestación principal: validar + borrar inexistentes + agregar nuevas
// ============================================================================
function buildNewDealObject(candidate, category, now) {
  const savings = computeSavings(candidate.price, candidate.oldPrice);
  const store = candidate.store || 'Amazon';
  return {
    id: candidate.id,
    section: 'black-friday',
    categoryId: category.id,
    categorySlug: category.slug,
    categoryName: category.name,
    store,
    storeInitial: store.slice(0, 1).toUpperCase(),
    brandColor: '#ff6b35',
    badgeLabel: `${category.name} · Oferta verificada`,
    title: candidate.title,
    image: candidate.image,
    imageAlt: candidate.title,
    oldPrice: candidate.oldPrice,
    price: candidate.price,
    currency: 'US$',
    savingsPercent: savings.savingsPercent,
    savingsLabel: savings.savingsLabel,
    note: `Agregado y verificado: ${now.shortLabel}. La variante del enlace determina el precio.`,
    url: candidate.url,
    ctaLabel: candidate.ctaLabel || 'Ver en Amazon',
    rel: 'noopener noreferrer',
    status: 'available',
    lastCheckedAt: now.iso,
  };
}

async function main() {
  const raw = await fs.readFile(DATA_PATH, 'utf8');
  const catalog = JSON.parse(raw);
  const config = JSON.parse(await fs.readFile(CONFIG_PATH, 'utf8'));

  const categoriesById = new Map(catalog.categories.map((c) => [c.id, c]));
  const allDeals = [...catalog.blackFridayDeals, ...catalog.otherDeals];
  const targetDeals = Number.isFinite(LIMIT) ? allDeals.slice(0, LIMIT) : allDeals;
  const provider = detectProvider();
  const now = formatSantoDomingoNow();

  console.log(
    `🤖 Todo Ofertas Bot · proveedor=${provider} · catálogo=${allDeals.length} (revisando ${targetDeals.length})${DRY_RUN ? ' [dry-run]' : ''}`
  );

  // 1) Validar ofertas existentes
  let updates = new Map();
  if (provider === 'paapi') {
    updates = await verifyPaApi(targetDeals);
  } else if (provider === 'keepa') {
    updates = await verifyKeepa(targetDeals);
  } else if (provider === 'rainforest') {
    updates = await verifyRainforest(targetDeals);
  } else {
    updates = await verifyHttpMeta(targetDeals);
  }

  let verifiedCount = 0;
  let priceChangedCount = 0;
  let removedCount = 0;
  const idsToRemove = new Set();

  for (const deal of targetDeals) {
    const key = extractAsin(deal) || deal.id;
    const result = updates.get(key);
    if (!result || !result.verified) continue;

    verifiedCount++;
    deal.lastCheckedAt = now.iso;

    // Borrar si la oferta ya no existe o está agotada/no disponible
    if (!result.exists || (config.removeUnavailable && !result.available)) {
      idsToRemove.add(deal.id);
      removedCount++;
      continue;
    }

    deal.status = 'available';
    if (typeof result.price === 'number' && result.price > 0) {
      if (deal.price !== result.price) {
        priceChangedCount++;
        deal.price = result.price;
      }
    }

    if (typeof result.oldPrice === 'number' && result.oldPrice > deal.price) {
      deal.oldPrice = result.oldPrice;
    } else if (deal.oldPrice !== null && deal.oldPrice <= deal.price) {
      deal.oldPrice = null;
    }

    const savings = computeSavings(deal.price, deal.oldPrice);
    deal.savingsPercent = savings.savingsPercent;
    deal.savingsLabel = savings.savingsLabel;

    if (config.removeWithoutDiscount && (deal.savingsPercent ?? 0) < (config.minSavingsPercent || 15)) {
      idsToRemove.add(deal.id);
      removedCount++;
      continue;
    }

    if (result.url && provider === 'paapi') {
      deal.url = result.url;
    }

    deal.note = `Verificado: ${now.shortLabel}. La variante del enlace determina el precio.`;
  }

  // Guardia de seguridad: nunca borrar todo el catálogo si el proveedor falló masivamente
  const removalRatio = targetDeals.length > 0 ? idsToRemove.size / targetDeals.length : 0;
  if (idsToRemove.size > 0 && removalRatio < 0.8) {
    catalog.blackFridayDeals = catalog.blackFridayDeals.filter((d) => !idsToRemove.has(d.id));
    catalog.otherDeals = catalog.otherDeals.filter((d) => !idsToRemove.has(d.id));
  } else if (idsToRemove.size > 0) {
    console.warn('⚠️  Borrado cancelado por seguridad (>80% marcadas como inexistentes; posible fallo de API).');
    removedCount = 0;
  }

  // 2) Descubrir y agregar nuevas ofertas
  let discoveredCandidates = [];
  if (!NO_DISCOVER) {
    if (provider === 'paapi') {
      discoveredCandidates = await discoverPaApi(config, categoriesById);
    } else if (provider === 'keepa') {
      discoveredCandidates = await discoverKeepa(config);
    } else if (provider === 'rainforest') {
      discoveredCandidates = await discoverRainforest(config, categoriesById);
    }

    const externalFeedDeals = await discoverFromExternalFeed(config);
    if (externalFeedDeals.length > 0) {
      discoveredCandidates.push(...externalFeedDeals);
    }
  }

  const existingKeys = new Set();
  const existingUrls = new Set();
  const countByCategory = new Map();

  for (const d of [...catalog.blackFridayDeals, ...catalog.otherDeals]) {
    const asin = extractAsin(d);
    if (asin) existingKeys.add(asin);
    existingKeys.add(d.id);
    existingUrls.add(normalizeUrl(d.url));
    countByCategory.set(d.categoryId, (countByCategory.get(d.categoryId) || 0) + 1);
  }

  let addedCount = 0;
  const maxNewPerRun = config.maxNewDealsPerRun || 25;
  const maxPerCategory = config.maxDealsPerCategory || 15;

  for (const candidate of discoveredCandidates) {
    if (addedCount >= maxNewPerRun) break;
    const category = categoriesById.get(candidate.categoryId);
    if (!category) continue;

    const currentInCat = countByCategory.get(category.id) || 0;
    if (currentInCat >= maxPerCategory) continue;

    const candAsin = extractAsin(candidate) || candidate.id;
    const candUrl = normalizeUrl(candidate.url);
    if (existingKeys.has(candAsin) || existingUrls.has(candUrl)) continue;

    const newDeal = buildNewDealObject(candidate, category, now);
    catalog.blackFridayDeals.unshift(newDeal);
    existingKeys.add(candAsin);
    existingUrls.add(candUrl);
    countByCategory.set(category.id, currentInCat + 1);
    addedCount++;
  }

  // 3) Actualizar metadatos y versión
  const hasMeaningfulChange = verifiedCount > 0 || addedCount > 0 || removedCount > 0;
  if (hasMeaningfulChange) {
    catalog.meta.lastBotRun = now.iso;
    catalog.meta.lastBotProvider = provider;
    catalog.meta.blackFridaySubtitle = `${catalog.blackFridayDeals.length} ofertas · Amazon.com (Estados Unidos)`;
    catalog.meta.verificationSummary = `Precios verificados: ${now.shortLabel} · Ver condiciones`;
  }

  console.log(
    `📊 Resumen: verificadas=${verifiedCount}/${targetDeals.length}, precios_actualizados=${priceChangedCount}, borradas=${removedCount}, nuevas_agregadas=${addedCount}, total_actual=${catalog.blackFridayDeals.length + catalog.otherDeals.length}`
  );

  if (DRY_RUN) {
    console.log('ℹ️  Modo --dry-run activo: no se escribió src/data/deals.json ni public/version.json.');
    return;
  }

  if (!hasMeaningfulChange) {
    console.log('ℹ️  Sin cambios verificables en esta ejecución: se conserva el catálogo actual.');
    return;
  }

  const nextJson = `${JSON.stringify(catalog, null, 2)}\n`;
  if (nextJson !== raw) {
    await fs.writeFile(DATA_PATH, nextJson, 'utf8');
    await fs.writeFile(
      VERSION_PATH,
      `${JSON.stringify(
        {
          updatedAt: now.iso,
          totalDeals: catalog.blackFridayDeals.length + catalog.otherDeals.length,
          added: addedCount,
          removed: removedCount,
          priceChanged: priceChangedCount,
        },
        null,
        2
      )}\n`,
      'utf8'
    );
    console.log('✅ src/data/deals.json y public/version.json actualizados.');
  } else {
    console.log('ℹ️  Sin cambios en src/data/deals.json.');
  }
}

main().catch((err) => {
  console.error('❌ Error ejecutando el bot de ofertas:', err.message);
  process.exit(1);
});
