// Writes a made-up set of vaults to demo/, so the map can be tried without your own notes.
// Every name and sentence is generated here. demo.config.json places three of the vaults in
// groups and leaves Inbox for you to place from the app. Run: npm run demo
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEMO = fileURLToPath(new URL('../demo', import.meta.url));
let seed = 7;
const random = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
const pick = (list) => list[Math.floor(random() * list.length)];
const day = (offset) => new Date(Date.UTC(2026, 0, 1) + offset * 86400000).toISOString().slice(0, 10);

// vault -> folder (a subject) -> words its notes are named from
const VAULTS = {
  'Studio Notes': {
    branding: ['Logo', 'Palette', 'Type scale', 'Brand voice', 'Naming', 'Moodboard', 'Tagline', 'Icon set', 'Wordmark', 'Brand audit', 'Style guide', 'Signage'],
    pricing: ['Retainer', 'Fixed fee', 'Discount', 'Anchor price', 'Proposal', 'Upsell', 'Payment terms', 'Quote', 'Day rate', 'Scope creep', 'Deposit', 'Bundle'],
    research: ['Interview', 'Survey', 'Persona', 'Journey map', 'Usability test', 'Card sort', 'Diary study', 'Heatmap', 'Field visit', 'Tree test', 'Five whys', 'Recruiting'],
    growth: ['Newsletter', 'Landing page', 'Referral', 'Case study', 'Lead magnet', 'Webinar', 'Cold email', 'Launch', 'Waitlist', 'Testimonial', 'Partnership', 'Podcast guest'],
    clients: ['Kickoff', 'Brief', 'Feedback round', 'Handover', 'Contract', 'Status call', 'Revision', 'Sign off', 'Workshop', 'Offboarding', 'Retro', 'Invoice'],
    product: ['Roadmap', 'Onboarding', 'Pricing page', 'Empty state', 'Error message', 'Settings', 'Search', 'Dashboard', 'Notification', 'Checkout', 'Changelog', 'Help center'],
  },
  'Reading Garden': {
    astronomy: ['Comet', 'Nebula', 'Red giant', 'Parallax', 'Exoplanet', 'Eclipse', 'Pulsar', 'Dark matter', 'Quasar', 'Solar wind', 'Kuiper belt', 'Redshift'],
    ecology: ['Mycelium', 'Wetland', 'Keystone species', 'Pollinator', 'Succession', 'Canopy', 'Soil carbon', 'Estuary', 'Coral reef', 'Rewilding', 'Food web', 'Peat bog'],
    typography: ['Gutenberg', 'Blackletter', 'Kerning', 'Old style figures', 'Grotesque', 'Ligature', 'Baseline grid', 'Serif', 'Italic', 'Letterpress', 'Optical size', 'Bauhaus type'],
    attention: ['Working memory', 'Salience', 'Habit loop', 'Cognitive load', 'Flow state', 'Priming', 'Distraction', 'Recall', 'Mind wandering', 'Chunking', 'Spacing effect', 'Focus'],
    music: ['Counterpoint', 'Modal scale', 'Syncopation', 'Drone', 'Fugue', 'Tuning', 'Polyrhythm', 'Cadence', 'Timbre', 'Ostinato', 'Overtone', 'Minimalism'],
    cities: ['Street grid', 'Market square', 'Tram line', 'Courtyard', 'Zoning', 'Public library', 'Riverfront', 'Garden city', 'Arcade', 'Bike lane', 'Night market', 'Commons'],
  },
  'Field Journal': {
    walks: ['River path', 'Ridge loop', 'Old orchard', 'Quarry trail', 'Pine hill', 'Lake shore', 'Mill road', 'North meadow', 'Sea cliff', 'Birch wood'],
    sketches: ['Heron', 'Fern study', 'Bridge', 'Cloud forms', 'Stone wall', 'Lichen', 'Swallows', 'Boathouse', 'Hands', 'Window light'],
    seasons: ['First frost', 'Thaw', 'Long evenings', 'Harvest', 'Storm week', 'Blossom', 'Midsummer', 'Fog days', 'Snowmelt', 'Leaf fall'],
    kitchen: ['Sourdough', 'Plum jam', 'Soup pot', 'Pickles', 'Herb pots', 'Fig tart', 'Broth', 'Dumplings', 'Lemon cake', 'Tea blend'],
  },
  Inbox: {
    '.': ['Loose idea', 'To read later', 'Half thought', 'Quote to check'],
  },
};
const VARIANTS = ['notes', 'example', 'question', 'sketch', 'method', 'history', 'summary', 'critique', 'case', 'draft',
  'timeline', 'glossary', 'reading', 'comparison', 'objection', 'open problem'];
const TYPES = ['concept', 'note', 'source', 'question'];
const VERBS = ['shapes', 'depends on', 'pushes against', 'echoes', 'explains', 'borrows from'];
// A Work subject and a Research subject that share a tag now and then, so the map finds crossings.
const SHARED = { branding: 'letterforms', typography: 'letterforms', research: 'memory', attention: 'memory', growth: 'networks', ecology: 'networks', product: 'wayfinding', cities: 'wayfinding' };

rmSync(DEMO, { recursive: true, force: true });
const notes = [];
for (const [vault, folders] of Object.entries(VAULTS)) {
  mkdirSync(join(DEMO, vault, '.obsidian'), { recursive: true });
  for (const [folder, words] of Object.entries(folders)) {
    for (const word of words) {
      const count = vault === 'Inbox' ? 1 : 8 + Math.floor(random() * 9);
      for (let i = 0; i < count; i++) {
        const name = i === 0 ? word : `${word} ${VARIANTS[i - 1]}`;
        notes.push({ vault, folder, word, name });
      }
    }
  }
}

const byVault = (vault) => notes.filter((n) => n.vault === vault);
let written = 0;
for (const n of notes) {
  const sameWord = notes.filter((o) => o !== n && o.vault === n.vault && o.word === n.word);
  const sameFolder = notes.filter((o) => o !== n && o.vault === n.vault && o.folder === n.folder);
  const links = new Set(sameWord.slice(0, 3).map((o) => o.name));
  for (let i = 0; i < 3; i++) links.add(pick(sameFolder.length ? sameFolder : byVault(n.vault)).name);
  // Most notes also link into a neighboring subject, so the map draws streams between sections.
  const subjects = Object.keys(VAULTS[n.vault]);
  const next = subjects[(subjects.indexOf(n.folder) + (random() < 0.5 ? 1 : subjects.length - 1)) % subjects.length];
  if (random() < 0.55) links.add(pick(byVault(n.vault).filter((o) => o.folder === next)).name);
  links.delete(n.name);
  const tags = [n.folder.replace('.', 'inbox'), ...(SHARED[n.folder] && VAULTS[n.vault][n.folder].indexOf(n.word) < 2 && n.name.endsWith(' example') ? [SHARED[n.folder]] : [])];
  const body = [...links].map((l) => `- ${n.name} ${pick(VERBS)} [[${l}]].`).join('\n');
  const text = `---\ntype: ${pick(TYPES)}\ntags: [${tags.join(', ')}]\nupdated: ${day(Math.floor(random() * 330))}\n---\n\n# ${n.name}\n\nA made-up note about ${n.word.toLowerCase()}, for the demo.\n\n${body}\n`;
  const dir = n.folder === '.' ? join(DEMO, n.vault) : join(DEMO, n.vault, 'wiki', n.folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${n.name}.md`), text);
  written++;
}

// A few tensions: two notes that disagree, kept in a contradictions folder.
for (const [vault, folders] of Object.entries(VAULTS).slice(0, 2)) {
  const dir = join(DEMO, vault, 'wiki', 'contradictions');
  mkdirSync(dir, { recursive: true });
  for (const folder of Object.keys(folders).slice(0, 2)) {
    const [a, b] = folders[folder];
    writeFileSync(join(dir, `${a} vs ${b}.md`), `---\ntype: contradiction\nupdated: ${day(300 + written % 30)}\n---\n\n# ${a} vs ${b}\n\n[[${a}]] says one thing, [[${b}]] says another.\n`);
    written++;
  }
}

console.log(`demo: ${written} notes in ${Object.keys(VAULTS).length} vaults at ${DEMO}`);
