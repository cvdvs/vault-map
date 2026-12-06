// Bakes the map: finds clusters, places them, places notes inside them, picks the
// streams to draw. Writes map.json and index.json to the app's data folder.
//
// map.json holds geometry plus section names, crossing terms and kind names, and no paths. The
// server strips those three before the page gets it, and hands them over only for vaults that are on.
//
// Run: node scripts/bake.mjs
import Graph from 'graphology';
import louvain from 'graphology-communities-louvain';
import { forceSimulation, forceManyBody, forceLink, forceCollide, forceX, forceY, forceZ } from 'd3-force-3d';
import { scan, SECTION_NAMES, IGNORE_TAGS, ISLANDS, isSmallNote, kindList, kindOf, nameKey, writeAtomic, MAP_FILE, INDEX_FILE } from './scan.mjs';

const HUB_DEGREE = 120;  // links beyond this and a note stops shaping the clusters
const HUB_KEPT_LINKS = 12; // a hub keeps this many links, so it sits inside its subject
const MIN_CLUSTER = 30;
const PERSONAL_RESOLUTION = 1.5; // above 1, so Louvain finds smaller sections
const MAX_CROSSINGS = 20;
const MAX_CROSSING_TERMS = 4;
const COMMON_TAG_SHARE = 0.015; // a tag on more of Work and Research than this says too little

const STREAM_SAMPLES = 26;
const CLUSTER_SCALE = 10; // cluster radius = this × cube root of its note count

const started = performance.now();
const seconds = () => Math.round((performance.now() - started) / 100) / 10;
const seeded = (seed) => () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
const round = (v) => Math.round(v * 10) / 10;
const topKey = (votes) => Object.entries(votes).sort((a, b) => b[1] - a[1])[0]?.[0];

const { vaults, notes, links, missingTags } = scan();
// Links between two clusters before a stream is drawn: 90 on a map of about 200,000 links, fewer on
// a smaller one, so a small set of vaults still shows its streams.
const MIN_STREAM = Math.max(8, Math.min(90, Math.round(links.length / 2250)));
console.log(`scan ${seconds()}s · ${notes.length} notes · ${links.length} connections`);

// ---- who connects to whom ----
const degree = new Map(notes.map((n) => [n.id, 0]));
for (const { a, b } of links) { degree.set(a, degree.get(a) + 1); degree.set(b, degree.get(b) + 1); }
const isHub = (id) => degree.get(id) > HUB_DEGREE;
const neighbors = new Map(notes.map((n) => [n.id, []]));
for (const { a, b } of links) { neighbors.get(a).push(b); neighbors.get(b).push(a); }

// Missing tag pages act as hidden connectors: never drawn, but papers that share one belong together.
const connectors = [...missingTags].filter(([, ids]) => ids.size >= 2 && ids.size <= HUB_DEGREE);

const graph = new Graph({ type: 'undirected' });
for (const n of notes) graph.addNode(String(n.id));
for (const { a, b } of links) if (!isHub(a) && !isHub(b)) graph.addUndirectedEdge(String(a), String(b));
for (const [tag, ids] of connectors) {
  graph.addNode(tag);
  for (const id of ids) graph.addUndirectedEdge(tag, String(id));
}

// ---- clusters ----
const byId = new Map(notes.map((n) => [n.id, n]));
const community = louvain(graph, { rng: seeded(7) });

// Personal gets a pass of its own, over its own links, so it splits into real sections.
// Work and Research keep what the pass over everything gave them.
const personal = new Graph({ type: 'undirected' });
for (const n of notes) if (n.group === 'Personal') personal.addNode(String(n.id));
for (const { a, b } of links) {
  if (byId.get(a).group === 'Personal' && byId.get(b).group === 'Personal' && !isHub(a) && !isHub(b)) personal.addUndirectedEdge(String(a), String(b));
}
const personalCommunity = personal.size ? louvain(personal, { rng: seeded(7), resolution: PERSONAL_RESOLUTION }) : {};
const personalOffset = Math.max(...Object.values(community)) + 1;
const clusterOf = new Map(notes.map((n) => [n.id, n.group === 'Personal'
  ? personalOffset + (personalCommunity[String(n.id)] ?? 0)
  : community[String(n.id)]]));

const sizes = (ids) => { const s = {}; for (const id of ids) { const c = clusterOf.get(id); s[c] = (s[c] ?? 0) + 1; } return s; };
const groupVotes = {};
for (const n of notes) {
  const c = clusterOf.get(n.id);
  groupVotes[c] ??= {};
  groupVotes[c][n.group] = (groupVotes[c][n.group] ?? 0) + 1;
}
const big = new Map(Object.entries(sizes(notes.map((n) => n.id)))
  .filter(([, size]) => size >= MIN_CLUSTER)
  .map(([c]) => [Number(c), topKey(groupVotes[c])]));

// Hubs, members of tiny clusters, and notes sitting in another group's cluster all join the
// cluster in their own group that most of their links go to. Notes with none become dust.
const belongs = (id) => {
  const c = clusterOf.get(id);
  return !isHub(id) && big.has(c) && big.get(c) === byId.get(id).group;
};
const settled = new Map(notes.filter((n) => belongs(n.id)).map((n) => [n.id, clusterOf.get(n.id)]));
for (const n of notes) {
  if (settled.has(n.id)) continue;
  const votes = {};
  for (const other of neighbors.get(n.id)) {
    const c = settled.get(other);
    if (c != null && big.get(c) === n.group) votes[c] = (votes[c] ?? 0) + 1;
  }
  settled.set(n.id, votes && topKey(votes) != null ? Number(topKey(votes)) : -1);
}
console.log(`clusters ${seconds()}s · ${big.size} clusters · ${[...settled.values()].filter((c) => c === -1).length} dust notes`);

// ---- names ----
// "sectionNames" in the config: [{ name, anchors: [note names] }]. A Work or Research cluster with
// no entry shows its most connected note, so it's never blank.
//
// Personal and Ungrouped names come only from a vault or top-level folder name, never a note title.
const nameList = SECTION_NAMES;

const folderNamed = (group) => group === 'Personal' || group === 'Ungrouped';
const folderLabel = (folder) => folder.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());
const usedNames = new Set();
function nameFromFolder(members, mainVault) {
  const counts = {};
  for (const n of members) if (n.vault === mainVault && n.folder !== '(top level)') counts[n.folder] = (counts[n.folder] ?? 0) + 1;
  const vault = mainVault.replace(/ Wiki$/, '');
  const whole = members.filter((n) => n.vault === mainVault).length === notes.filter((n) => n.vault === mainVault).length;
  const main = topKey(counts);
  const base = whole || !main ? vault : `${vault}: ${folderLabel(main)}`;
  let name = base;
  for (let nth = 2; usedNames.has(name); nth++) name = `${base} ${nth}`;
  usedNames.add(name);
  return name;
}

const clusterIds = [...big.keys()].sort((a, b) => [...settled.values()].filter((c) => c === b).length - [...settled.values()].filter((c) => c === a).length);
const clusters = clusterIds.map((key) => {
  const members = notes.filter((n) => settled.get(n.id) === key);
  const inside = new Map(members.map((n) => [n.id, neighbors.get(n.id).filter((o) => settled.get(o) === key).length]));
  const ranked = [...members].sort((x, y) => inside.get(y.id) - inside.get(x.id));
  const vaultCounts = {};
  for (const n of members) vaultCounts[n.vault] = (vaultCounts[n.vault] ?? 0) + 1;
  const mainVault = topKey(vaultCounts);
  const names = new Set(members.map((n) => n.name));
  const group = big.get(key);
  const entry = folderNamed(group) ? null : nameList.find((e) => e.anchors.some((a) => names.has(a)));
  return {
    key, members, group, mainVault,
    name: entry?.name ?? (folderNamed(group) ? nameFromFolder(members, mainVault) : ranked[0].name),
    named: !!entry || folderNamed(group),
    top: folderNamed(group) ? [] : ranked.slice(0, 5).map((n) => n.name),
    radius: CLUSTER_SCALE * Math.cbrt(members.length),
  };
});
const index = new Map(clusters.map((c, i) => [c.key, i]));

// ---- how much links each pair of clusters ----
const between = new Map();
for (const { a, b } of links) {
  const ca = settled.get(a);
  const cb = settled.get(b);
  if (ca === -1 || cb === -1 || ca === cb) continue;
  const [x, y] = [index.get(ca), index.get(cb)].sort((p, q) => p - q);
  const key = `${x},${y}`;
  if (!between.has(key)) between.set(key, []);
  between.get(key).push([a, b]);
}

// ---- place clusters: each group is its own island, linked clusters sit closer ----
const place = clusters.map((c, i) => {
  const [x, y, z] = ISLANDS[c.group] ?? ISLANDS.Ungrouped;
  const rand = seeded(i + 11);
  return { i, r: c.radius, ax: x, ay: y, az: z, x: x + (rand() - 0.5) * 200, y: (rand() - 0.5) * 200, z: z + (rand() - 0.5) * 200 };
});
const placeLinks = [...between].map(([key, list]) => {
  const [source, target] = key.split(',').map(Number);
  return { source, target, weight: list.length };
}).filter((l) => clusters[l.source].group === clusters[l.target].group);
const maxWeight = Math.max(...placeLinks.map((l) => l.weight));
forceSimulation(place, 3)
  .force('charge', forceManyBody().strength(-800))
  .force('link', forceLink(placeLinks).id((d) => d.i)
    .distance((l) => place[l.source.i].r + place[l.target.i].r + 70)
    .strength((l) => 0.01 + 0.3 * Math.sqrt(l.weight / maxWeight)))
  .force('collide', forceCollide((d) => d.r * 1.35).iterations(3))
  .force('x', forceX((d) => d.ax).strength(0.07))
  .force('y', forceY((d) => d.ay).strength(0.07))
  .force('z', forceZ((d) => d.az).strength(0.06))
  .stop()
  .tick(500);
console.log(`cluster layout ${seconds()}s`);

// ---- place notes inside each cluster, one small simulation at a time ----
const position = new Map();
clusters.forEach((c, i) => {
  const ids = new Set(c.members.map((n) => n.id));
  const nodes = c.members.map((n) => ({ id: n.id }));
  const seen = new Set();
  const inner = [];
  for (const n of c.members) {
    const mine = neighbors.get(n.id).filter((o) => ids.has(o));
    for (const o of isHub(n.id) ? mine.slice(0, HUB_KEPT_LINKS) : mine) {
      if (isHub(o) && !isHub(n.id)) continue;
      const key = n.id < o ? `${n.id},${o}` : `${o},${n.id}`;
      if (!seen.has(key)) { seen.add(key); inner.push({ source: n.id, target: o }); }
    }
  }
  forceSimulation(nodes, 3)
    .force('charge', forceManyBody().strength(-10).theta(0.9))
    .force('link', forceLink(inner).id((d) => d.id).distance(5).strength(0.35))
    .force('x', forceX(0).strength(0.04))
    .force('y', forceY(0).strength(0.04))
    .force('z', forceZ(0).strength(0.04))
    .stop()
    .tick(140);
  const mean = [0, 0, 0];
  for (const d of nodes) { mean[0] += d.x; mean[1] += d.y; mean[2] += d.z; }
  mean.forEach((_, k) => { mean[k] /= nodes.length; });
  const spread = nodes.map((d) => Math.hypot(d.x - mean[0], d.y - mean[1], d.z - mean[2])).sort((a, b) => a - b);
  const scale = c.radius / (spread[Math.floor(spread.length * 0.95)] || 1);
  const at = place[i];
  for (const d of nodes) {
    position.set(d.id, [at.x + (d.x - mean[0]) * scale, at.y + (d.y - mean[1]) * scale, at.z + (d.z - mean[2]) * scale]);
  }
});
console.log(`note layout ${seconds()}s`);

// Dust: a thin shell around its group's island, so unlinked notes stay visible but quiet.
const dustRandom = seeded(3);
const reach = {};
clusters.forEach((c, i) => {
  const [x, y, z] = ISLANDS[c.group] ?? ISLANDS.Ungrouped;
  const d = Math.hypot(place[i].x - x, place[i].y - y, place[i].z - z) + c.radius;
  reach[c.group] = Math.max(reach[c.group] ?? 0, d);
});
for (const n of notes) {
  if (settled.get(n.id) !== -1) continue;
  const [x, y, z] = ISLANDS[n.group] ?? ISLANDS.Ungrouped;
  const u = dustRandom() * 2 - 1;
  const angle = dustRandom() * Math.PI * 2;
  const radius = (reach[n.group] ?? 120) * (1.08 + dustRandom() * 0.14);
  const flat = Math.sqrt(1 - u * u);
  position.set(n.id, [x + radius * flat * Math.cos(angle), y + radius * u, z + radius * flat * Math.sin(angle)]);
}

// ---- colors: evenly through each group's hue arc, stepping around so neighbors differ ----
function oklch(l, c, hueDegrees) {
  const h = (hueDegrees * Math.PI) / 180;
  const a = c * Math.cos(h);
  const b = c * Math.sin(h);
  const L = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const M = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const S = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
    -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
    -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S,
  ];
  const gamma = (v) => {
    const x = Math.min(1, Math.max(0, v));
    return x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055;
  };
  return `#${linear.map((v) => Math.round(gamma(v) * 255).toString(16).padStart(2, '0')).join('')}`;
}
// One palette per look. Each is [hue from, hue to, lightness a, lightness b, chroma].
const PALETTES = {
  atlas: { Work: [18, 98, 0.74, 0.82, 0.13], Research: [150, 262, 0.74, 0.82, 0.13], Personal: [345, 375, 0.74, 0.82, 0.09], Ungrouped: [110, 130, 0.74, 0.82, 0.09] },
  plate: { Work: [20, 88, 0.42, 0.53, 0.12], Research: [150, 268, 0.4, 0.5, 0.1], Personal: [345, 375, 0.45, 0.55, 0.11], Ungrouped: [110, 130, 0.45, 0.55, 0.08] },
};
const perGroup = {};
const colorFor = clusters.map((c) => {
  const nth = (perGroup[c.group] = (perGroup[c.group] ?? -1) + 1);
  return Object.fromEntries(Object.entries(PALETTES).map(([look, palette]) => {
    const [from, to, light, lighter, chroma] = palette[c.group] ?? palette.Ungrouped;
    return [look, oklch(nth % 2 ? light : lighter, chroma, from + ((nth * 0.618034) % 1) * (to - from))];
  }));
});

// ---- bridge: how many clusters of its own group a note joins, and how evenly ----
// Inverse Simpson over the other clusters it links to: links split evenly across four count as 4,
// links that all go to one count as 1. Minus 1, so a page tied to one neighbor scores nothing
// however many links it has. The log of the link count then separates a real junction from a
// note with one link each way.
const rawBridge = notes.map((n) => {
  const own = settled.get(n.id);
  const counts = {};
  let total = 0;
  for (const other of neighbors.get(n.id)) {
    const c = settled.get(other);
    if (c === -1 || c === own || big.get(c) !== n.group) continue;
    counts[c] = (counts[c] ?? 0) + 1;
    total++;
  }
  if (!total || own === -1) return 0;
  const evenness = 1 / Object.values(counts).reduce((sum, count) => sum + (count / total) ** 2, 0);
  return (evenness - 1) * Math.log2(1 + total);
});
const maxBridge = Math.max(...rawBridge);
const bridge = rawBridge.map((v) => Math.round((v / maxBridge) * 1000) / 1000);

// ---- crossings: Work and Research share no links, so look for shared tags and note names ----
// Only notes settled in a Work or Research cluster count. Personal is never read here.
const STRUCTURAL_TAGS = new Set([...IGNORE_TAGS, 'hub', 'qa', 'dashboard', 'index', 'moc', 'todo', 'draft',
  'author', 'person', 'philosopher', 'book', 'book-chapter', 'book-synthesis', 'primary-source', 'foundational', 'foundations',
  'overview', 'introduction', 'definition', 'example', 'reference', 'review', 'case-study', 'principle', 'principles']);
const crossingNotes = notes.filter((n) => settled.get(n.id) !== -1 && (n.group === 'Work' || n.group === 'Research'));
const noteTypes = new Set(crossingNotes.map((n) => n.type).filter(Boolean).flatMap((t) => [t, `${t}s`]));
const cleanTag = (tag) => tag.toLowerCase().split('/').pop().replace(/_/g, '-');
const isSpecific = (tag) => !STRUCTURAL_TAGS.has(tag) && !noteTypes.has(tag) && !/^(\d{4}$|batch-|cluster-|ingest-|p\d$)/.test(tag);

const terms = new Map(); // term -> { label, work and research: Map(cluster index -> notes), notes }
const addTerm = (key, label, n) => {
  if (!terms.has(key)) terms.set(key, { label, work: new Map(), research: new Map(), notes: 0 });
  const term = terms.get(key);
  const side = n.group === 'Work' ? term.work : term.research;
  const c = index.get(settled.get(n.id));
  side.set(c, (side.get(c) ?? 0) + 1);
  term.notes++;
};
for (const n of crossingNotes) {
  for (const tag of new Set(n.tags.map(cleanTag))) if (isSpecific(tag)) addTerm(`tag ${tag}`, tag, n);
  if (isSpecific(cleanTag(n.name))) addTerm(`name ${nameKey(n.name)}`, n.name, n);
}

const crossingPairs = new Map();
for (const [key, term] of terms) {
  if (!term.work.size || !term.research.size) continue;
  if (term.notes > crossingNotes.length * COMMON_TAG_SHARE) continue;
  // Rare terms weigh more. Shares ask whether the term really lives in this pair of clusters:
  // a tag scattered across ten clusters adds almost nothing to any one pair, which also stops
  // the biggest clusters winning on size alone. A tag needs two notes on each side, because
  // one note each is usually two different meanings of the same word. A note name stands alone.
  const isName = key.startsWith('name');
  const rarity = Math.log(crossingNotes.length / term.notes);
  const onSide = (side) => [...side.values()].reduce((sum, count) => sum + count, 0);
  const workTotal = onSide(term.work);
  const researchTotal = onSide(term.research);
  for (const [a, onWork] of term.work) {
    for (const [b, onResearch] of term.research) {
      if (!isName && Math.min(onWork, onResearch) < 2) continue;
      const pair = `${a},${b}`;
      if (!crossingPairs.has(pair)) crossingPairs.set(pair, { a, b, score: 0, shared: [] });
      const weight = rarity * (onWork / workTotal) * (onResearch / researchTotal) * Math.log2(1 + Math.min(onWork, onResearch));
      crossingPairs.get(pair).score += weight;
      crossingPairs.get(pair).shared.push([term.label, weight]);
    }
  }
}
const crossings = [...crossingPairs.values()]
  .map((c) => ({ a: c.a, b: c.b, score: round(c.score), terms: c.shared.sort((x, y) => y[1] - x[1]).slice(0, MAX_CROSSING_TERMS).map(([label]) => label) }))
  .sort((x, y) => y.score - x.score)
  .slice(0, MAX_CROSSINGS);

// ---- write ----
const vaultIndex = new Map(vaults.map((v, i) => [v.name, i]));
const outIndex = new Map(notes.map((n, i) => [n.id, i]));

const pick = seeded(21);
const streams = [...between]
  .filter(([, list]) => list.length >= MIN_STREAM)
  .map(([key, list]) => {
    const [a, b] = key.split(',').map(Number);
    const sample = [...list].sort(() => pick() - 0.5).slice(0, STREAM_SAMPLES);
    const pairs = sample.map(([x, y]) => (index.get(settled.get(x)) === a ? [x, y] : [y, x]))
      .map(([x, y]) => [outIndex.get(x), outIndex.get(y)]);
    return { a, b, count: list.length, pairs };
  });

const kinds = kindList(notes);
const map = {
  vaults: vaults.map((v) => ({ name: v.name, group: v.group })),
  clusters: clusters.map((c, i) => {
    const byVault = {};
    for (const n of c.members) byVault[vaultIndex.get(n.vault)] = (byVault[vaultIndex.get(n.vault)] ?? 0) + 1;
    return {
      name: c.name, group: c.group, colors: colorFor[i], radius: round(c.radius),
      center: [round(place[i].x), round(place[i].y), round(place[i].z)], byVault,
    };
  }),
  position: notes.flatMap((n) => position.get(n.id).map(round)),
  vault: notes.map((n) => vaultIndex.get(n.vault)),
  cluster: notes.map((n) => (settled.get(n.id) === -1 ? -1 : index.get(settled.get(n.id)))),
  small: notes.map((n) => (isSmallNote(n) ? 1 : 0)),
  updated: notes.map((n) => n.updated),
  kind: notes.map((n) => kindOf(kinds, n)),
  bridge,
  kinds,
  crossings,
  streams,
  version: Date.now(),
};

// The private index the server uses to look notes up. The server never serves this file, so
// note titles reach the page only when the server hands them over for a vault that's on.
// Written first: the server reloads when map.json changes, and both must be in place by then.
writeAtomic(INDEX_FILE, JSON.stringify({
  notes: notes.map((n) => [vaultIndex.get(n.vault), n.rel, n.name, n.type ?? n.folder, degree.get(n.id)]),
  links: links.flatMap((l) => [l.a, l.b]),
}));
writeAtomic(MAP_FILE, JSON.stringify(map));

console.log(`done ${seconds()}s · ${streams.length} streams · ${Math.round(JSON.stringify(map).length / 1e5) / 10} MB · ${Math.round(process.memoryUsage().rss / 1e6)} MB memory`);
for (const c of clusters) {
  const parts = Object.entries(c.members.reduce((s, n) => ({ ...s, [n.vault]: (s[n.vault] ?? 0) + 1 }), {})).map(([v, n]) => `${v} ${n}`).join(', ');
  console.log(`${c.named ? ' ' : '?'} ${String(c.members.length).padStart(5)} ${c.group.padEnd(8)} ${c.name} | ${c.top.slice(0, 3).join(' ; ')} | ${parts}`);
}
console.log('crossings:');
for (const c of crossings) console.log(`${String(c.score).padStart(7)}  ${clusters[c.a].name} / ${clusters[c.b].name}: ${c.terms.join(', ')}`);
