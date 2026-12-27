import baseIds from './collection-base-ids.json' with { type: 'json' };
import { battleRemains } from './village.js';

// Las fichas incluidas en el frontend reciben metadatos sin descargar otra imagen.
const base = new Set(baseIds);
const king = 'https://raw.githubusercontent.com/ClashKingInc/ClashKingAssets/main/assets/';
const tracker = 'https://clashtools.link/decotracker/';
const spanish = new Map([[18000252, 'Ciervo de hielo'], [18000257, 'Clash sobre hielo']]);

async function read(get, url, max, signal) {
  const res = await get(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) });
  if (!res.ok || !res.body || Number(res.headers.get('content-length')) > max) throw Error('Respuesta inválida');
  const chunks = [];
  let size = 0;
  for await (const part of res.body) {
    size += part.length;
    if (size > max) throw Error('Archivo demasiado grande');
    chunks.push(part);
  }
  return Buffer.concat(chunks);
}

const clean = text => typeof text === 'string' && text.length <= 150
  ? text.replaceAll('\\q', '"').replace(/\s+/g, ' ').trim() : '';

function validYear(year, builder) {
  return Number.isInteger(year) && year >= (builder ? 2017 : 2012) && year <= new Date().getUTCFullYear();
}

function fromKing(item, type, translations) {
  const en = clean(item?.name);
  if (!en || !['home', 'builderBase'].includes(item.village)) return;
  const builder = item.village === 'builderBase';
  // El año de desarrollo del TID no siempre coincide con la publicación.
  const year = Number(en.match(/\b20\d\d\b/)?.[0]);
  const slug = en.toLowerCase().replace(/[^a-z0-9 '-]/g, '').replaceAll(' ', '_');
  const path = type + '/' + (builder ? 'builder-base/' : 'home-village/') + slug + '.webp';
  return {
    id: item._id, en, es: clean(translations[item.TID?.name]), url: king + path,
    section: (type === 'decorations' ? 'decos' : 'obstacles') + (builder ? '2' : ''),
    year: validYear(year, builder) ? year : undefined,
    shop: type === 'decorations' && (item.not_in_shop === false || !!item.pass_reward ||
      ['League Medals', 'Sparky Stones'].includes(item.build_resource)),
  };
}

function fromTracker(item) {
  const en = clean(item?.name);
  const match = /^sprites\/((?:18|8)\d{6})\.webp(?:\?v=[a-z0-9]+)?$/i.exec(item?.image);
  if (!match || !en || !['home', 'builder'].includes(item.village) ||
      !['decoration', 'obstacle'].includes(item.kind)) return;
  return {
    id: Number(match[1]), en, url: tracker + item.image,
    section: (item.kind === 'decoration' ? 'decos' : 'obstacles') + (item.village === 'builder' ? '2' : ''),
    year: validYear(item.year, item.village === 'builder') ? item.year : undefined,
    shop: ['Permanently Available Decorations', 'Clan War League Decorations'].includes(item.section),
    category: [clean(item.section), ...(Array.isArray(item.tags) ? item.tags.map(clean) : [])].join(' '),
  };
}

function theme(item) {
  const labels = item.en + ' ' + (item.category ?? '');
  if (/clashmas|christmas|xmas/i.test(labels)) return 'christmas';
  if (/halloween|clash.?o.?ween/i.test(labels)) return 'halloween';
  if (/anniversary|birthday|clashiversary/i.test(labels)) return 'birthday';
  if (/permanently available obstacles/i.test(labels)) return 'common';
  if (/permanently available decorations|clan war league decorations/i.test(labels)) return 'store';
  return 'event';
}

async function image(get, url, signal) {
  const bytes = await read(get, url, 512 * 1024, signal);
  if (bytes.length < 30 || bytes.toString('ascii', 0, 4) !== 'RIFF' ||
      bytes.readUInt32LE(4) + 8 !== bytes.length || bytes.toString('ascii', 8, 12) !== 'WEBP' ||
      !['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('ascii', 12, 16)) ||
      (bytes.toString('ascii', 12, 16) === 'VP8X' && (bytes[20] & 2))) throw Error('WebP inválido');
  return bytes;
}

export async function discover(existing, get = fetch) {
  const signal = AbortSignal.timeout(90000);
  const json = async url => JSON.parse((await read(get, url, 4 * 1024 * 1024, signal)).toString());
  const issues = new Set();
  const [decos, obstacles, translations, other] = await Promise.all([
    json(king + 'static_data/decorations.json').catch(() => null),
    json(king + 'static_data/obstacles.json').catch(() => null),
    json(king + 'translations/ES.json').catch(() => null),
    json(tracker + 'api/items').catch(() => null),
  ]);
  if (!translations) issues.add('ClashKing ES');
  const candidates = new Map();
  let available = 0;
  function collect(source, rows, parse) {
    if (!Array.isArray(rows) || !rows.length || rows.length > 5000) return issues.add(source);
    let valid = false;
    for (const row of rows) {
      const entry = parse(row);
      if (!entry || !Number.isInteger(entry.id) ||
          Math.floor(entry.id / 1e6) !== (entry.section.startsWith('decos') ? 18 : 8)) {
        issues.add(source);
        continue;
      }
      valid = true;
      if (battleRemains.has(entry.id)) continue;
      const prev = candidates.get(entry.id);
      if (prev && prev.section !== entry.section) {
        issues.add(source);
        continue;
      }
      // ClashKing aporta la traducción y Clash Tools aporta la categoría y el año.
      candidates.set(entry.id, prev ? { ...prev, category: entry.category, year: entry.year ?? prev.year,
        shop: prev.shop || entry.shop, alternate: entry.url } : entry);
    }
    if (valid) available++;
  }
  collect('ClashKing', decos?.items, row => fromKing(row, 'decorations', translations ?? {}));
  collect('ClashKing', obstacles?.items, row => fromKing(row, 'obstacles', translations ?? {}));
  collect('Clash Tools', other, fromTracker);

  const changes = [];
  const queue = [];
  for (const entry of candidates.values()) {
    const { id, section, en, es, year, shop } = entry;
    const old = existing.get(id);
    if (old && old.section !== section) continue;
    if (base.has(id)) {
      // Guardar únicamente campos útiles para completar la ficha local. No
      // contar estas entradas como altas ni perder datos si una fuente falla.
      const category = theme(entry);
      const supplement = {
        base: true, section, ids: [id], year: year ?? old?.year, es: es || old?.es,
        theme: category === 'event' ? old?.theme : category, shop: shop || old?.shop,
      };
      if ((supplement.year || supplement.es || supplement.theme || supplement.shop) &&
          JSON.stringify(supplement) !== JSON.stringify(old)) changes.push({ details: supplement });
      continue;
    }
    const details = { section, ids: [id], en, es: es || spanish.get(id) || en, year, shop, theme: theme(entry) };
    if (old) {
      // Completar traducciones tardías sin degradar datos si falla una fuente.
      const better = { ...old, es: es || old.es || details.es,
        year: validYear(old.year, section.endsWith('2')) ? old.year : year,
        theme: !old.theme || old.theme === 'event' ? details.theme : old.theme, shop: old.shop || shop };
      if (JSON.stringify(old) !== JSON.stringify(better)) changes.push({ details: better });
    } else {
      queue.push({ entry, details });
    }
  }
  if (queue.length > 50) {
    issues.add('batch');
    queue.length = 50;
  }
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const { entry, details } = queue.shift();
      let bytes;
      for (const url of [entry.url, entry.alternate].filter(Boolean)) {
        try {
          bytes = await image(get, url, signal);
          break;
        } catch { /* Intentar la otra fuente para el mismo ID. */ }
      }
      if (bytes) changes.push({ details, bytes });
      else issues.add('images');
    }
  }));
  return { changes, issues: [...issues], available };
}
