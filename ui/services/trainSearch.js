import trains from './trainNames.json' with { type: 'json' };

function normalize(text) {
  return text.toLowerCase().replace(/express\b|\bexp\b/g, 'ex')
    .replace(/\bsuperfast\b/g, 'sf').replace(/[^a-z0-9]/g, '');
}

const index = trains.map(([number, name]) => ({ number, name, key: normalize(name) }));

export function searchTrains(value) {
  const query = normalize(value);
  if (query.length < 2) return [];
  const matches = [];
  for (const item of index) {
    const { number, key } = item;
    const rank = number === query || key === query ? 0
      : number.startsWith(query) || key.startsWith(query) ? 1
      : key.includes(query) || (number + key).startsWith(query) ? 2 : -1;
    if (rank >= 0) matches.push({ ...item, rank });
  }
  return matches.sort((a,b) => a.rank - b.rank).slice(0, 12);
}
