// Reads every vault in the vaults folder from disk and turns it into notes + links.
// Read-only: nothing here writes to a vault.
import { readdirSync, readFileSync, writeFileSync, renameSync, statSync, existsSync, mkdirSync } from 'node:fs';
import { join, relative, resolve, basename, extname } from 'node:path';
import { homedir, platform } from 'node:os';
import { fileURLToPath } from 'node:url';
import { load as parseYaml } from 'js-yaml';

// Settings come from vault-map.config.json next to package.json (see config.example.json).
// Every setting is optional. VAULT_MAP_CONFIG points at another file.
const CONFIG_FILE = process.env.VAULT_MAP_CONFIG ?? fileURLToPath(new URL('../vault-map.config.json', import.meta.url));
const config = (() => {
  if (!existsSync(CONFIG_FILE)) return {};
  try { return JSON.parse(readFileSync(CONFIG_FILE, 'utf8')); } catch (error) {
    console.error(`Can't read ${CONFIG_FILE}: ${error.message}`);
    process.exit(1);
  }
})();
// "~/" means your home folder. Any other relative path starts at the project folder.
const PROJECT = fileURLToPath(new URL('..', import.meta.url));
const home = (path) => resolve(PROJECT, path.replace(/^~(?=$|\/)/, homedir()));

export const ROOT = home(process.env.VAULT_MAP_ROOT ?? config.root ?? '~/Documents/Obsidian');
export const PORT = Number(process.env.VAULT_MAP_PORT ?? config.port ?? 4620);
export const TENSIONS_FOLDER = config.tensionsFolder ?? 'contradictions';
export const SECTION_NAMES = config.sectionNames ?? [];
// Tags too general to say two sections share a theme, on top of the built-in list.
export const IGNORE_TAGS = (config.ignoreTags ?? []).map((t) => t.toLowerCase());

// The baked map lives outside the project so the packaged app can keep it up to date.
const defaultData = platform() === 'darwin' ? '~/Library/Application Support/Vault Map' : '~/.local/share/vault-map';
export const DATA_DIR = home(process.env.VAULT_MAP_DATA ?? config.dataDir ?? defaultData);
mkdirSync(DATA_DIR, { recursive: true });
export const MAP_FILE = join(DATA_DIR, 'map.json');
export const INDEX_FILE = join(DATA_DIR, 'index.json');
export const GROUPS_FILE = join(DATA_DIR, 'groups.json'); // vault name -> the group it was placed in from the app

// The temp name carries the process, because the server and a refresh can write at once.
export const writeAtomic = (path, data) => {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, data);
  renameSync(temp, path);
};

// Where each group's island sits on the map.
export const ISLANDS = { Work: [-470, 0, 0], Research: [470, 0, 0], Personal: [0, 290, 0], Ungrouped: [0, -290, 0] };
// Small notes (one-line claims and the like) can be hidden with a switch in the sidebar.
const SMALL_TYPES = new Set(config.smallTypes ?? ['claim', 'recommendation']);
const SMALL_FOLDERS = new Set(config.smallFolders ?? ['claims', 'recommendations']);
const MAX_KINDS = 12;
export const isSmallNote = (n) => SMALL_TYPES.has(n.type) || SMALL_FOLDERS.has(n.folder);

// roots: the folders that hold notes. skip: paths inside them that don't count.
// A vault missing from this list is picked up with the default rule, group "Ungrouped".
export const VAULTS = config.vaults ?? {};
const NEVER = new Set(config.ignoreVaults ?? []);
const SKIP_FOLDERS = new Set((config.skipFolders ?? ['raw', 'node_modules']).map((f) => f.toLowerCase()));
// Bookkeeping pages that link to everything without saying anything about it.
const META_FILES = new Set((config.skipFiles ?? ['index.md', 'log.md', 'readme.md', 'agents.md', 'claude.md', '_template.md']).map((f) => f.toLowerCase()));

const defaultRule = (name) => ({ group: 'Ungrouped', roots: [existsSync(join(ROOT, name, 'wiki')) ? 'wiki' : '.'], skip: [] });
export function savedGroups() {
  try { return JSON.parse(readFileSync(GROUPS_FILE, 'utf8')); } catch { return {}; }
}
export const ruleFor = (name) => {
  const rule = { skip: [], ...(VAULTS[name] ?? defaultRule(name)) };
  return { ...rule, group: savedGroups()[name] ?? rule.group };
};
export const isMetaFile = (file) => META_FILES.has(file.toLowerCase());

// Whether a folder inside a vault is one the map shows, or leads to one that is. The Mac's disk
// ignores case and join() ignores extra slashes, so only the plain lowercase spelling is compared.
export function folderShown(rule, dir) {
  const plain = dir.toLowerCase();
  const parts = plain.split('/');
  if (parts.some((p) => !p || p === '..' || p.startsWith('.') || SKIP_FOLDERS.has(p))) return false;
  if (rule.skip.some((s) => plain === s.toLowerCase() || plain.startsWith(`${s.toLowerCase()}/`))) return false;
  return rule.roots.some((r) => r === '.' || dir === r || dir.startsWith(`${r}/`) || r.startsWith(`${dir}/`));
}

export function discoverVaults() {
  if (!existsSync(ROOT)) { console.error(`No vaults folder at ${ROOT}. Set "root" in vault-map.config.json.`); process.exit(1); }
  return readdirSync(ROOT)
    .filter((name) => !name.startsWith('.') && !NEVER.has(name))
    .filter((name) => existsSync(join(ROOT, name, '.obsidian')))
    .map((name) => {
      return { name, ...ruleFor(name) };
    });
}

const hiddenOrRaw = (entry) => entry.startsWith('.') || SKIP_FOLDERS.has(entry.toLowerCase());

// A dangling link, or a file deleted during the scan, is skipped so it can't stop the whole map.
const entriesOf = (dir) => { try { return readdirSync(dir); } catch { return []; } };
const statOf = (path) => { try { return statSync(path); } catch { return null; } };

function* walk(dir) {
  for (const entry of entriesOf(dir)) {
    if (hiddenOrRaw(entry)) continue;
    const path = join(dir, entry);
    const stat = statOf(path);
    if (stat?.isDirectory()) yield* walk(path);
    else if (stat && entry.endsWith('.md')) yield path;
  }
}

// Same key Obsidian effectively uses: file name, case-insensitive.
export const nameKey = (s) => s.normalize('NFC').trim().toLowerCase();

function splitFrontmatter(text) {
  if (!text.startsWith('---')) return { yaml: null, body: text };
  const end = text.indexOf('\n---', 3);
  if (end < 0) return { yaml: null, body: text };
  return { yaml: text.slice(3, end), body: text.slice(end + 4) };
}

// [[Target]], [[Target|shown text]], [[Target#heading]], [[folder/Target]], ![[embed]].
// Code is stripped first so examples of link syntax don't count as links.
function wikilinks(text) {
  const clean = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  const targets = [];
  for (const m of clean.matchAll(/\[\[([^\]\n]+)\]\]/g)) {
    const target = m[1].split('|')[0].split('#')[0].replace(/\\$/, '').trim();
    if (!target) continue;
    const ext = extname(target).toLowerCase();
    if (ext && ext !== '.md' && /^\.[a-z0-9]{2,5}$/.test(ext)) continue; // images, PDFs
    targets.push(target.replace(/\.md$/i, ''));
  }
  return targets;
}

// Whole days since 1970, or null if the value isn't a date.
function dayNumber(value) {
  const time = new Date(value instanceof Date ? value : String(value).slice(0, 10)).getTime();
  return Number.isNaN(time) ? null : Math.floor(time / 86400000);
}

function topFolder(vault, rel) {
  const parts = rel.split('/');
  if (parts[0] === 'wiki' && parts.length > 2) return parts[1];
  if (parts.length > 1 && parts[0] !== 'wiki') return parts[0];
  return '(top level)';
}

// The most common note types in Work and Research, plus "other". Only types from those
// groups, so a type used only in Personal never reaches the page through this list.
export function kindList(notes) {
  const counts = {};
  for (const n of notes) {
    if (n.type && (n.group === 'Work' || n.group === 'Research')) counts[n.type] = (counts[n.type] ?? 0) + 1;
  }
  return [...Object.keys(counts).sort((a, b) => counts[b] - counts[a]).slice(0, MAX_KINDS - 1), 'other'];
}
export const kindOf = (kinds, n) => {
  const at = kinds.indexOf(n.type);
  return at >= 0 ? at : kinds.length - 1;
};

export function scan() {
  const vaults = discoverVaults();
  const notes = [];
  const frontmatterFailures = {};
  const seen = new Set();

  for (const vault of vaults) {
    const dir = join(ROOT, vault.name);
    for (const root of vault.roots) {
      const start = join(dir, root);
      if (!existsSync(start)) continue;
      for (const path of walk(start)) {
        const rel = relative(dir, path);
        if (seen.has(path)) continue;
        seen.add(path);
        if (vault.skip.some((s) => rel === s || rel.startsWith(`${s}/`))) continue;
        if (META_FILES.has(basename(path).toLowerCase())) continue;

        let text;
        try { text = readFileSync(path, 'utf8'); } catch { continue; }
        const { yaml } = splitFrontmatter(text);
        let meta = {};
        if (yaml != null) {
          try { meta = parseYaml(yaml) ?? {}; } catch { frontmatterFailures[vault.name] = (frontmatterFailures[vault.name] ?? 0) + 1; }
        }
        if (typeof meta !== 'object') meta = {};
        notes.push({
          id: notes.length,
          vault: vault.name,
          group: vault.group,
          rel,
          name: basename(path, '.md'),
          folder: topFolder(vault.name, rel),
          type: typeof meta.type === 'string' ? meta.type : null,
          tags: Array.isArray(meta.tags) ? meta.tags.filter((t) => typeof t === 'string') : [],
          updated: dayNumber(meta.updated) ?? dayNumber(meta.created) ?? dayNumber(statOf(path)?.mtime),
          has: {
            title: !!meta.title, type: !!meta.type, created: !!meta.created, updated: !!meta.updated,
            source_refs: !!meta.source_refs, related: !!meta.related, tags: !!meta.tags,
          },
          bytes: Buffer.byteLength(text),
          targets: wikilinks(text),
        });
      }
    }
  }

  // Lookup tables: by name inside one vault, and by name across all of them.
  const inVault = new Map();
  const anywhere = new Map();
  const add = (map, key, note) => { if (!map.has(key)) map.set(key, []); map.get(key).push(note); };
  for (const note of notes) {
    add(inVault, `${note.vault}\0${nameKey(note.name)}`, note);
    add(anywhere, nameKey(note.name), note);
  }

  // Everything else on disk, so a link into raw/ reads differently from a dead link.
  const offMapNames = new Map();
  for (const vault of vaults) {
    const names = new Set();
    const collect = (dir) => {
      for (const entry of entriesOf(dir)) {
        if (entry === '.git' || entry === '.obsidian' || entry === 'node_modules') continue;
        const path = join(dir, entry);
        const stat = statOf(path);
        if (stat?.isDirectory()) { if (!entry.startsWith('.')) collect(path); }
        else if (stat) names.add(nameKey(basename(entry, '.md')));
      }
    };
    collect(join(ROOT, vault.name));
    offMapNames.set(vault.name, names);
  }

  const links = new Map(); // "a,b" -> { a, b, cross }
  const tally = { written: 0, resolved: 0, ambiguousInVault: 0, offMap: 0, dead: 0, crossByName: 0 };
  const deadByVault = {};
  const deadNames = new Map();
  const missingTags = new Map(); // tag page that was never created -> notes that point at it

  const pickClosest = (from, candidates) => candidates.reduce((best, c) =>
    (c.rel.length < best.rel.length ? c : best));

  for (const note of notes) {
    for (const raw of note.targets) {
      tally.written++;
      const key = nameKey(raw.split('/').pop());
      let matches = inVault.get(`${note.vault}\0${key}`) ?? [];
      if (raw.includes('/') && matches.length > 1) {
        const suffix = `${raw.toLowerCase()}.md`;
        const exact = matches.filter((m) => m.rel.toLowerCase().endsWith(suffix));
        if (exact.length) matches = exact;
      }
      let target = null;
      let cross = false;
      if (matches.length) {
        target = matches.length === 1 ? matches[0] : pickClosest(note, matches);
        if (matches.length > 1) tally.ambiguousInVault++;
      } else if (offMapNames.get(note.vault).has(key)) {
        tally.offMap++;
        continue;
      } else if (anywhere.has(key)) {
        target = pickClosest(note, anywhere.get(key));
        cross = true;
        tally.crossByName++;
      } else {
        tally.dead++;
        deadByVault[note.vault] = (deadByVault[note.vault] ?? 0) + 1;
        if (note.group !== 'Personal') deadNames.set(raw, (deadNames.get(raw) ?? 0) + 1);
        if (raw.startsWith('Tags/')) {
          if (!missingTags.has(raw)) missingTags.set(raw, new Set());
          missingTags.get(raw).add(note.id);
        }
        continue;
      }
      tally.resolved++;
      if (target.id === note.id) continue;
      const a = Math.min(note.id, target.id);
      const b = Math.max(note.id, target.id);
      const linkKey = `${a},${b}`;
      if (!links.has(linkKey)) links.set(linkKey, { a, b, cross });
    }
  }

  // Same note name in two vaults: not a link in Obsidian, but a possible bridge.
  const sharedNames = {};
  for (const [, group] of anywhere) {
    const inVaults = [...new Set(group.map((n) => n.vault))].sort();
    for (let i = 0; i < inVaults.length; i++) {
      for (let j = i + 1; j < inVaults.length; j++) {
        const pair = `${inVaults[i]} + ${inVaults[j]}`;
        sharedNames[pair] = (sharedNames[pair] ?? 0) + 1;
      }
    }
  }

  return { vaults, notes, links: [...links.values()], missingTags, tally, deadByVault, deadNames, sharedNames, frontmatterFailures };
}
