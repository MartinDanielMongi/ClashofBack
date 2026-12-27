// El índice mide desarrollo y experiencia. No usa el rango de trofeos ni el registro privado.
export const sizes = [5, 10, 15, 20, 25, 30, 35, 40, 45, 50];
const model = {
  weights: { townHall: 40, heroes: 30, units: 15, spells: 5, warStars: 10 },
  townHallCap: 19,
  starCap: 1500,
  closeMargin: 1,
};
const validTag = /^#[0289PYLQGRJCUV]{3,15}$/;
const fail = (status, message) => Object.assign(new Error(message), { status });
const incomplete = () =>
  fail(503, 'Faltan datos de jugadores. Volvé a intentar para evaluar a todos los miembros.');
const round = (value) => Math.round(value * 10) / 10;
const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;

function progress(items, slots) {
  if (!Array.isArray(items)) throw incomplete();
  const levels = items
    .filter((item) => item.village === 'home')
    .map((item) => {
      if (
        !(item.maxLevel > 0) ||
        !Number.isFinite(item.maxLevel) ||
        !Number.isFinite(item.level) ||
        item.level < 0
      )
        throw incomplete();
      return Math.min(1, item.level / item.maxLevel);
    });
  if (!levels.length) return 0;
  if (!slots) return mean(levels);
  // Los puestos todavía sin desbloquear aportan cero.
  return (
    levels
      .sort((a, b) => b - a)
      .slice(0, slots)
      .reduce((a, b) => a + b, 0) / slots
  );
}

export function playerStats(profile) {
  const { townHallLevel: townHall, warStars } = profile;
  if (!Number.isInteger(townHall) || townHall < 1 || !Number.isInteger(warStars) || warStars < 0)
    throw incomplete();
  const heroes = progress(profile.heroes, 4);
  const units = progress(profile.troops);
  const spells = progress(profile.spells);
  const w = model.weights;
  const score =
    w.townHall * Math.min(1, townHall / model.townHallCap) +
    w.heroes * heroes +
    w.units * units +
    w.spells * spells +
    w.warStars * Math.min(1, warStars / model.starCap);
  return { townHall, warStars, heroes: heroes * 100, units: units * 100, spells: spells * 100, score };
}

function team(clan, roster, size) {
  // Elegir con valores sin redondear y desempatar siempre de la misma forma.
  const ranked = roster
    .sort(
      (a, b) =>
        b.score - a.score || b.townHall - a.townHall || b.warStars - a.warStars || a.tag.localeCompare(b.tag),
    )
    .map(({ tag, name, townHall, warStars, heroes, units, spells, score }) => ({
      tag,
      name,
      townHall,
      warStars,
      heroes,
      units,
      spells,
      score,
    }));
  // La simulación en el navegador usa la misma precisión al cambiar titulares.
  const players = ranked.slice(0, size);
  const metrics = ['score', ...Object.keys(model.weights)];
  const average = Object.fromEntries(metrics.map((key) => [key, round(mean(players.map((p) => p[key])))]));
  return {
    tag: clan.tag,
    name: clan.name,
    evaluated: ranked.length,
    average,
    players,
    reserves: ranked.slice(size),
  };
}

function validateRoster(clan) {
  const members = clan.memberList;
  if (
    !Array.isArray(members) ||
    members.length > 50 ||
    (clan.members != null && clan.members !== members.length) ||
    members.some((m) => !validTag.test(m.tag))
  )
    throw incomplete();
  if (members.length < sizes[0]) throw fail(422, clan.name + ' necesita al menos 5 miembros para formar un equipo.');
}

export function createRosterReader(read, { cacheStats = true } = {}) {
  // Con el cliente compartido, conservar solo su vencimiento de perfiles.
  const cache = cacheStats ? new Map() : null;
  let active = 0;
  async function stats(tag, clanTag, current) {
    const cached = cache?.get(tag);
    if (cached?.clanTag === clanTag && cached.until > Date.now()) return cached.stats;
    let profile;
    try {
      profile = current?.tag === tag ? current : await read('players/' + encodeURIComponent(tag));
    } catch (error) {
      if (error.status === 429) throw error;
      throw incomplete();
    }
    if (profile?.tag !== tag || profile.clan?.tag !== clanTag)
      throw fail(409, 'Cambió la lista de miembros. Actualizá el panel y volvé a intentar.');
    const stats = {
      ...playerStats(profile),
      warPreference: ['in', 'out'].includes(profile.warPreference) ? profile.warPreference : null,
    };
    if (cache) {
      cache.delete(tag);
      if (cache.size >= 500) cache.delete(cache.keys().next().value);
      cache.set(tag, { clanTag, stats, until: Date.now() + 300000 });
    }
    return stats;
  }

  return async function readRosters(sides, profile, signal) {
    for (const side of sides) validateRoster(side);
    if (active >= 2) throw fail(429, 'Hay otros análisis en curso. Reintentá en unos segundos.');
    active++;
    try {
      const jobs = sides.flatMap((side) =>
        side.memberList.map(({ tag, name }) => ({ tag, name, clanTag: side.tag })),
      );
      if (new Set(jobs.map((job) => job.tag)).size !== jobs.length) throw incomplete();

      // La primera falla detiene la cola. Dejar terminar los pedidos en curso antes de liberar el cupo.
      let cursor = 0,
        failure;
      const deadline = Date.now() + 24000;
      async function worker() {
        while (!failure && cursor < jobs.length) {
          const job = jobs[cursor++];
          try {
            if (signal?.aborted || Date.now() > deadline) throw incomplete();
            Object.assign(job, await stats(job.tag, job.clanTag, profile));
          } catch (error) {
            failure ??= error;
          }
        }
      }
      await Promise.all(Array.from({ length: 4 }, worker));
      if (failure) throw failure;
      return jobs;
    } finally {
      active--;
    }
  };
}

export function createComparison(read, readRosters = createRosterReader(read)) {
  async function loadClan(tag) {
    const result = await read('clans/' + encodeURIComponent(tag));
    if (result?.tag !== tag) throw incomplete();
    return result;
  }
  return async function compare({ clan: ownClan, profile, homeTag = ownClan?.tag }, rivalTag, signal) {
    if (!validTag.test(homeTag) || !validTag.test(rivalTag)) throw fail(400, 'Tag de clan inválido.');
    if (homeTag === rivalTag)
      throw fail(400, ownClan ? 'Buscá un clan distinto al tuyo.' : 'Elegí dos clanes diferentes.');
    const clan = ownClan ?? await loadClan(homeTag);
    validateRoster(clan);
    const opponent = await loadClan(rivalTag);
    const jobs = await readRosters([clan, opponent], profile, signal);
    const availableSizes = sizes.filter(
      (n) => n <= Math.min(clan.memberList.length, opponent.memberList.length),
    );
    const size = Math.min(15, availableSizes.at(-1));
    const home = team(clan, jobs.slice(0, clan.memberList.length), size);
    const away = team(opponent, jobs.slice(clan.memberList.length), size);
    const margin = round(Math.abs(home.average.score - away.average.score));
    const favorite =
      margin < model.closeMargin ? null : home.average.score > away.average.score ? home.tag : away.tag;
    return { home, away, model, margin, favorite, size, sizes: availableSizes };
  };
}
