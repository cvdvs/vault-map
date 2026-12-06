// Serves the map on this computer only, and reads notes from disk when they're asked for.
// 127.0.0.1 means nothing on the local network can reach it. The Content-Security-Policy
// tells the browser to refuse outside connections too. The Host check stops a website
// open in the same browser from reaching these addresses through a trick DNS name.
//
// Every note request carries the list of vaults that are on, and the server answers
// only for those, so an off vault's titles never reach the page. It also carries the map
// version the page holds. Note and vault numbers only mean something inside one version,
// so a request from an older map is refused until Update map reloads the page.
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { readFileSync, statSync, watch } from 'node:fs';
import { execFile } from 'node:child_process';
import { extname, normalize, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load as parseYaml } from 'js-yaml';
import { ROOT, PORT, TENSIONS_FOLDER, MAP_FILE, INDEX_FILE, GROUPS_FILE, ruleFor, folderShown, isMetaFile, savedGroups, writeAtomic } from './scan.mjs';

const NEIGHBOR_LIMIT = 200;
const SEARCH_LIMIT = 12;
const LENS_LIMIT = 40;
const GROUPS = ['Work', 'Research', 'Personal', 'Ungrouped'];
const ORIGINS = [`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`];
const REFRESH_GAP = 5 * 60 * 1000;
const REFRESH_DELAY = 3000; // after the last change, so a batch of new files counts as one
const root = fileURLToPath(new URL('..', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.woff2': 'font/woff2' };
const VENDOR = {
  '/vendor/three.module.js': 'node_modules/three/build/three.module.min.js',
  '/vendor/OrbitControls.js': 'node_modules/three/examples/jsm/controls/OrbitControls.js',
  '/vendor/marked.js': 'node_modules/marked/lib/marked.esm.js',
  '/vendor/purify.js': 'node_modules/dompurify/dist/purify.es.mjs',
};
for (const [family, pkg] of [['alegreya-sans', 'alegreya-sans'], ['spectral', 'spectral']]) {
  for (const set of ['latin', 'latin-ext']) {
    for (const weight of [400, 500]) {
      VENDOR[`/vendor/${family}-${set}-${weight}.woff2`] = `node_modules/@fontsource/${pkg}/files/${family}-${set}-${weight}-normal.woff2`;
    }
  }
}

const nameKey = (s) => s.normalize('NFC').trim().toLowerCase();
const plain = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

let mapTime = 0;
let byPath;
let folderCounts;
let map;
let notes;
let neighbors;
let byName;
function load() {
  mapTime = statSync(MAP_FILE).mtimeMs;
  map = JSON.parse(readFileSync(MAP_FILE, 'utf8'));
  const index = JSON.parse(readFileSync(INDEX_FILE, 'utf8'));
  notes = index.notes.map(([vault, rel, name, type, degree], id) => ({
    id, vault, rel, name, type, degree, cluster: map.cluster[id], small: map.small[id], plain: plain(name),
    updated: map.updated?.[id] ?? 0, bridge: map.bridge?.[id] ?? 0,
  }));
  neighbors = notes.map(() => []);
  for (let i = 0; i < index.links.length; i += 2) {
    neighbors[index.links[i]].push(index.links[i + 1]);
    neighbors[index.links[i + 1]].push(index.links[i]);
  }
  byPath = new Map();
  folderCounts = new Map();
  byName = new Map();
  for (const n of notes) {
    byPath.set(`${n.vault}\0${n.rel}`, n.id);
    const parts = n.rel.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const key = `${n.vault}\0${parts.slice(0, i).join('/')}`;
      folderCounts.set(key, (folderCounts.get(key) ?? 0) + 1);
    }
    const key = nameKey(n.name);
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(n);
  }
}
load();
const reloadIfBaked = () => { if (statSync(MAP_FILE).mtimeMs !== mapTime) load(); }; // a bake from the terminal

// Refresh runs in its own process, so the map stays responsive while the vaults are read.
// A change that arrives during a scan may have been missed by it, so one more scan follows.
// A full rebuild is the same bake as `npm run bake`: it redraws the sections, so every note
// may move. It shares the running flag with refresh, so the two never write the map at once.
const refresh = { running: false, full: false, again: false, rebuild: false, last: 0, added: 0, removed: 0 };
function runRefresh(force, full = false) {
  if (refresh.running) { refresh.again ||= force; refresh.rebuild ||= full; return; }
  if (!force && !full && Date.now() - refresh.last < REFRESH_GAP) return;
  refresh.running = true;
  refresh.full = full;
  refresh.last = Date.now();
  const script = join(root, full ? 'scripts/bake.mjs' : 'scripts/refresh.mjs');
  execFile(process.execPath, [script], { maxBuffer: 1e7 }, (error, stdout) => {
    refresh.running = false;
    refresh.full = false;
    if (refresh.rebuild) { refresh.rebuild = false; refresh.again = false; setImmediate(runRefresh, true, true); }
    else if (refresh.again) { refresh.again = false; setImmediate(runRefresh, true); }
    if (error) { console.error(`${full ? 'rebuild' : 'refresh'} failed:`, error.message); return; }
    if (full) { // the bake's printout names sections, so it stays unread
      load();
      refresh.added = 0; // a bake renumbers every note, so the counts no longer mean anything
      refresh.removed = 0;
      announce('map');
      return;
    }
    const result = JSON.parse(stdout);
    if (result.added || result.removed || result.linksChanged) {
      load();
      refresh.added += result.added;
      refresh.removed += result.removed;
      announce('map');
    } else reloadIfBaked(); // a date changed, no note numbers did
  });
}

// The tree reads folders from disk every time, so it always shows what's really there.
async function folderListing(vault, dir) {
  const name = map.vaults[vault]?.name;
  if (!name) return null;
  const rule = ruleFor(name);
  const named = (d) => ({ name: d.split('/').pop(), dir: d, count: folderCounts.get(`${vault}\0${d}`) ?? 0 });
  if (dir === '') {
    if (rule.roots.length > 1) return { folders: rule.roots.map(named).filter((f) => f.count > 0), files: [] };
    if (rule.roots[0] !== '.') dir = rule.roots[0];
  } else if (!folderShown(rule, dir)) return null;

  let entries;
  try { entries = await readdir(join(ROOT, name, dir), { withFileTypes: true }); } catch { return { folders: [], files: [] }; }
  const byTitle = (a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base', numeric: true });
  const path = (entry) => (dir ? `${dir}/${entry}` : entry);
  const folders = entries.filter((e) => e.isDirectory() && folderShown(rule, path(e.name))).map((e) => named(path(e.name))).sort(byTitle);
  const files = entries.filter((e) => e.isFile() && e.name.endsWith('.md') && !isMetaFile(e.name))
    .map((e) => ({ name: e.name.slice(0, -3), index: byPath.get(`${vault}\0${path(e.name)}`) ?? null }))
    .sort(byTitle);
  return { folders, files };
}

// Live updates: the vault folders are watched, and open pages are told something changed.
// The message carries no names. Pages then ask for the folders they're allowed to see.
const listeners = new Set();
const announce = (message) => { for (const res of listeners) res.write(`data: ${message}\n\n`); };
let treeTimer = null;
let refreshTimer = null;
function watchVaults() {
  watch(ROOT, { recursive: true }, (eventType, file) => {
    if (eventType !== 'rename' || !file) return;
    const parts = file.split('/');
    if (parts.some((p) => p.startsWith('.') || p === 'raw' || p === 'node_modules')) return;
    if (extname(file) && !file.endsWith('.md')) return;
    clearTimeout(treeTimer);
    treeTimer = setTimeout(() => announce('tree'), 300);
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => runRefresh(true), REFRESH_DELAY);
  });
}

function search(query, on, small) {
  const words = plain(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const whole = words.join(' ');
  const rank = (n) => (n.plain === whole ? 0 : n.plain.startsWith(whole) ? 1 : n.plain.includes(whole) ? 2 : 3);
  return notes
    .filter((n) => on.has(n.vault) && (small || !n.small) && words.every((w) => n.plain.includes(w)))
    .sort((a, b) => rank(a) - rank(b) || b.degree - a.degree)
    .slice(0, SEARCH_LIMIT)
    .map((n) => ({ index: n.id, name: n.name, vault: map.vaults[n.vault].name }));
}

// Each lens sorts the notes that are on by this score, highest first. Forgotten weighs age
// against links, so an old note with no links beats an old note everything points to, and the
// square root keeps age in play: a spring note with a link or two can beat a summer orphan.
const LENSES = {
  forgotten: (n, today) => (today - n.updated) / Math.sqrt(1 + n.degree),
  recent: (n) => n.updated,
  bridges: (n) => n.bridge,
};
const listed = (n) => ({ index: n.id, name: n.name, vault: map.vaults[n.vault].name });

function lens(name, on, small) {
  const today = Math.floor(Date.now() / 86400000);
  const score = new Map(notes.map((n) => [n.id, LENSES[name](n, today)]));
  return notes
    .filter((n) => on.has(n.vault) && (small || !n.small) && score.get(n.id) > 0)
    .sort((a, b) => score.get(b.id) - score.get(a.id) || b.degree - a.degree)
    .slice(0, LENS_LIMIT)
    .map(listed);
}

const tensionsPath = TENSIONS_FOLDER.toLowerCase();
const inTensions = (rel) => `/${rel.toLowerCase()}`.includes(`/${tensionsPath}/`);
function tensions(on) {
  return notes
    .filter((n) => on.has(n.vault) && inTensions(n.rel))
    .sort((a, b) => b.updated - a.updated)
    .map(listed);
}

// What the page gets up front: geometry and vault names, whichever vaults are on. Everything
// worded from inside a vault is left out here and comes from sectionLabels, for the vaults on.
const pageMap = () => JSON.stringify({
  ...map,
  clusters: map.clusters.map(({ name, titled, ...cluster }) => cluster),
  crossings: map.crossings?.map(({ a, b }) => ({ a, b })),
  kinds: map.kinds?.map(() => null),
  hasTensions: notes.some((n) => inTensions(n.rel)), // yes or no only, so the page can hide the button
});

// A section keeps its own name only when every vault in it is on, because that name may come from
// any of them. With part of it off it goes by the largest vault that's on. Crossings follow the
// same rule on both sides, and a kind shows when a vault that's on uses it.
function sectionLabels(on) {
  const whole = (cluster) => Object.keys(cluster.byVault).length > 0 && Object.keys(cluster.byVault).every((v) => on.has(Number(v)));
  const sectionName = (cluster) => {
    if (whole(cluster)) return cluster.name;
    const [largest] = Object.entries(cluster.byVault).filter(([v]) => on.has(Number(v))).sort((a, b) => b[1] - a[1]);
    return largest ? map.vaults[largest[0]].name.replace(/ Wiki$/, '') : null;
  };
  const kindsOn = new Set(notes.filter((n) => on.has(n.vault)).map((n) => map.kind?.[n.id]));
  return {
    sections: map.clusters.map(sectionName),
    crossings: map.crossings?.map(({ a, b, terms }) => (whole(map.clusters[a]) && whole(map.clusters[b]) ? terms : null)),
    kinds: map.kinds?.map((kind, k) => (kindsOn.has(k) ? kind : null)),
  };
}

// Saves a vault's group. Notes stay where they are until the next bake, so note numbers and
// map.version don't change, and the vault's switch stays as it was.
function setGroup(vault, group) {
  const current = JSON.parse(readFileSync(MAP_FILE, 'utf8'));
  const entry = current.vaults.find((v) => v.name === vault);
  if (!entry || !GROUPS.includes(group)) return false;
  writeAtomic(GROUPS_FILE, JSON.stringify({ ...savedGroups(), [vault]: group }, null, 2));
  entry.group = group;
  writeAtomic(MAP_FILE, JSON.stringify(current));
  load();
  return true;
}

const brief = (n) => ({ index: n.id, name: n.name, type: n.type });
const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).map((s) => String(s).replace(/\[\[|\]\]/g, ''));
const day = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : '');

async function clusterNotes(cluster, on) {
  return notes
    .filter((n) => n.cluster === cluster && on.has(n.vault))
    .sort((a, b) => b.degree - a.degree)
    .map((n) => [n.id, n.name]);
}

// The real links between notes in one cluster, drawn when the camera is close.
function clusterLinks(cluster, on, small) {
  const shown = (n) => n.cluster === cluster && on.has(n.vault) && (small || !n.small);
  const pairs = [];
  for (const n of notes) {
    if (!shown(n)) continue;
    for (const other of neighbors[n.id]) {
      if (other > n.id && shown(notes[other])) pairs.push(n.id, other);
    }
  }
  return pairs;
}

async function noteDetail(id, on) {
  const note = notes[id];
  if (!note || !on.has(note.vault)) return null;
  const vault = map.vaults[note.vault].name;
  let text;
  try { text = await readFile(join(ROOT, vault, note.rel), 'utf8'); } catch { return { gone: true, name: note.name }; }

  let meta = {};
  let body = text;
  if (text.startsWith('---')) {
    const end = text.indexOf('\n---', 3);
    if (end > 0) {
      body = text.slice(end + 4);
      try { meta = parseYaml(text.slice(3, end)) ?? {}; } catch { meta = {}; }
    }
  }
  // Wikilinks become links the panel can follow, but only to notes in a vault that's on.
  const resolve = (target) => {
    const found = byName.get(nameKey(target.split('/').pop())) ?? [];
    return found.find((n) => n.vault === note.vault) ?? found.find((n) => on.has(n.vault));
  };
  const markdown = body.replace(/!?\[\[([^\]\n]+)\]\]/g, (_, inner) => {
    const [targetPart, ...alias] = inner.split('|');
    const target = targetPart.split('#')[0].replace(/\\$/, '').trim();
    const shown = (alias.join('|') || targetPart).replace(/[\\[\]]/g, '').trim();
    const found = target && resolve(target);
    return found ? `[${shown}](#note-${found.id})` : shown;
  });
  const linked = neighbors[id].map((i) => notes[i]).filter((n) => on.has(n.vault)).sort((a, b) => b.degree - a.degree);
  return {
    index: id, vaultIndex: note.vault, rel: note.rel, name: note.name, title: typeof meta.title === 'string' ? meta.title : note.name,
    vault, type: typeof meta.type === 'string' ? meta.type : note.type,
    created: day(meta.created), updated: day(meta.updated),
    source: list(meta.source_refs), tags: list(meta.tags),
    markdown, linkedTotal: linked.length, linked: linked.slice(0, NEIGHBOR_LIMIT).map(brief),
    obsidian: `obsidian://open?vault=${encodeURIComponent(vault)}&file=${encodeURIComponent(note.rel.replace(/\.md$/, ''))}`,
  };
}

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

const OLD_MAP_REFUSED = /^\/api\/(search|labels|tensions|lens\/|cluster\/|links\/|note\/)/;

async function answer(req, res) {
  if (!new RegExp(`^(127\\.0\\.0\\.1|localhost):${PORT}$`).test(req.headers.host ?? '')) { res.writeHead(403).end(); return; }
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  if (OLD_MAP_REFUSED.test(path) && url.searchParams.get('map') !== String(map.version)) { json(res, 409, { error: 'map changed' }); return; }
  const on = new Set((url.searchParams.get('on') ?? '').split(',').filter(Boolean).map(Number));
  const small = url.searchParams.get('small') !== '0';

  if (path === '/api/search') {
    json(res, 200, search(url.searchParams.get('q') ?? '', on, small));
    return;
  }
  if (path === '/api/labels') {
    json(res, 200, sectionLabels(on));
    return;
  }
  if (path === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    res.write(': connected\n\n');
    listeners.add(res);
    req.on('close', () => listeners.delete(res));
    return;
  }
  if (path === '/api/tree') {
    // By name, so the tree stays live on a page holding an older map and can't land on the wrong
    // vault after a bake renumbers them. The page asks only for vaults that are on, and the reply's
    // version says whether its note numbers fit that page.
    const vault = map.vaults.findIndex((v) => v.name === url.searchParams.get('vault'));
    const listing = vault >= 0 ? await folderListing(vault, url.searchParams.get('dir') ?? '') : null;
    if (listing) json(res, 200, { ...listing, version: map.version }); else json(res, 404, { error: 'not available' });
    return;
  }
  if (path === '/api/status') {
    reloadIfBaked();
    json(res, 200, { version: map.version, running: refresh.running, full: refresh.full || refresh.rebuild, added: refresh.added, removed: refresh.removed });
    return;
  }
  // These two change things on disk, so they must come from this server's own page.
  if (req.method === 'POST' && !ORIGINS.includes(req.headers.origin)) { json(res, 403, { error: 'wrong origin' }); return; }
  if (path === '/api/refresh' && req.method === 'POST') {
    runRefresh(url.searchParams.has('now'), url.searchParams.has('full'));
    json(res, 200, { running: refresh.running });
    return;
  }
  if (path === '/api/tensions') {
    json(res, 200, tensions(on));
    return;
  }
  if (path === '/api/group' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    let vault, group;
    try { ({ vault, group } = JSON.parse(body)); } catch { /* falls through to the refusal below */ }
    if (setGroup(vault, group)) json(res, 200, { vault, group }); else json(res, 400, { error: 'unknown vault or group' });
    return;
  }

  const lensName = path.match(/^\/api\/lens\/(forgotten|recent|bridges)$/);
  if (lensName) {
    json(res, 200, lens(lensName[1], on, small));
    return;
  }

  const api = path.match(/^\/api\/(cluster|links|note)\/(\d+)$/);
  if (api) {
    const id = Number(api[2]);
    if (api[1] === 'cluster') { json(res, 200, await clusterNotes(id, on)); return; }
    if (api[1] === 'links') { json(res, 200, clusterLinks(id, on, small)); return; }
    const detail = await noteDetail(id, on);
    if (detail) json(res, 200, detail); else json(res, 404, { error: 'not available' });
    return;
  }

  if (path === '/map.json') {
    reloadIfBaked();
    refresh.added = 0; // this page is taking the update, so the next count starts over
    refresh.removed = 0;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(pageMap());
    return;
  }

  const file = VENDOR[path] ?? join('public', normalize(path === '/' ? 'index.html' : path));
  if (!VENDOR[path] && !file.startsWith('public')) { res.writeHead(403).end(); return; }
  try {
    const body = await readFile(join(root, file));
    res.writeHead(200, {
      'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'",
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
}

// A request that can't be answered, such as a path that isn't a valid URL, ends that request only.
createServer((req, res) => {
  answer(req, res).catch((error) => {
    console.error('request failed:', error.message);
    if (!res.headersSent) res.writeHead(400);
    res.end();
  });
}).listen(PORT, '127.0.0.1', () => {
  console.log(`Vault Map on http://127.0.0.1:${PORT}`);
  runRefresh(true);
  watchVaults();
});

// Inside the Mac app: if the app ever dies without stopping the server, the server stops itself.
if (process.env.VAULT_MAP_APP) setInterval(() => { if (process.ppid === 1) process.exit(0); }, 5000);
