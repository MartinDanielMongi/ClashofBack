// Actualización manual del catálogo de datos, sin consultas externas en tiempo de ejecución.
import { writeFile } from 'node:fs/promises';
const repo = 'mathsman5133/coc.py';
const revision =
  process.argv[2] ?? (await (await fetch('https://api.github.com/repos/' + repo + '/commits/master')).json()).sha;
if (!/^[a-f0-9]{40}$/.test(revision)) throw Error('Revisión inválida');
async function read(path) {
  const res = await fetch('https://raw.githubusercontent.com/' + repo + '/' + revision + '/' + path);
  if (!res.ok) throw Error('No se pudo descargar ' + path);
  return res.text();
}
const [data, translations, license] = await Promise.all([
  read('coc/static/static_data.json').then(JSON.parse),
  read('coc/static/translations.json').then(JSON.parse),
  read('LICENSE'),
]);
const items = {};
for (const type of ['buildings', 'traps', 'heroes', 'troops', 'spells']) {
  for (const item of data[type]) {
    if ((item.village && item.village !== 'home') || !item.levels?.length) continue;
    const levels = item.levels.map((l) => [
      l.level,
      l.required_townhall,
      l.required_lab_level || 0,
      l.required_hero_tavern_level || 0,
    ]);
    items[item._id] = { name: translations[item.TID?.name]?.ES || item.name, type, category: item.type, levels };
  }
}
// Datos de TH19 aún ausentes en coc.py. Conservar la entrada original cuando el catálogo la incorpore.
// IDs: https://github.com/ClashKingInc/ClashKingAssets/blob/996a639ec887560bead815f76bc3942d1c931930/assets/static_data/buildings.json
// Niveles: https://supercell.com/en/games/clashofclans/blog/release-notes/the-clash-of-titans-update-is-rolling-out/
for (const [id, name, category, firstTH, count] of [
  [1000105, 'Templo de los guardianes', 'Army', 19, 1],
  [1000106, 'Cuartel de escuadrones', 'Army', 8, 12],
  [1000107, 'Torre pinchuda', 'Defense', 19, 2],
  [1000108, 'Torre pirotécnica', 'Defense', 19, 2],
]) {
  const levels = Array.from({ length: count }, (_, i) => [i + 1, Math.min(19, firstTH + i), 0, 0]);
  items[id] ??= { name, type: 'buildings', category, levels };
}
if (!items[1000001] || !items[4000000] || !license.includes('MIT License')) throw Error('Revisar origen de datos');
await writeFile(new URL('./catalog.json', import.meta.url), JSON.stringify({ revision, items }) + '\n');
await writeFile(
  new URL('./catalog-license.txt', import.meta.url),
  'https://github.com/' + repo + '/tree/' + revision + '/coc/static\n\n' + license,
);
console.log(revision, Object.keys(items).length);
