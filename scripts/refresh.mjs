// Picks up changes in the vaults without a full bake. Existing notes keep their place.
// A new note goes next to the notes it links to, or into its group's outer shell if it
// links to nothing. A new vault lands in Ungrouped, switched off until it's placed.
// Prints counts only, never titles. A full `npm run bake` is still the way to redraw clusters.
import { readFileSync } from 'node:fs';
import { scan, ISLANDS, isSmallNote, kindList, kindOf, ruleFor, writeAtomic, MAP_FILE, INDEX_FILE } from './scan.mjs';

const map = JSON.parse(readFileSync(MAP_FILE, 'utf8'));
const index = JSON.parse(readFileSync(INDEX_FILE, 'utf8'));
const { vaults, notes, links } = scan();

const keyOf = (vault, rel) => `${vault}\0${rel}`;
const wasAt = new Map(index.notes.map(([v, rel], i) => [keyOf(map.vaults[v].name, rel), i]));
const nowHere = new Set(notes.map((n) => keyOf(n.vault, n.rel)));

for (const v of vaults) if (!map.vaults.some((m) => m.name === v.name)) map.vaults.push({ name: v.name, group: v.group });
const vaultIndex = new Map(map.vaults.map((v, i) => [v.name, i]));

// Old notes keep their order, removed ones drop out, added ones go on the end.
const keptOld = index.notes.map((_, i) => i).filter((i) => nowHere.has(keyOf(map.vaults[index.notes[i][0]].name, index.notes[i][1])));
const oldToNew = new Map(keptOld.map((old, i) => [old, i]));
const added = notes.filter((n) => !wasAt.has(keyOf(n.vault, n.rel)));
const removed = index.notes.length - keptOld.length;

const output = new Map(); // scan id -> output index
for (const n of notes) {
  const old = wasAt.get(keyOf(n.vault, n.rel));
  if (old != null) output.set(n.id, oldToNew.get(old));
}
added.forEach((n, i) => output.set(n.id, keptOld.length + i));

const position = keptOld.flatMap((i) => map.position.slice(i * 3, i * 3 + 3));
const cluster = keptOld.map((i) => map.cluster[i]);
const newLinks = links.flatMap((l) => [output.get(l.a), output.get(l.b)]);
const neighbors = new Map();
for (let i = 0; i < newLinks.length; i += 2) {
  for (const [a, b] of [[newLinks[i], newLinks[i + 1]], [newLinks[i + 1], newLinks[i]]]) {
    if (!neighbors.has(a)) neighbors.set(a, []);
    neighbors.get(a).push(b);
  }
}

let seed = 12345;
const random = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
const shellRadius = (group) => Math.max(120, ...map.clusters.filter((c) => c.group === group).map((c) => {
  const island = ISLANDS[group];
  return (Math.hypot(c.center[0] - island[0], c.center[1] - island[1], c.center[2] - island[2]) + c.radius) * 1.15;
}));

added.forEach((n, i) => {
  const at = keptOld.length + i;
  const placed = (neighbors.get(at) ?? []).filter((o) => o < at);
  const sameGroup = placed.filter((o) => cluster[o] >= 0 && map.clusters[cluster[o]].group === n.group);
  if (sameGroup.length) {
    const votes = {};
    for (const o of sameGroup) votes[cluster[o]] = (votes[cluster[o]] ?? 0) + 1;
    const home = Number(Object.entries(votes).sort((a, b) => b[1] - a[1])[0][0]);
    const nearby = sameGroup.filter((o) => cluster[o] === home);
    for (let k = 0; k < 3; k++) {
      const mean = nearby.reduce((sum, o) => sum + position[o * 3 + k], 0) / nearby.length;
      position.push(Math.round((mean + (random() - 0.5) * 12) * 10) / 10);
    }
    cluster.push(home);
  } else {
    const island = ISLANDS[n.group] ?? ISLANDS.Ungrouped;
    const u = random() * 2 - 1;
    const angle = random() * Math.PI * 2;
    const flat = Math.sqrt(1 - u * u);
    const r = shellRadius(n.group);
    position.push(
      Math.round((island[0] + r * flat * Math.cos(angle)) * 10) / 10,
      Math.round((island[1] + r * u) * 10) / 10,
      Math.round((island[2] + r * flat * Math.sin(angle)) * 10) / 10,
    );
    cluster.push(-1);
  }
});

const byKey = new Map(notes.map((n) => [keyOf(n.vault, n.rel), n]));
const inOrder = [
  ...keptOld.map((old) => byKey.get(keyOf(map.vaults[index.notes[old][0]].name, index.notes[old][1]))),
  ...added,
];
const nextNotes = inOrder.map((n) => [vaultIndex.get(n.vault), n.rel, n.name, n.type ?? n.folder, (neighbors.get(output.get(n.id)) ?? []).length]);

const linksChanged = newLinks.length !== index.links.length || newLinks.some((v, i) => v !== index.links[i]);
const changed = added.length > 0 || removed > 0;

// Read groups.json again here: the scan takes seconds, and a vault may have been moved meanwhile.
let regrouped = false;
for (const { name } of vaults) {
  const entry = map.vaults[vaultIndex.get(name)];
  const group = ruleFor(name).group;
  if (entry.group !== group) { entry.group = group; regrouped = true; }
}

// A map from before these arrays existed gets them here, until the next bake fills in bridge.
map.kinds ??= kindList(notes);
const updated = inOrder.map((n) => n.updated);
const kind = inOrder.map((n) => kindOf(map.kinds, n));
const lensChanged = !map.updated || updated.some((v, i) => v !== map.updated[i]) || kind.some((v, i) => v !== map.kind[i]);

if (changed || lensChanged) {
  map.updated = updated;
  map.kind = kind;
  map.bridge = [...keptOld.map((old) => map.bridge?.[old] ?? 0), ...added.map(() => 0)];
}
if (changed) {
  map.position = position;
  map.vault = inOrder.map((n) => vaultIndex.get(n.vault));
  map.cluster = cluster;
  map.small = inOrder.map((n) => (isSmallNote(n) ? 1 : 0));
  map.clusters.forEach((c, i) => {
    c.byVault = {};
    map.cluster.forEach((home, n) => { if (home === i) c.byVault[map.vault[n]] = (c.byVault[map.vault[n]] ?? 0) + 1; });
  });
  map.streams = map.streams.map((s) => ({
    ...s,
    pairs: s.pairs.filter(([a, b]) => oldToNew.has(a) && oldToNew.has(b)).map(([a, b]) => [oldToNew.get(a), oldToNew.get(b)]),
  }));
  map.version = Date.now();
}
// An edited date or a moved vault keeps every note's number, so version stays put.
// The index goes first: the server reloads when map.json changes, and both must be in place by then.
if (changed || linksChanged) writeAtomic(INDEX_FILE, JSON.stringify({ notes: nextNotes, links: newLinks }));
if (changed || lensChanged || regrouped) writeAtomic(MAP_FILE, JSON.stringify(map));
console.log(JSON.stringify({ added: added.length, removed, linksChanged, notes: nextNotes.length }));
