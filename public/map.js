// The map. One draw call for the notes, one for the streams. Switching a vault off changes
// a uniform, so it costs nothing and nothing moves. Frames are drawn only when something
// changed or is moving: when the map sits still, the graphics card does no work.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/OrbitControls.js';
import { marked } from 'marked';
import DOMPurify from 'dompurify';

// The shader writes colors exactly as given, so they match the labels.
THREE.ColorManagement.enabled = false;

const STORAGE_KEY = 'vault-map-switches';
const LOOKS = {
  atlas: { ground: 0x08090a, dust: '#6f6d68', additive: true, linkOpacity: 0.2, noteAlpha: 0.42, streamGain: 1, toneLabels: true, spoke: 0xe9e6df, crossingAlpha: [0.5, 1],
    quiet: '#8a8c94', loud: '#fff4dc', rampAlpha: [0.45, 0.85], kindAlpha: 0.62,
    kinds: ['#6fd28a', '#98a8f4', '#a8d850', '#c08cf0', '#f0706a', '#3fd6c6', '#d8a070', '#58b4ee', '#e0a030', '#f08cc4', '#e6dc6a'] },
  plate: { ground: 0xe8e2d4, dust: '#8d8574', additive: false, linkOpacity: 0.26, noteAlpha: 0.7, streamGain: 1.25, toneLabels: false, spoke: 0x1f1c17, crossingAlpha: [0.55, 1],
    quiet: '#cfc7b4', loud: '#1f1c17', rampAlpha: [0.35, 1], kindAlpha: 0.75,
    kinds: ['#1c7f40', '#3c4cb4', '#567a00', '#7a35b0', '#c0392f', '#00807a', '#8a4a18', '#0f6fa8', '#a36a00', '#c0408a', '#7d7000'] },
};
// A lens recolors the same notes in place. score ranks the notes, and curve keeps the middle of
// the ranks quiet so only the far end stands out. A note with no score stays at the quiet end.
const LENSES = {
  sections: { label: 'Sections' },
  forgotten: { label: 'Forgotten', score: (i) => -map.updated[i], curve: 3.5, detail: 'date',
    line: 'The notes that stand out went longest without an update. The list puts old notes with few links first.' },
  recent: { label: 'Recent', score: (i) => map.updated[i], curve: 3.5, detail: 'date',
    line: 'The notes that stand out were updated most recently.' },
  type: { label: 'Type', line: 'One color for each kind of note. Click a kind to go to an example of it.' },
  bridges: { label: 'Bridges', score: (i) => map.bridge[i] || null, curve: 4, detail: 'vault',
    line: 'The notes that stand out link several sections of their own group, spread evenly across them.' },
  crossings: { label: 'Crossings',
    line: 'These are shared themes, not links. Two sections appear here when their notes use the same tags or note names. Some are real connections, and some are one word meaning two things.' },
};
const LENS_KEY = 'vault-map-lens';
const PANEL_WIDTH = 400;
const SIDEBAR_WIDTH = 300;
const TREE_BATCH = 300;   // files shown per folder before "Show more"
const TENSION_BATCH = 100;
const CROSSING_DASH = [16, 14]; // dash and gap, in map units
const NEAR_FACTOR = 5;     // a cluster counts as near within this many of its radii
const MAX_NOTE_LABELS = 46;
const MAX_SPOKES = 200;
const STREAMS_NEAR = 0.55;     // streams stay faintly visible behind the close-up links
const STREAMS_SELECTED = 0.2;
const STREAMS_LENS = 0.12;     // under a lens the notes carry the picture
const LINKS_LENS = 0.3;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

const map = await (await fetch('/map.json')).json();
const noteCount = map.vault.length;
const notePosition = (i) => new THREE.Vector3(map.position[i * 3], map.position[i * 3 + 1], map.position[i * 3 + 2]);
const clusterCenter = (i) => new THREE.Vector3(...map.clusters[i].center);

// ---- switches: the Personal group starts off, and a new vault starts off until placed ----
// `placed` remembers each vault's group as this page last saw it. A vault leaving Ungrouped
// takes its new group's default (on for Work and Research, off for Personal). A vault moved
// between the other groups keeps its switch as it was.
const startsOn = (v) => v.group === 'Work' || v.group === 'Research';
const defaults = () => Object.fromEntries(map.vaults.map((v) => [v.name, startsOn(v)]));
const groupsNow = () => Object.fromEntries(map.vaults.map((v) => [v.name, v.group]));
function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    const vaults = { ...defaults(), ...saved?.vaults };
    for (const v of map.vaults) if (saved?.placed?.[v.name] === 'Ungrouped' && v.group !== 'Ungrouped') vaults[v.name] = startsOn(v);
    return { vaults, placed: groupsNow(), small: saved?.small ?? true, look: LOOKS[saved?.look] ? saved.look : 'atlas' };
  } catch { return { vaults: defaults(), placed: groupsNow(), small: true, look: 'atlas' }; }
}
const settings = loadSettings();
const saveSettings = () => {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); return true; } catch { return false; /* private window */ }
};
saveSettings(); // so `placed` records the groups this page saw
const vaultOn = (v) => settings.vaults[map.vaults[v].name];
const noteOn = (i) => vaultOn(map.vault[i]) && (settings.small || !map.small[i]);
const onQuery = () => map.vaults.map((_, i) => i).filter(vaultOn).join(',');

// Every request for titles says which vaults are on and which map this page holds. Note numbers
// only mean something inside one map, so after a change the server refuses until Update map.
const MAP_CHANGED = 'The map has changed. Click Update map in the sidebar, then try again.';
async function ask(path) {
  const response = await fetch(`${path}${path.includes('?') ? '&' : '?'}map=${map.version}&on=${onQuery()}`);
  if (response.status !== 409) return response;
  if (updateButton.hidden) checkForChanges(false);
  return null;
}

// ---- scene ----
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
document.body.prepend(renderer.domElement);
renderer.domElement.tabIndex = 0;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(38, 1, 2, 9000);
const HOME = { position: new THREE.Vector3(0, 250, 2120), target: new THREE.Vector3(0, 0, 0) };
camera.position.copy(HOME.position);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.12;
controls.minDistance = 16;
controls.maxDistance = 4500;
controls.zoomToCursor = true;
controls.screenSpacePanning = true;
controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };

const shared = {
  uVaultOn: { value: new Float32Array(16) },
  uSmallOn: { value: 1 },
  uFocus: { value: -1 },
  uFocusAmount: { value: 0 },
  uStreams: { value: 1 },
  uScale: { value: 1 },
  uNoteAlpha: { value: 0.42 },
  uStreamGain: { value: 1 },
  uRamp: { value: new THREE.Vector2() }, // quiet and loud alpha, zero under Sections
};
const syncUniforms = () => {
  map.vaults.forEach((_, i) => { shared.uVaultOn.value[i] = vaultOn(i) ? 1 : 0; });
  shared.uSmallOn.value = settings.small ? 1 : 0;
};

// ---- notes ----
const noteGeometry = new THREE.BufferGeometry();
noteGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(map.position), 3));
noteGeometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(noteCount * 3), 3));
noteGeometry.setAttribute('aVault', new THREE.BufferAttribute(new Float32Array(map.vault), 1));
noteGeometry.setAttribute('aCluster', new THREE.BufferAttribute(new Float32Array(map.cluster), 1));
noteGeometry.setAttribute('aSmall', new THREE.BufferAttribute(new Float32Array(map.small), 1));
noteGeometry.setAttribute('aRamp', new THREE.BufferAttribute(new Float32Array(noteCount), 1));
noteGeometry.setIndex(new THREE.BufferAttribute(new Uint32Array(noteCount), 1)); // draw order

const noteMaterial = new THREE.ShaderMaterial({
  uniforms: shared,
  transparent: true,
  depthTest: false,
  vertexShader: `
    attribute vec3 color;
    attribute float aVault, aCluster, aSmall, aRamp;
    uniform float uVaultOn[16];
    uniform float uSmallOn, uFocus, uFocusAmount, uScale, uNoteAlpha;
    uniform vec2 uRamp;
    varying vec3 vColor;
    varying float vAlpha;
    void main() {
      float on = uVaultOn[int(aVault)] * (aSmall > 0.5 ? uSmallOn : 1.0);
      vec4 view = modelViewMatrix * vec4(position, 1.0);
      gl_Position = projectionMatrix * view;
      if (on < 0.5) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; return; }
      gl_PointSize = clamp(uScale * 4.0 / -view.z, 1.5, 11.0);
      vColor = color;
      vAlpha = (aCluster < 0.0) ? 0.35 : uNoteAlpha;
      if (uRamp.y > 0.0) {
        vAlpha = mix(uRamp.x, uRamp.y, aRamp);
        gl_PointSize = min(gl_PointSize * (1.0 + 0.6 * aRamp), 11.0);
      }
      if (uFocus >= 0.0 && abs(aCluster - uFocus) > 0.5) vAlpha *= 1.0 - 0.86 * uFocusAmount;
    }`,
  fragmentShader: `
    varying vec3 vColor;
    varying float vAlpha;
    void main() {
      if (length(gl_PointCoord - 0.5) > 0.5) discard;
      gl_FragColor = vec4(vColor * vAlpha, vAlpha);
    }`,
});
const notePoints = new THREE.Points(noteGeometry, noteMaterial);
notePoints.frustumCulled = false;
scene.add(notePoints);

// ---- streams: each sampled link leaves its note, pinches into the shared stream, fans out ----
const SEGMENTS = 18;
const pairCount = map.streams.reduce((n, s) => n + s.pairs.length, 0);
const lineVertices = pairCount * SEGMENTS * 2;
const linePosition = new Float32Array(lineVertices * 3);
const lineVaults = new Float32Array(lineVertices * 2);
const lineSmalls = new Float32Array(lineVertices * 2);
const lineEnds = new Float32Array(lineVertices * 2);
const lineStrength = new Float32Array(lineVertices);
const lineAlong = new Float32Array(lineVertices);

const maxCount = Math.max(...map.streams.map((s) => s.count));
let cursor = 0;
map.streams.forEach((stream, streamIndex) => {
  const from = clusterCenter(stream.a);
  const to = clusterCenter(stream.b);
  const axis = to.clone().sub(from).normalize();
  const gateA = from.clone().addScaledVector(axis, map.clusters[stream.a].radius * 1.15);
  const gateB = to.clone().addScaledVector(axis, -map.clusters[stream.b].radius * 1.15);
  // Bow each stream sideways so they don't all pile up along straight lines.
  const side = new THREE.Vector3(Math.sin(streamIndex * 2.4), Math.cos(streamIndex * 1.7), Math.sin(streamIndex * 0.9)).cross(axis).normalize();
  const middle = gateA.clone().lerp(gateB, 0.5).addScaledVector(side, gateA.distanceTo(gateB) * 0.16);
  const strength = 0.07 + 0.2 * Math.sqrt(stream.count / maxCount);

  for (const [noteA, noteB] of stream.pairs) {
    const curve = new THREE.CatmullRomCurve3([notePosition(noteA), gateA, middle, gateB, notePosition(noteB)], false, 'centripetal');
    const points = curve.getPoints(SEGMENTS);
    for (let s = 0; s < SEGMENTS; s++) {
      for (const k of [s, s + 1]) {
        points[k].toArray(linePosition, cursor * 3);
        lineVaults[cursor * 2] = map.vault[noteA];
        lineVaults[cursor * 2 + 1] = map.vault[noteB];
        lineSmalls[cursor * 2] = map.small[noteA];
        lineSmalls[cursor * 2 + 1] = map.small[noteB];
        lineEnds[cursor * 2] = stream.a;
        lineEnds[cursor * 2 + 1] = stream.b;
        lineStrength[cursor] = strength;
        lineAlong[cursor] = k / SEGMENTS;
        cursor++;
      }
    }
  }
});
const lineGeometry = new THREE.BufferGeometry();
lineGeometry.setAttribute('position', new THREE.BufferAttribute(linePosition, 3));
lineGeometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(lineVertices * 3), 3));
lineGeometry.setAttribute('aVaults', new THREE.BufferAttribute(lineVaults, 2));
lineGeometry.setAttribute('aSmalls', new THREE.BufferAttribute(lineSmalls, 2));
lineGeometry.setAttribute('aEnds', new THREE.BufferAttribute(lineEnds, 2));
lineGeometry.setAttribute('aStrength', new THREE.BufferAttribute(lineStrength, 1));

const streamMaterial = new THREE.ShaderMaterial({
  uniforms: shared,
  transparent: true,
  depthTest: false,
  vertexShader: `
    attribute vec3 color;
    attribute vec2 aVaults, aSmalls, aEnds;
    attribute float aStrength;
    uniform float uVaultOn[16];
    uniform float uSmallOn, uFocus, uFocusAmount, uStreamGain, uStreams;
    varying vec3 vColor;
    varying float vAlpha;
    void main() {
      float on = uVaultOn[int(aVaults.x)] * uVaultOn[int(aVaults.y)];
      if (aSmalls.x > 0.5 || aSmalls.y > 0.5) on *= uSmallOn;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      if (on < 0.5 || uStreams < 0.01) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
      vColor = color;
      float base = aStrength * uStreamGain;
      float focused = base;
      if (uFocus >= 0.0) {
        bool touches = abs(aEnds.x - uFocus) < 0.5 || abs(aEnds.y - uFocus) < 0.5;
        focused = touches ? min(base * 3.5, 0.8) : base * 0.08;
      }
      vAlpha = mix(base, focused, uFocusAmount) * uStreams;
    }`,
  fragmentShader: `
    varying vec3 vColor;
    varying float vAlpha;
    void main() { gl_FragColor = vec4(vColor * vAlpha, vAlpha); }`,
});
const streamLines = new THREE.LineSegments(lineGeometry, streamMaterial);
streamLines.frustumCulled = false;
scene.add(streamLines);

// ---- spokes of the selected note ----
const spokePositions = new Float32Array(MAX_SPOKES * 6);
const spokeGeometry = new THREE.BufferGeometry();
spokeGeometry.setAttribute('position', new THREE.BufferAttribute(spokePositions, 3));
spokeGeometry.setDrawRange(0, 0);
const spokeMaterial = new THREE.LineBasicMaterial({ transparent: true, opacity: 0.7, depthTest: false });
const spokes = new THREE.LineSegments(spokeGeometry, spokeMaterial);
spokes.frustumCulled = false;
scene.add(spokes);

const stopPositions = new Float32Array((MAX_SPOKES + 1) * 3);
const stopGeometry = new THREE.BufferGeometry();
stopGeometry.setAttribute('position', new THREE.BufferAttribute(stopPositions, 3));
stopGeometry.setDrawRange(0, 0);
const stopMaterial = new THREE.PointsMaterial({ size: 6, sizeAttenuation: false, depthTest: false });
const stops = new THREE.Points(stopGeometry, stopMaterial);
stops.frustumCulled = false;
scene.add(stops);

// ---- crossings: dashed and straight, so they can't be read as a stream or a link ----
const crossings = map.crossings ?? [];
const crossingFaint = new THREE.LineDashedMaterial({ dashSize: CROSSING_DASH[0], gapSize: CROSSING_DASH[1], transparent: true, depthTest: false });
const crossingStrong = crossingFaint.clone();
const crossingLines = crossings.map(({ a, b }) => {
  const from = clusterCenter(a);
  const to = clusterCenter(b);
  const axis = to.clone().sub(from).normalize();
  const edges = [from.addScaledVector(axis, map.clusters[a].radius), to.addScaledVector(axis, -map.clusters[b].radius)];
  const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(edges), crossingFaint);
  line.computeLineDistances();
  line.frustumCulled = false;
  line.visible = false;
  scene.add(line);
  return line;
});
let chosenCrossing = null;
const crossingOn = ({ a, b, terms }) => terms && visibleNotes(map.clusters[a]) > 0 && visibleNotes(map.clusters[b]) > 0;
function syncCrossings() {
  crossingLines.forEach((line, i) => {
    line.visible = lens === 'crossings' && crossingOn(crossings[i]);
    line.material = crossings[i] === chosenCrossing ? crossingStrong : crossingFaint;
  });
  invalidate();
}
// Frames both sections from the side, so one never hides behind the other.
function flyToCrossing(crossing) {
  chosenCrossing = crossing;
  syncCrossings();
  const from = clusterCenter(crossing.a);
  const to = clusterCenter(crossing.b);
  const middle = from.clone().lerp(to, 0.5);
  const axis = to.clone().sub(from);
  const side = camera.position.clone().sub(controls.target).projectOnPlane(axis.clone().normalize()).normalize();
  const radius = Math.max(map.clusters[crossing.a].radius, map.clusters[crossing.b].radius);
  const fit = (axis.length() / 2 + radius) * 1.15 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  fly(middle.clone().addScaledVector(side, Math.max(fit, radius * NEAR_FACTOR)), middle);
}

// ---- real links inside the clusters the camera is close to, loaded when needed ----
const linkSets = new Map(); // cluster -> { lines, material }, or {} while loading
function styleLinks(material, cluster) {
  material.color.set(map.clusters[cluster].colors[settings.look]);
  material.blending = LOOKS[settings.look].additive ? THREE.AdditiveBlending : THREE.NormalBlending;
  material.needsUpdate = true;
}
function loadLinks(cluster) {
  if (linkSets.has(cluster)) return;
  const set = {};
  linkSets.set(cluster, set);
  ask(`/api/links/${cluster}?small=${settings.small ? 1 : 0}`).then((r) => r?.json()).then((pairs) => {
    if (!pairs || linkSets.get(cluster) !== set) return;
    const positions = new Float32Array(pairs.length * 3);
    pairs.forEach((note, i) => { positions.set(map.position.slice(note * 3, note * 3 + 3), i * 3); });
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    set.material = new THREE.LineBasicMaterial({ transparent: true, opacity: 0, depthTest: false });
    styleLinks(set.material, cluster);
    set.lines = new THREE.LineSegments(geometry, set.material);
    set.lines.frustumCulled = false;
    set.lines.renderOrder = -1; // under the notes
    scene.add(set.lines);
    invalidate();
  });
}
function clearLinks() {
  linkSets.forEach((set) => {
    if (!set.lines) return;
    scene.remove(set.lines);
    set.lines.geometry.dispose();
    set.material.dispose();
  });
  linkSets.clear();
}
function fadeLinks() {
  let fading = false;
  const full = LOOKS[settings.look].linkOpacity;
  linkSets.forEach((set, cluster) => {
    if (!set.material) return;
    const dimmed = focus >= 0 && cluster !== focus;
    const target = !nearClusters.includes(cluster) ? 0 : full * (selected ? 0.45 : 1) * (dimmed ? 0.3 : 1) * (lens === 'sections' ? 1 : LINKS_LENS);
    const gap = target - set.material.opacity;
    if (Math.abs(gap) > 0.004) { set.material.opacity += gap * (reducedMotion ? 1 : 0.2); fading = true; } else set.material.opacity = target;
    set.lines.visible = set.material.opacity > 0.002;
  });
  return fading;
}

// ---- look: both live on the same map, switched without a reload ----
const toolButtons = [...document.querySelectorAll('#tools [data-look]')];
let clusterLabels = [];
let lens = 'sections';
const recolored = () => LENSES[lens].score || lens === 'type';
function toneLabels() {
  const look = LOOKS[settings.look];
  clusterLabels.forEach((l) => {
    l.el.style.setProperty('--tone', look.toneLabels && !recolored() ? l.cluster.colors[settings.look] : 'var(--ink)');
    l.width = 0;
  });
}

// Percentile ranks among the notes that are on, so the whole ramp stays in use.
// Notes close in date bunch up in raw values, and ties share one rank.
function rankNotes(score, curve) {
  const ramp = noteGeometry.getAttribute('aRamp').array;
  const scored = [];
  for (let i = 0; i < noteCount; i++) if (noteOn(i) && score(i) != null) scored.push(i);
  scored.sort((a, b) => score(a) - score(b));
  for (let from = 0; from < scored.length;) {
    let to = from;
    while (to < scored.length && score(scored[to]) === score(scored[from])) to++;
    const rank = ((from + to - 1) / 2 / Math.max(scored.length - 1, 1)) ** curve;
    for (let k = from; k < to; k++) ramp[scored[k]] = rank;
    from = to;
  }
}
// Written once per change, never per frame. Loud notes draw last so Plate's pale ones don't cover them.
function paintNotes() {
  const look = LOOKS[settings.look];
  const noteColors = noteGeometry.getAttribute('color');
  const ramp = noteGeometry.getAttribute('aRamp');
  const order = noteGeometry.getIndex();
  const { score, curve } = LENSES[lens];
  order.array.forEach((_, i) => { order.array[i] = i; });
  ramp.array.fill(0);
  shared.uRamp.value.set(0, 0);
  if (score) {
    rankNotes(score, curve);
    order.array.sort((a, b) => ramp.array[a] - ramp.array[b]);
    const quiet = new THREE.Color(look.quiet);
    const loud = new THREE.Color(look.loud);
    const mixed = new THREE.Color();
    for (let i = 0; i < noteCount; i++) mixed.copy(quiet).lerp(loud, ramp.array[i]).toArray(noteColors.array, i * 3);
    shared.uRamp.value.fromArray(look.rampAlpha);
  } else if (lens === 'type') {
    const colors = map.kinds.map((_, k) => new THREE.Color(kindColor(k)));
    for (let i = 0; i < noteCount; i++) colors[map.kind[i]].toArray(noteColors.array, i * 3);
    shared.uRamp.value.set(look.kindAlpha, look.kindAlpha);
  } else {
    const colors = map.clusters.map((c) => new THREE.Color(c.colors[settings.look]));
    const dust = new THREE.Color(look.dust);
    for (let i = 0; i < noteCount; i++) (map.cluster[i] < 0 ? dust : colors[map.cluster[i]]).toArray(noteColors.array, i * 3);
  }
  ramp.needsUpdate = true;
  order.needsUpdate = true;
  noteColors.needsUpdate = true;
  drawKey();
  invalidate();
}
const kindColor = (k) => LOOKS[settings.look].kinds[k] ?? LOOKS[settings.look].dust; // "other" is last and stays neutral
function kindCounts() {
  const counts = map.kinds.map(() => 0);
  for (let i = 0; i < noteCount; i++) if (noteOn(i)) counts[map.kind[i]]++;
  return counts;
}
function drawKey() {
  const key = document.getElementById('lens-key');
  key.textContent = '';
  key.hidden = lens !== 'type';
  if (key.hidden) return;
  const counts = kindCounts();
  map.kinds.forEach((kind, k) => {
    if (!counts[k]) return;
    add(add(key, 'span', kind), 'i').style.background = kindColor(k);
  });
}

function applyLook(key) {
  settings.look = key;
  const look = LOOKS[key];
  document.documentElement.dataset.look = key;
  toolButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.look === key)));
  renderer.setClearColor(look.ground);
  window.webkit?.messageHandlers?.look?.postMessage(key); // the Mac app's title bar follows the look
  shared.uNoteAlpha.value = look.noteAlpha;
  shared.uStreamGain.value = look.streamGain;
  spokeMaterial.color.setHex(look.spoke);
  stopMaterial.color.setHex(look.spoke);
  [crossingFaint, crossingStrong].forEach((material, i) => {
    material.color.setHex(look.spoke);
    material.opacity = look.crossingAlpha[i];
  });

  paintNotes();

  const colors = map.clusters.map((c) => new THREE.Color(c.colors[key]));
  const lineColors = lineGeometry.getAttribute('color');
  const mixed = new THREE.Color();
  for (let i = 0; i < lineVertices; i++) {
    mixed.copy(colors[lineEnds[i * 2]]).lerp(colors[lineEnds[i * 2 + 1]], lineAlong[i]).toArray(lineColors.array, i * 3);
  }
  lineColors.needsUpdate = true;

  for (const material of [noteMaterial, streamMaterial]) {
    material.blending = look.additive ? THREE.AdditiveBlending : THREE.NormalBlending;
    material.premultipliedAlpha = !look.additive;
    material.needsUpdate = true;
  }
  linkSets.forEach((set, cluster) => {
    if (set.material) styleLinks(set.material, cluster);
  });
  toneLabels();
  saveSettings();
  invalidate();
}

// ---- small tweens: camera flights, dimming, spokes. All of it serves navigation ----
const tweens = new Map();
const ease = (t) => 1 - (1 - t) ** 3;
function tween(name, duration, step, done) {
  if (reducedMotion || duration === 0) { step(1); done?.(); invalidate(); return; }
  tweens.set(name, { start: performance.now(), duration, step, done });
  invalidate();
}
function runTweens(now) {
  for (const [name, t] of tweens) {
    const progress = Math.min(1, (now - t.start) / t.duration);
    t.step(ease(progress));
    if (progress >= 1) { tweens.delete(name); t.done?.(); }
  }
  return tweens.size > 0;
}
function fly(position, target, duration = 850) {
  const fromPosition = camera.position.clone();
  const fromTarget = controls.target.clone();
  controls.enabled = false;
  tween('flight', duration, (t) => {
    camera.position.lerpVectors(fromPosition, position, t);
    controls.target.lerpVectors(fromTarget, target, t);
  }, () => { controls.enabled = true; });
}
function flyDistance(target, distance) {
  const direction = camera.position.clone().sub(controls.target).normalize();
  fly(target.clone().addScaledVector(direction, distance), target);
}
const animateUniform = (uniform, to, duration = 320) => {
  const from = uniform.value;
  tween(`uniform-${uniform === shared.uStreams ? 's' : 'f'}`, duration, (t) => { uniform.value = from + (to - from) * t; });
};

// The view slides left while the panel is open, so the middle of the map stays in sight.
let viewShift = 0;
function applyShift() {
  if (Math.abs(viewShift) > 0.5) camera.setViewOffset(innerWidth, innerHeight, viewShift, 0, innerWidth, innerHeight);
  else camera.clearViewOffset();
}
const sidebarOpen = () => !document.body.classList.contains('no-sidebar');
const shiftTarget = () => ((panel.classList.contains('open') ? PANEL_WIDTH : 0) - (sidebarOpen() ? SIDEBAR_WIDTH : 0)) / 2;
function shiftView() {
  const from = viewShift;
  const to = shiftTarget();
  tween('shift', 240, (t) => { viewShift = from + (to - from) * t; applyShift(); });
}

// ---- which clusters the camera is close to ----
const clusterNotes = new Map(); // cluster -> [[index, name], ...], fetched from the server when needed
const pending = new Set();
let nearClusters = [];
function loadCluster(cluster) {
  if (clusterNotes.has(cluster) || pending.has(cluster)) return;
  pending.add(cluster);
  const asked = onQuery();
  ask(`/api/cluster/${cluster}`).then((r) => r?.json()).then((list) => {
    pending.delete(cluster);
    if (asked !== onQuery()) { loadCluster(cluster); return; }
    clusterNotes.set(cluster, list ?? []);
    invalidate();
  });
}
let streamsWanted = 1;
function updateNear() {
  // Near means close to the camera. Order goes by what the camera is aimed at, so a cluster
  // that happens to sit in front of the view doesn't take the labels.
  nearClusters = map.clusters
    .map((c, i) => ({
      i, radius: c.radius, on: visibleNotes(c) > 0,
      distance: camera.position.distanceTo(scratch.set(...c.center)),
      aim: (i === focus ? 0 : 1) + controls.target.distanceTo(scratch) / c.radius,
    }))
    .filter((c) => c.on && c.distance < c.radius * NEAR_FACTOR)
    .sort((a, b) => a.aim - b.aim)
    .slice(0, 3)
    .map((c) => c.i);
  nearClusters.forEach(loadCluster);
  nearClusters.forEach(loadLinks);
  const wanted = selected != null ? STREAMS_SELECTED : nearClusters.length > 0 ? STREAMS_NEAR : 1;
  const want = lens === 'sections' ? wanted : Math.min(wanted, STREAMS_LENS);
  if (want !== streamsWanted) { streamsWanted = want; animateUniform(shared.uStreams, want); }
}

// ---- labels sit right beside what they name; there is no legend ----
const layer = document.getElementById('labels');
const scratch = new THREE.Vector3();
for (const cluster of map.clusters) cluster.small = {}; // by vault, the notes the claims switch hides
map.small.forEach((isSmall, i) => {
  if (!isSmall || map.cluster[i] < 0) return;
  const { small } = map.clusters[map.cluster[i]];
  small[map.vault[i]] = (small[map.vault[i]] ?? 0) + 1;
});
const visibleNotes = (cluster) => Object.entries(cluster.byVault)
  .reduce((n, [v, count]) => n + (vaultOn(v) ? count - (settings.small ? 0 : cluster.small[v] ?? 0) : 0), 0);
const partners = (index) => {
  const out = new Map();
  for (const s of map.streams) {
    if (s.a === index) out.set(s.b, s.count);
    if (s.b === index) out.set(s.a, s.count);
  }
  return out;
};
let focus = -1;
let focusPartners = new Map();

clusterLabels = map.clusters.map((cluster, index) => {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'label';
  el.innerHTML = '<b></b><span></span>';
  el.addEventListener('click', () => openCluster(index));
  layer.append(el);
  return { el, cluster, index, size: Object.values(cluster.byVault).reduce((a, b) => a + b, 0), width: 0 };
});

const noteLabels = Array.from({ length: MAX_NOTE_LABELS }, () => {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'note-label';
  el.addEventListener('click', () => { if (el.dataset.index) selectNote(Number(el.dataset.index)); });
  layer.append(el);
  return el;
});

const panel = document.getElementById('panel');
const rightEdge = () => innerWidth - (panel.classList.contains('open') ? PANEL_WIDTH + 4 : 0);
const leftEdge = () => (sidebarOpen() ? SIDEBAR_WIDTH + 4 : 0);
const overlaps = (box, taken) => taken.some((t) => box[0] < t[2] && box[2] > t[0] && box[1] < t[3] && box[3] > t[1]);

function placeClusterLabels(taken) {
  const width = rightEdge();
  const height = innerHeight;
  const order = [...clusterLabels].sort((a, b) => {
    const rank = (l) => (l.index === focus ? 2 : focusPartners.has(l.index) || l.index === chosenCrossing?.a || l.index === chosenCrossing?.b ? 1 : 0);
    return rank(b) - rank(a) || (focusPartners.get(b.index) ?? 0) - (focusPartners.get(a.index) ?? 0) || b.size - a.size;
  });
  for (const label of order) {
    const count = visibleNotes(label.cluster);
    scratch.set(...label.cluster.center);
    const ahead = scratch.clone().applyMatrix4(camera.matrixWorldInverse).z < 0;
    scratch.project(camera);
    let show = count > 0 && label.cluster.name && ahead && !nearClusters.includes(label.index) && selected == null;
    if (focus >= 0 && label.index !== focus && !focusPartners.has(label.index)) show = false;
    let x = 0;
    let y = 0;
    if (show) {
      const cx = (scratch.x + 1) * 0.5 * innerWidth;
      const cy = (1 - scratch.y) * 0.5 * height;
      if (!label.width) label.width = label.el.offsetWidth || 140;
      const w = label.width;
      // Right of the center first, then left, above, below, then further out.
      const spots = [[6, -10], [-w - 6, -10], [-w / 2, -30], [-w / 2, 10], [20, -30], [20, 12], [-w - 20, -30], [-w - 20, 12],
        [-w / 2, -52], [-w / 2, 32], [-w / 2, -74], [-w / 2, 54], [34, -52], [34, 32], [-w - 34, -52], [-w - 34, 32]];
      const free = spots.map(([dx, dy]) => [cx + dx, cy + dy]).find(([px, py]) => {
        const box = [px, py, px + w, py + 22];
        return box[2] < width && px > leftEdge() && py > 0 && box[3] < height && !overlaps(box, taken);
      });
      show = !!free;
      if (free) { [x, y] = free; taken.push([x, y, x + w, y + 22]); }
    }
    label.el.style.visibility = show ? 'visible' : 'hidden';
    if (show) {
      label.el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
      const links = focusPartners.get(label.index);
      label.el.lastChild.textContent = focus >= 0 && links ? `${links.toLocaleString('en-US')} links` : count.toLocaleString('en-US');
    }
  }
}

function placeNoteLabels(taken) {
  let used = 0;
  const put = (index, name, className) => {
    if (used >= MAX_NOTE_LABELS || !noteOn(index)) return;
    scratch.set(map.position[index * 3], map.position[index * 3 + 1], map.position[index * 3 + 2]).project(camera);
    if (scratch.z > 1) return;
    const px = (scratch.x + 1) * 0.5 * innerWidth;
    const py = (1 - scratch.y) * 0.5 * innerHeight;
    if (px < leftEdge() || px > rightEdge() || py < 0 || py > innerHeight) return;
    const el = noteLabels[used];
    const short = className === 'selected' || name.length <= 46 ? name : `${name.slice(0, 45).trim()}…`;
    if (el.textContent !== short) el.textContent = short;
    el.className = `note-label ${className}`;
    const w = el.offsetWidth;
    const h = 20;
    const spots = [[8, -10], [-w - 8, -10], [8, -28], [-w - 8, -28], [8, 8], [-w - 8, 8]].map(([dx, dy]) => [px + dx, py + dy]);
    const free = spots.find(([x, y]) => {
      const box = [x, y, x + w, y + h];
      return x > leftEdge() && box[2] < rightEdge() && y > 0 && box[3] < innerHeight && !overlaps(box, taken);
    });
    if (!free) return;
    taken.push([free[0], free[1], free[0] + w, free[1] + h]);
    el.dataset.index = index;
    el.style.transform = `translate(${Math.round(free[0])}px, ${Math.round(free[1])}px)`;
    el.style.visibility = 'visible';
    used++;
  };
  if (hover != null && hover !== selected?.index && hoverName) put(hover, hoverName, '');
  if (selected) {
    put(selected.index, selected.title, 'selected');
    for (const n of selected.linked.slice(0, 22)) put(n.index, n.name, 'linked');
  }
  for (const cluster of nearClusters) {
    const list = clusterNotes.get(cluster) ?? [];
    for (const [index, name] of list) {
      if (used >= MAX_NOTE_LABELS) break;
      if (index !== selected?.index) put(index, name, '');
    }
  }
  for (let i = used; i < MAX_NOTE_LABELS; i++) noteLabels[i].style.visibility = 'hidden';
}

// ---- picking: find the note under the pointer ----
function pick(clientX, clientY, reach = 11) {
  camera.updateMatrixWorld();
  const m = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
  const x = (clientX / innerWidth) * 2 - 1;
  const y = 1 - (clientY / innerHeight) * 2;
  const rx = (reach / innerWidth) * 2;
  const ry = (reach / innerHeight) * 2;
  const p = map.position;
  let best = -1;
  let bestScore = 1;
  for (let i = 0; i < noteCount; i++) {
    const a = p[i * 3];
    const b = p[i * 3 + 1];
    const c = p[i * 3 + 2];
    const w = m[3] * a + m[7] * b + m[11] * c + m[15];
    if (w <= 0) continue;
    const dx = ((m[0] * a + m[4] * b + m[8] * c + m[12]) / w - x) / rx;
    const dy = ((m[1] * a + m[5] * b + m[9] * c + m[13]) / w - y) / ry;
    const score = dx * dx + dy * dy;
    if (score < bestScore && noteOn(i)) { bestScore = score; best = i; }
  }
  return best;
}
const isClose = (i) => map.cluster[i] < 0 || nearClusters.includes(map.cluster[i]);
const nameOf = (i) => clusterNotes.get(map.cluster[i])?.find(([index]) => index === i)?.[1];

let hover = null;
let hoverName = null;
let hoverQueued = false;
let spaceDown = false;
renderer.domElement.addEventListener('pointermove', (event) => {
  if (event.buttons || hoverQueued || spaceDown) return;
  hoverQueued = true;
  requestAnimationFrame(() => {
    hoverQueued = false;
    const found = pick(event.clientX, event.clientY);
    document.body.classList.toggle('over-note', found >= 0);
    const next = found >= 0 && isClose(found) ? found : null;
    if (next !== hover) {
      hover = next;
      hoverName = next == null ? null : nameOf(next);
      invalidate();
    }
  });
});

let downAt = null;
renderer.domElement.addEventListener('pointerdown', (event) => {
  downAt = [event.clientX, event.clientY];
  document.body.classList.add('dragging');
  renderer.domElement.focus({ preventScroll: true });
});
addEventListener('pointerup', () => document.body.classList.remove('dragging'));
renderer.domElement.addEventListener('click', (event) => {
  if (spaceDown || !downAt || Math.hypot(event.clientX - downAt[0], event.clientY - downAt[1]) > 5) return;
  const found = pick(event.clientX, event.clientY);
  if (found < 0) { closePanel(); return; }
  if (isClose(found)) selectNote(found);
  else zoomToCluster(map.cluster[found]);
});

// ---- space + drag moves the view ----
const typing = (el) => (el instanceof HTMLInputElement && el.type === 'text') || el instanceof HTMLSelectElement;
// Space presses a control reached with Tab. Everywhere else it's held down to move the view.
const usesSpace = (el) => typing(el) || el.matches('button:focus-visible, input:focus-visible, a:focus-visible');
function setSpace(down) {
  spaceDown = down;
  document.body.classList.toggle('space', down);
  controls.mouseButtons.LEFT = down ? THREE.MOUSE.PAN : THREE.MOUSE.ROTATE;
}
addEventListener('keydown', (event) => {
  if (event.code === 'Space' && !usesSpace(event.target)) { event.preventDefault(); if (!event.repeat) setSpace(true); }
  if (event.key === 'Escape') closePanel();
});
addEventListener('keyup', (event) => {
  if (event.code === 'Space') { if (!usesSpace(event.target)) event.preventDefault(); setSpace(false); }
});
addEventListener('blur', () => { setSpace(false); arrows.clear(); });

// ---- arrow keys fly like a game: Up forward, Down back, Left and Right sidestep, Shift sprints ----
const ARROWS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
const FLY_SPEED = 0.9;    // share of the gap to the nearest cluster per second, so you slow on approach
const FLY_MIN_SPEED = 45; // keeps you moving once you're inside a cluster
const SPRINT = 3;
const FLY_LIMIT = 4500;   // how far from the middle of the map you can fly
const MIN_GLIDE = 140;    // milliseconds
const PANEL_STEP = 60;    // pixels an arrow scrolls the panel
const arrows = new Set();
const pressedAt = new Map();
let arrowTime = 0;
let sprinting = false;
addEventListener('keydown', (event) => {
  if (!ARROWS.has(event.key) || event.metaKey || event.ctrlKey || event.altKey || typing(event.target)) return;
  if (document.getElementById('results').contains(event.target)) return;
  event.preventDefault();
  if (panel.matches(':hover')) { // arrows scroll the note
    panel.scrollBy(0, { ArrowUp: -PANEL_STEP, ArrowDown: PANEL_STEP }[event.key] ?? 0);
    return;
  }
  sprinting = event.shiftKey;
  if (!arrows.size) arrowTime = performance.now();
  if (!arrows.has(event.key)) pressedAt.set(event.key, performance.now());
  arrows.add(event.key);
  if (tweens.delete('flight')) controls.enabled = true;
  invalidate();
});
// A quick tap still gets a short glide, so it never lands between two frames.
addEventListener('keyup', (event) => {
  const held = performance.now() - (pressedAt.get(event.key) ?? 0);
  setTimeout(() => arrows.delete(event.key), Math.max(0, MIN_GLIDE - held));
});

const facing = new THREE.Vector3();
const sideways = new THREE.Vector3();
function nearestGap() {
  let gap = Infinity;
  for (const c of map.clusters) {
    if (visibleNotes(c) > 0) gap = Math.min(gap, camera.position.distanceTo(scratch.set(...c.center)) - c.radius);
  }
  return gap === Infinity ? 0 : Math.max(gap, 0); // nothing on the map to slow down for
}
function stepArrows(now) {
  if (!arrows.size) return false;
  const dt = Math.min((now - arrowTime) / 1000, 0.05);
  arrowTime = now;
  const ahead = (arrows.has('ArrowUp') ? 1 : 0) - (arrows.has('ArrowDown') ? 1 : 0);
  const across = (arrows.has('ArrowRight') ? 1 : 0) - (arrows.has('ArrowLeft') ? 1 : 0);
  const gap = nearestGap();
  const speed = Math.max(gap * FLY_SPEED, FLY_MIN_SPEED) * (sprinting ? SPRINT : 1);
  camera.getWorldDirection(facing);
  sideways.setFromMatrixColumn(camera.matrixWorld, 0);
  camera.position.addScaledVector(facing, ahead * speed * dt).addScaledVector(sideways, across * speed * dt);
  if (camera.position.length() > FLY_LIMIT) camera.position.setLength(FLY_LIMIT);
  // The point a drag turns around stays just ahead of you, so dragging feels like looking around.
  controls.target.copy(camera.position).addScaledVector(facing, Math.max(gap, 60));
  return true;
}

// ---- side panel ----
let selected = null;
let panelRequest = 0;

const add = (parent, tag, text, className) => {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (className) el.className = className;
  parent.append(el);
  return el;
};
// ---- history of opened notes and sections. It holds only numbers, so no titles ----
let visits = []; // { note } or { section }
let visitAt = -1;
let visitShown = false; // false while a list is open or the panel is closed, so Back returns to the last visit
const sameVisit = (a, b) => a?.note === b?.note && a?.section === b?.section;
const visitOn = (v) => (v.note != null ? noteOn(v.note) : visibleNotes(map.clusters[v.section]) > 0);
function remember(visit) {
  visitShown = true;
  if (sameVisit(visit, visits[visitAt])) return; // going back lands here too, so it adds nothing
  visits.length = visitAt + 1;
  visits.push(visit);
  visitAt++;
}
function nextVisit(step) {
  let at = step < 0 && !visitShown ? visitAt : visitAt + step;
  while (visits[at] && !visitOn(visits[at])) at += step;
  return visits[at] ? at : -1;
}
function goVisit(step) {
  const at = nextVisit(step);
  if (at < 0) return;
  visitAt = at;
  if (visits[at].note != null) selectNote(visits[at].note); else openCluster(visits[at].section);
}
// A note hidden by the claims switch only gets skipped. Anything from a vault that's off goes.
function forgetVisits() {
  const kept = [];
  let at = -1;
  visits.forEach((visit, i) => {
    const on = visit.note != null ? vaultOn(map.vault[visit.note]) : visitOn(visit);
    if (on && !sameVisit(visit, kept.at(-1))) kept.push(visit);
    if (i === visitAt) at = kept.length - 1;
  });
  visits = kept;
  visitAt = at;
}

let inTensions = false; // the Tensions list is where the panel's list link goes, over any lens
const listName = () => (inTensions ? 'Tensions' : lens !== 'sections' ? LENSES[lens].label : null);
const openList = () => (inTensions ? openTensions() : openLens());
function addClose(isList) {
  const nav = add(panel, 'div', null, 'nav');
  for (const [label, step, keys] of [['Back', -1, 'Cmd+['], ['Forward', 1, 'Cmd+]']]) {
    const button = add(nav, 'button', label);
    button.title = `${label} (${keys})`;
    button.disabled = nextVisit(step) < 0;
    button.addEventListener('click', () => goVisit(step));
  }
  if (!isList && listName()) add(nav, 'button', `${listName()} list`, 'to-list').addEventListener('click', openList);
  add(nav, 'button', 'Close', 'close').addEventListener('click', closePanel);
}
function openPanel() {
  panel.scrollTop = 0;
  if (!panel.classList.contains('open')) {
    panel.classList.add('open');
    shiftView();
  }
  invalidate();
}
function closePanel() {
  if (!panel.classList.contains('open') && focus < 0 && !selected) return;
  panel.classList.remove('open');
  shiftView();
  clearSelection();
  setFocus(-1);
  visitShown = false;
  inTensions = false;
}
function setFocus(index) {
  if (index >= 0) {
    focus = index;
    focusPartners = partners(index);
    shared.uFocus.value = index;
    animateUniform(shared.uFocusAmount, 1);
  } else {
    focusPartners = new Map();
    focus = -1;
    const from = shared.uFocusAmount.value;
    tween('uniform-f', 240, (t) => { shared.uFocusAmount.value = from * (1 - t); }, () => { shared.uFocus.value = -1; });
  }
  invalidate();
}
function clearSelection() {
  selected = null;
  panelRequest++;
  tweens.delete('spokes');
  markCurrent(null);
  spokeGeometry.setDrawRange(0, 0);
  stopGeometry.setDrawRange(0, 0);
}
// A message in place of a note. Nothing from the last note stays behind it.
function showNotice(title, text) {
  clearSelection();
  setFocus(-1);
  panel.textContent = '';
  addClose();
  if (title) add(panel, 'h2', title);
  add(panel, 'p', text);
  openPanel();
}
function zoomToCluster(index) {
  if (index < 0) return;
  const cluster = map.clusters[index];
  flyDistance(clusterCenter(index), Math.max(cluster.radius * 3, 150));
}

// still: the panel is only catching up with a switch, so the camera stays where it is.
async function openCluster(index, still) {
  remember({ section: index });
  clearSelection();
  const cluster = map.clusters[index];
  setFocus(index);
  // Slide over without zooming, so the section doesn't end up behind the panel.
  if (!still) flyDistance(clusterCenter(index), camera.position.distanceTo(controls.target));
  panel.textContent = '';
  addClose();
  add(panel, 'h2', cluster.name);
  add(panel, 'button', 'Zoom in', 'action').addEventListener('click', () => zoomToCluster(index));
  add(panel, 'div', `${visibleNotes(cluster).toLocaleString('en-US')} notes`, 'count');

  const linked = [...partners(index)]
    .filter(([other]) => visibleNotes(map.clusters[other]) > 0)
    .sort((a, b) => b[1] - a[1]);
  if (linked.length) {
    add(panel, 'h3', 'Linked sections');
    const list = add(panel, 'ol');
    for (const [other, count] of linked) {
      const row = add(add(list, 'li'), 'button');
      add(row, 'span', map.clusters[other].name);
      add(row, 'span', count.toLocaleString('en-US'), 'count');
      row.addEventListener('click', () => openCluster(other));
    }
  }
  const themes = crossings.filter((c) => (c.a === index || c.b === index) && crossingOn(c));
  if (themes.length) {
    add(panel, 'h3', 'Shared themes, not links');
    const list = add(panel, 'ol');
    for (const c of themes) {
      const other = c.a === index ? c.b : c.a;
      crossingRow(list, map.clusters[other].name, c).addEventListener('click', () => openCluster(other));
    }
  }
  openPanel();
  const request = ++panelRequest;
  const response = await ask(`/api/cluster/${index}`);
  const notes = response && await response.json();
  if (request !== panelRequest) return;
  if (!notes) { add(panel, 'p', MAP_CHANGED); return; }
  add(panel, 'h3', 'Most connected notes');
  const list = add(panel, 'ol');
  for (const [noteIndex, name] of notes.filter(([i]) => noteOn(i)).slice(0, 14)) {
    add(add(list, 'li'), 'button', name).addEventListener('click', () => selectNote(noteIndex));
  }
}

// A kind has no one place on the map, so its row goes to an example: the note of that kind
// nearest the middle of the section that holds the most of them.
function kindExample(kind) {
  const members = [];
  const inSection = {};
  for (let i = 0; i < noteCount; i++) {
    if (!noteOn(i) || map.kind[i] !== kind) continue;
    members.push(i);
    if (map.cluster[i] >= 0) inSection[map.cluster[i]] = (inSection[map.cluster[i]] ?? 0) + 1;
  }
  const home = Object.keys(inSection).sort((a, b) => inSection[b] - inSection[a])[0];
  if (home == null) return members[0];
  const center = clusterCenter(Number(home));
  const gap = (i) => notePosition(i).distanceTo(center);
  return members.filter((i) => map.cluster[i] === Number(home)).reduce((best, i) => (gap(i) < gap(best) ? i : best));
}

const lensDate = (index) => new Date(map.updated[index] * 86400000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
function crossingRow(list, title, crossing) {
  const row = add(add(list, 'li'), 'button', null, 'crossing');
  add(row, 'span', title);
  add(row, 'span', crossing.terms.join(', '), 'count');
  return row;
}
async function openLens() {
  clearSelection();
  setFocus(-1);
  visitShown = false;
  inTensions = false;
  const info = LENSES[lens];
  panel.textContent = '';
  addClose(true);
  add(panel, 'h2', info.label);
  add(panel, 'p', info.line, 'line');
  openPanel();
  const list = add(panel, 'ol');
  if (lens === 'type') {
    const counts = kindCounts();
    map.kinds.map((kind, k) => ({ kind, k, count: counts[k] })).filter((row) => row.count).sort((a, b) => b.count - a.count).forEach(({ kind, k, count }) => {
      const row = add(add(list, 'li'), 'button');
      add(row, 'span', kind);
      add(row, 'span', count.toLocaleString('en-US'), 'count');
      row.addEventListener('click', () => selectNote(kindExample(k)));
    });
    return;
  }
  if (lens === 'crossings') {
    const shown = crossings.filter(crossingOn);
    if (!shown.length) add(list, 'li', 'Nothing to list with these vaults.', 'count');
    for (const c of shown) {
      crossingRow(list, `${map.clusters[c.a].name} / ${map.clusters[c.b].name}`, c).addEventListener('click', () => flyToCrossing(c));
    }
    return;
  }
  const request = ++panelRequest;
  const response = await ask(`/api/lens/${lens}?small=${settings.small ? 1 : 0}`);
  const notes = response && await response.json();
  if (request !== panelRequest) return;
  if (!notes?.length) add(list, 'li', notes ? 'Nothing to list with these vaults.' : MAP_CHANGED, 'count');
  for (const note of notes ?? []) {
    const row = add(add(list, 'li'), 'button');
    add(row, 'span', note.name);
    add(row, 'span', info.detail === 'date' ? lensDate(note.index) : note.vault, 'count');
    row.addEventListener('click', () => selectNote(note.index));
  }
}

// The list lives only inside this panel, so switching a vault off and reopening drops it.
const plainText = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
let tensionFilter = '';
async function openTensions() {
  clearSelection();
  setFocus(-1);
  visitShown = false;
  inTensions = true;
  panel.textContent = '';
  addClose(true);
  add(panel, 'h2', 'Open tensions');
  add(panel, 'p', 'Notes from the tensions folders of the vaults that are on, newest first. Open one to see both sides.', 'line');
  const box = add(panel, 'input', null, 'filter');
  box.type = 'text';
  box.placeholder = 'Filter';
  box.value = tensionFilter;
  box.autocomplete = 'off';
  box.spellcheck = false;
  box.setAttribute('aria-label', 'Filter tensions');
  const list = add(panel, 'ol');
  openPanel();
  const request = ++panelRequest;
  const response = await ask('/api/tensions');
  const notes = response && await response.json();
  if (request !== panelRequest) return;
  if (!notes) { add(list, 'li', MAP_CHANGED, 'count'); return; }
  const show = (from) => {
    const found = notes.filter((n) => plainText(n.name).includes(plainText(tensionFilter)));
    if (!found.length) add(list, 'li', notes.length ? 'No matching tensions' : 'Nothing to list with these vaults.', 'count');
    for (const note of found.slice(from, from + TENSION_BATCH)) {
      const row = add(add(list, 'li'), 'button');
      add(row, 'span', note.name);
      add(row, 'span', note.vault, 'count');
      row.addEventListener('click', () => selectNote(note.index));
    }
    const next = from + TENSION_BATCH;
    if (next < found.length) {
      const more = add(add(list, 'li'), 'button', `Show ${Math.min(found.length - next, TENSION_BATCH).toLocaleString('en-US')} more`, 'more');
      more.addEventListener('click', () => { more.parentElement.remove(); show(next); });
    }
  };
  box.addEventListener('input', () => { tensionFilter = box.value; list.textContent = ''; show(0); });
  show(0);
}

function setLens(key) {
  lens = key;
  chosenCrossing = null;
  lensButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lens === key)));
  try { sessionStorage.setItem(LENS_KEY, key); } catch { /* private window */ }
  paintNotes();
  toneLabels();
  syncCrossings();
  if (key !== 'sections') openLens();
  else if (!selected && focus < 0 && !inTensions) closePanel(); // that panel was the lens list
  else if (!inTensions) panel.querySelector('.to-list')?.remove(); // and that one links to it
}

// still: the panel is only catching up with a switch, so the camera and the reading place stay.
async function selectNote(index, still) {
  const request = ++panelRequest;
  const response = await ask(`/api/note/${index}`);
  if (request !== panelRequest) return;
  if (!response) { showNotice(null, MAP_CHANGED); return; }
  if (!response.ok) { closePanel(); return; }
  const note = await response.json();
  if (request !== panelRequest) return;

  remember({ note: index });
  if (note.gone) {
    showNotice(note.name, 'This file has moved or been deleted since the map was last baked.');
    return;
  }
  const scroll = panel.scrollTop;
  panel.textContent = '';
  addClose();
  selected = note;
  markCurrent(note.index);
  if (!still) revealInTree(note.vaultIndex, note.rel);
  add(panel, 'h2', note.title);
  const open = add(panel, 'a', 'Open in Obsidian', 'action');
  open.href = note.obsidian;
  const facts = add(panel, 'dl');
  const rows = [['Vault', note.vault], ['Type', note.type], ['Created', note.created], ['Updated', note.updated],
    ['Source', note.source.join(', ')], ['Tags', note.tags.join(', ')]];
  for (const [term, value] of rows) {
    if (!value) continue;
    add(facts, 'dt', term);
    add(facts, 'dd', value);
  }
  add(panel, 'hr');
  const reader = add(panel, 'div');
  reader.id = 'reader';
  // Images are dropped so a note can never make the page reach outside this Mac.
  reader.innerHTML = DOMPurify.sanitize(marked.parse(note.markdown), { FORBID_TAGS: ['img', 'video', 'audio', 'source', 'iframe', 'style'] });
  reader.querySelectorAll('a').forEach((a) => {
    const target = a.getAttribute('href') ?? '';
    if (target.startsWith('#note-')) {
      a.addEventListener('click', (event) => { event.preventDefault(); selectNote(Number(target.slice(6))); });
    } else { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
  });
  if (note.linked.length) {
    add(panel, 'hr');
    add(panel, 'h3', `Linked notes (${note.linkedTotal.toLocaleString('en-US')})`);
    const list = add(panel, 'ol');
    for (const n of note.linked.slice(0, 60)) {
      add(add(list, 'li'), 'button', n.name).addEventListener('click', () => selectNote(n.index));
    }
  }
  openPanel();
  if (still) panel.scrollTop = scroll;

  const hub = notePosition(index);
  const ends = note.linked.slice(0, MAX_SPOKES).filter((n) => noteOn(n.index)).map((n) => notePosition(n.index));
  setFocus(map.cluster[index]); // a note outside any section clears the focus
  const distances = ends.map((end) => end.distanceTo(hub)).sort((a, b) => a - b);
  const reach = distances[Math.floor(distances.length * 0.8)] ?? 40;
  if (!still) flyDistance(hub, THREE.MathUtils.clamp(reach * 3.2, 70, 420));

  hub.toArray(stopPositions, 0);
  ends.forEach((end, i) => end.toArray(stopPositions, (i + 1) * 3));
  stopGeometry.getAttribute('position').needsUpdate = true;
  stopGeometry.setDrawRange(0, ends.length + 1);
  spokeGeometry.setDrawRange(0, ends.length * 2);
  const reachOut = new THREE.Vector3();
  tween('spokes', still ? 0 : 420, (t) => {
    ends.forEach((end, i) => {
      hub.toArray(spokePositions, i * 6);
      reachOut.lerpVectors(hub, end, t).toArray(spokePositions, i * 6 + 3);
    });
    spokeGeometry.getAttribute('position').needsUpdate = true;
  });
}

// ---- sidebar: groups, vaults, and every folder read live from disk ----
const tree = document.getElementById('tree');
const foot = document.getElementById('foot');
const groupOrder = ['Work', 'Research', 'Personal', 'Ungrouped'];
const groupNames = [...new Set(map.vaults.map((v) => v.group))].sort((a, b) => groupOrder.indexOf(a) - groupOrder.indexOf(b));
const counts = map.vault.reduce((c, v) => { c[v] = (c[v] ?? 0) + 1; return c; }, {});
const total = document.createElement('div');
total.id = 'total';

const openFolders = new Set(); // "vault/dir" of each open folder, kept in memory only
const closedGroups = new Set();
const folderKey = (v, dir) => `${v}/${dir}`;
let currentIndex = null;

function markCurrent(index) {
  currentIndex = index;
  tree.querySelectorAll('.row.note').forEach((row) => row.classList.toggle('current', Number(row.dataset.index) === index && index != null));
}

function setTwist(twist, open) { twist.setAttribute('aria-expanded', String(open)); }
function makeTwist(label) {
  const twist = document.createElement('button');
  twist.type = 'button';
  twist.className = 'twist';
  twist.setAttribute('aria-label', label);
  setTwist(twist, false);
  return twist;
}

// Fills one folder's list from the server, then reopens whatever was open inside it.
const fills = new WeakMap(); // the newest request for each list wins
async function fillFolder(list, v, dir) {
  const request = (fills.get(list) ?? 0) + 1;
  fills.set(list, request);
  const overtaken = () => request !== fills.get(list) || !vaultOn(v);
  const response = await fetch(`/api/tree?vault=${encodeURIComponent(map.vaults[v].name)}&dir=${encodeURIComponent(dir)}`);
  if (overtaken()) return;
  if (!response.ok) { list.textContent = ''; return; }
  const listing = await response.json();
  if (overtaken()) return;
  const current = listing.version === map.version; // note numbers only match the map this page holds
  list.textContent = '';
  for (const folder of listing.folders) {
    const item = add(list, 'li');
    const row = add(item, 'div', null, 'row folder');
    const twist = makeTwist(`Open ${folder.name}`);
    row.append(twist);
    const name = add(row, 'button', folder.name, 'name');
    name.type = 'button';
    add(row, 'span', folder.count.toLocaleString('en-US'), 'count');
    const inner = add(item, 'ul');
    const toggle = () => toggleFolder(v, folder.dir, twist, inner);
    twist.addEventListener('click', toggle);
    name.addEventListener('click', toggle);
    if (openFolders.has(folderKey(v, folder.dir))) {
      setTwist(twist, true);
      await fillFolder(inner, v, folder.dir);
      if (overtaken()) return;
    }
  }
  const showFiles = (from) => {
    for (const file of listing.files.slice(from, from + TREE_BATCH)) {
      const item = add(list, 'li');
      const usable = file.index != null && current;
      const row = add(item, 'button', null, `row note${usable ? '' : ' waiting'}`);
      row.type = 'button';
      add(row, 'span', file.name, 'name');
      row.title = usable ? file.name : `${file.name} (not on the map yet)`;
      if (usable) {
        row.dataset.index = file.index;
        row.classList.toggle('current', file.index === currentIndex);
        row.addEventListener('click', () => selectNote(file.index));
      }
    }
    const next = from + TREE_BATCH;
    if (next < listing.files.length) {
      const more = add(add(list, 'li'), 'button', `Show ${(listing.files.length - next).toLocaleString('en-US')} more`, 'more');
      more.type = 'button';
      more.addEventListener('click', () => { more.parentElement.remove(); showFiles(next); });
    }
  };
  showFiles(0);
}

async function toggleFolder(v, dir, twist, list) {
  const key = folderKey(v, dir);
  if (openFolders.has(key)) {
    const inside = dir ? `${key}/` : key;
    for (const k of [...openFolders]) if (k === key || k.startsWith(inside)) openFolders.delete(k);
    setTwist(twist, false);
    list.textContent = '';
  } else {
    openFolders.add(key);
    setTwist(twist, true);
    await fillFolder(list, v, dir);
  }
}

const vaultRows = new Map(); // vault -> { twist, list }
function syncVaultRow(v) {
  const { twist, list } = vaultRows.get(v);
  const on = vaultOn(v);
  twist.disabled = !on;
  if (on) return;
  // A vault switched off keeps nothing in the page: no folder names, no note names.
  for (const k of [...openFolders]) if (k === folderKey(v, '') || k.startsWith(`${v}/`)) openFolders.delete(k);
  setTwist(twist, false);
  fills.set(list, (fills.get(list) ?? 0) + 1); // a reply on its way doesn't count anymore
  list.textContent = '';
}

async function reloadTree() {
  const scroll = tree.scrollTop;
  for (const [v, { list }] of vaultRows) {
    if (vaultOn(v) && openFolders.has(folderKey(v, ''))) await fillFolder(list, v, '');
  }
  tree.scrollTop = scroll;
}

// Opens the folders down to a note and scrolls to it, so the tree always shows where you are.
async function revealInTree(v, rel) {
  if (!vaultOn(v)) return;
  const group = map.vaults[v].group;
  if (closedGroups.has(group)) { closedGroups.delete(group); applyGroups(); }
  const before = openFolders.size;
  openFolders.add(folderKey(v, ''));
  const parts = rel.split('/').slice(0, -1);
  for (let i = 1; i <= parts.length; i++) openFolders.add(folderKey(v, parts.slice(0, i).join('/')));
  const { twist, list } = vaultRows.get(v);
  if (openFolders.size !== before) { setTwist(twist, true); await fillFolder(list, v, ''); }
  let row = tree.querySelector('.row.note.current');
  // A note past the first batch isn't drawn yet.
  while (!row) {
    const more = [...tree.querySelectorAll('.more')].find((m) => m.closest('ul') && list.contains(m));
    if (!more) break;
    more.click();
    row = tree.querySelector('.row.note.current');
  }
  row?.scrollIntoView({ block: 'nearest' });
}

// With onName, clicking the name opens the row and only the checkbox switches it.
function checkbox(text, checked, onChange, className, onName) {
  const row = document.createElement(onName ? 'div' : 'label');
  row.className = className;
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  row.append(input);
  const name = document.createElement(onName ? 'button' : 'span');
  name.className = 'name';
  name.textContent = text;
  if (onName) { name.type = 'button'; name.addEventListener('click', onName); }
  row.append(name);
  return { row, input };
}

// Section names, shared themes and kind names come from the server, for the vaults that are on.
const wholeOn = (cluster) => Object.keys(cluster.byVault).every((v) => vaultOn(v));
function setSectionName(label, name) {
  label.cluster.name = name ?? '';
  label.el.firstChild.textContent = label.cluster.name;
  label.width = 0;
}
function dropNames() {
  clusterLabels.forEach((label) => { if (!wholeOn(label.cluster)) setSectionName(label, ''); });
  for (const c of crossings) if (!wholeOn(map.clusters[c.a]) || !wholeOn(map.clusters[c.b])) c.terms = null;
  if (!map.kinds) return;
  const counts = kindCounts();
  map.kinds = map.kinds.map((kind, k) => (counts[k] ? kind : null));
}
async function loadNames() {
  const asked = onQuery();
  const response = await ask('/api/labels');
  const names = response && await response.json();
  if (!names || asked !== onQuery()) return;
  clusterLabels.forEach((label, i) => setSectionName(label, names.sections[i]));
  crossings.forEach((c, i) => { c.terms = names.crossings[i]; });
  map.kinds = names.kinds;
}

// Everything from a vault just switched off leaves the page before anything else happens.
// What stays gets redrawn once the server has answered for the vaults that are on now.
let switchRequest = 0;
async function applySwitches() {
  const request = ++switchRequest;
  saveSettings();
  syncUniforms();
  panelRequest++; // a panel asked for before this switch must not arrive after it
  forgetVisits();
  dropNames();
  syncCrossings();
  if (recolored()) paintNotes(); // the ranks and the key follow what's on
  clusterNotes.clear();
  clearLinks();
  noteLabels.forEach((el) => { el.textContent = ''; el.style.visibility = 'hidden'; });
  hover = null;
  hoverName = null;
  closeResults();
  runSearch();
  clusterLabels.forEach((l) => { l.width = 0; });
  vaultRows.forEach((_, v) => syncVaultRow(v));
  if (selected ? !noteOn(selected.index) : focus >= 0 && !visibleNotes(map.clusters[focus])) closePanel();
  if (!selected) panel.textContent = ''; // a closed panel still holds its titles, and a list may too
  let on = 0;
  for (let i = 0; i < noteCount; i++) if (noteOn(i)) on++;
  total.textContent = `${on.toLocaleString('en-US')} notes on the map`;
  invalidate();

  await loadNames();
  if (request !== switchRequest) return;
  syncCrossings();
  drawKey();
  if (selected) selectNote(selected.index, true);
  else if (focus >= 0) openCluster(focus, true);
  else if (listName() && panel.classList.contains('open')) openList();
  else closePanel(); // all that's left is a notice, and the one for a missing file names it
  invalidate();
}

const groupLists = new Map();
function applyGroups() {
  groupLists.forEach(({ list, twist }, group) => {
    const open = !closedGroups.has(group);
    list.hidden = !open;
    setTwist(twist, open);
  });
}

// Placing a vault never switches it, so its state is saved first and read back after the reload.
function groupMenu(v) {
  const menu = document.createElement('select');
  menu.className = 'place';
  menu.setAttribute('aria-label', `Group for ${v.name}`);
  for (const group of groupOrder) add(menu, 'option', group);
  menu.value = v.group;
  menu.addEventListener('change', async () => {
    settings.vaults[v.name] = !!settings.vaults[v.name];
    const saved = saveSettings();
    const response = saved && await fetch('/api/group', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ vault: v.name, group: menu.value }) });
    if (!response?.ok) { menu.value = v.group; return; }
    checkForChanges(true, true); // a rebuild moves the vault onto its group's part of the map, then reloads
  });
  return menu;
}

// A vault the app hasn't been told where to put waits, switched off, at the top of the sidebar.
const newVaults = document.getElementById('new-vaults');
for (const v of map.vaults.filter((vault) => vault.group === 'Ungrouped')) {
  const line = add(newVaults, 'p');
  line.append(`New vault: ${v.name} `);
  add(line, 'span', `· ${plural(counts[map.vaults.indexOf(v)] ?? 0, 'note')}`, 'count');
  const choices = add(newVaults, 'p');
  choices.append('Put it in ');
  for (const group of ['Work', 'Research', 'Personal']) {
    const choice = add(choices, 'button', group);
    choice.type = 'button';
    choice.addEventListener('click', async () => {
      if (!saveSettings()) return;
      newVaults.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      const response = await fetch('/api/group', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ vault: v.name, group }) });
      if (!response.ok) { newVaults.querySelectorAll('button').forEach((b) => { b.disabled = false; }); return; }
      choices.textContent = `Placing it in ${group}…`;
      checkForChanges(true, true);
    });
  }
  newVaults.hidden = false;
}

const rootList = add(tree, 'ul');
for (const group of groupNames) {
  const item = add(rootList, 'li');
  const members = map.vaults.filter((v) => v.group === group);
  const vaultBoxes = [];
  const syncGroup = (box) => {
    const on = members.filter((v) => settings.vaults[v.name]).length;
    box.checked = on === members.length;
    box.indeterminate = on > 0 && on < members.length;
  };
  const head = checkbox(group, false, (checked) => {
    for (const v of members) settings.vaults[v.name] = checked;
    vaultBoxes.forEach((b) => { b.checked = checked; });
    syncGroup(head.input);
    applySwitches();
  }, 'row group', () => toggleGroup());
  const toggleGroup = () => {
    if (closedGroups.has(group)) closedGroups.delete(group); else closedGroups.add(group);
    applyGroups();
  };
  const groupTwist = makeTwist(`Open ${group}`);
  groupTwist.addEventListener('click', toggleGroup);
  head.row.prepend(groupTwist);
  item.append(head.row);
  const groupList = add(item, 'ul');
  groupLists.set(group, { list: groupList, twist: groupTwist });

  for (const v of members) {
    const vaultIndex = map.vaults.indexOf(v);
    const vaultItem = add(groupList, 'li');
    const row = checkbox(v.name, settings.vaults[v.name], (checked) => {
      settings.vaults[v.name] = checked;
      syncGroup(head.input);
      applySwitches();
    }, 'row vault', () => { if (vaultOn(vaultIndex)) toggleFolder(vaultIndex, '', twist, inner); });
    const twist = makeTwist(`Open ${v.name}`);
    const inner = add(vaultItem, 'ul');
    twist.addEventListener('click', () => toggleFolder(vaultIndex, '', twist, inner));
    row.row.prepend(twist);
    add(row.row, 'span', (counts[vaultIndex] ?? 0).toLocaleString('en-US'), 'count');
    row.row.append(groupMenu(v));
    vaultItem.prepend(row.row);
    vaultRows.set(vaultIndex, { twist, list: inner });
    vaultBoxes.push(row.input);
  }
  syncGroup(head.input);
}
applyGroups();
foot.append(checkbox('Small notes', settings.small, (checked) => { settings.small = checked; applySwitches(); }, 'kind').row);
foot.append(total);

function toggleSidebar() {
  document.body.classList.toggle('no-sidebar');
  shiftView();
  invalidate();
}
document.getElementById('toggle-sidebar').addEventListener('click', toggleSidebar);

document.getElementById('home').addEventListener('click', () => { closePanel(); fly(HOME.position, HOME.target, 1000); });
document.getElementById('tensions').addEventListener('click', openTensions);
document.getElementById('tensions').hidden = !map.hasTensions; // no tensions folder in any vault
toolButtons.forEach((b) => b.addEventListener('click', () => applyLook(b.dataset.look)));

// A map from before the last full bake has no lens data until refresh fills it.
const lensBar = document.getElementById('lenses');
lensBar.hidden = !map.kinds || !map.updated;
const lensButtons = Object.entries(LENSES).map(([key, { label }]) => {
  const button = add(lensBar, 'button', label);
  button.type = 'button';
  button.dataset.lens = key;
  button.setAttribute('aria-pressed', String(key === lens));
  button.addEventListener('click', () => setLens(key));
  return button;
});

// ---- search: titles only, in the vaults that are on ----
const query = document.getElementById('query');
const results = document.getElementById('results');
let hits = [];
let active = -1;
let searchRequest = 0;

function closeResults() {
  searchRequest++; // an answer on its way doesn't open the list again
  results.hidden = true;
  results.textContent = '';
  hits = [];
  active = -1;
}
function showHits(empty = 'No matching titles') {
  results.textContent = '';
  if (!hits.length) add(results, 'li', empty, 'none');
  hits.forEach((hit, i) => {
    const row = add(results, 'li');
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(i === active));
    const button = add(row, 'button', hit.name);
    button.type = 'button';
    add(button, 'span', hit.vault);
    button.addEventListener('click', () => chooseHit(hit));
  });
  results.hidden = false;
}
function chooseHit(hit) {
  query.value = '';
  closeResults();
  query.blur();
  selectNote(hit.index);
}
async function runSearch() {
  const request = ++searchRequest;
  const text = query.value.trim();
  if (!text) { closeResults(); return; }
  const response = await ask(`/api/search?q=${encodeURIComponent(text)}&small=${settings.small ? 1 : 0}`);
  const found = response && await response.json();
  if (request !== searchRequest) return;
  hits = found ?? [];
  active = hits.length ? 0 : -1;
  showHits(found ? undefined : MAP_CHANGED);
}
query.addEventListener('input', runSearch);
query.addEventListener('focus', () => { if (results.hidden) runSearch(); });
addEventListener('pointerdown', (event) => { if (!event.target.closest('#search')) closeResults(); });
query.addEventListener('keydown', (event) => {
  if (!event.metaKey) event.stopPropagation(); // Cmd shortcuts still work while typing
  if (event.key === 'Escape') { query.value = ''; closeResults(); query.blur(); return; }
  if (!hits.length) return;
  if (event.key === 'ArrowDown') { event.preventDefault(); active = (active + 1) % hits.length; showHits(); }
  if (event.key === 'ArrowUp') { event.preventDefault(); active = (active - 1 + hits.length) % hits.length; showHits(); }
  if (event.key === 'Enter') { event.preventDefault(); chooseHit(hits[active]); }
});
addEventListener('keydown', (event) => {
  if (typing(event.target) && !event.metaKey) return;
  if (event.key === '/' || (event.key === 'k' && event.metaKey)) {
    event.preventDefault();
    if (!sidebarOpen()) toggleSidebar(); // a hidden box can't take focus
    query.focus();
  }
  if (event.key === 'b' && event.metaKey) { event.preventDefault(); toggleSidebar(); }
  if (event.metaKey && (event.code === 'BracketLeft' || event.code === 'BracketRight')) {
    event.preventDefault();
    goVisit(event.code === 'BracketLeft' ? -1 : 1);
  }
});

// ---- refresh: the server checks the vaults on its own and the page offers the update. The
// button runs a full rebuild, which also redraws the sections. ----
const VIEW_KEY = 'vault-map-view';
const refreshButton = document.getElementById('refresh');
const updateButton = document.getElementById('update');
let refreshNote = 0;

function saveView() {
  try {
    sessionStorage.setItem(VIEW_KEY, JSON.stringify({ position: camera.position.toArray(), target: controls.target.toArray() }));
  } catch { /* private window */ }
}
function restoreView() {
  try {
    const view = JSON.parse(sessionStorage.getItem(VIEW_KEY));
    sessionStorage.removeItem(VIEW_KEY);
    if (!view) return;
    camera.position.fromArray(view.position);
    controls.target.fromArray(view.target);
    invalidate();
  } catch { /* nothing saved */ }
}
function plural(count, word) { return `${count.toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`; }
// Only when it differs: swapping the text under a press can lose the click that focused the window.
function sayRefresh(text) { if (refreshButton.textContent !== text) refreshButton.textContent = text; }
// A rebuild you asked for reloads the page by itself when it's done. A quick refresh only offers Update map.
let rebuilding = false;
async function checkForChanges(now, full = false) {
  if (full) rebuilding = true;
  await fetch(`/api/refresh${full ? '?full=1' : now ? '?now=1' : ''}`, { method: 'POST' });
  for (;;) {
    const status = await (await fetch('/api/status')).json();
    if (status.running) {
      sayRefresh(status.full ? 'Rebuilding…' : 'Checking…');
      await new Promise((resolve) => { setTimeout(resolve, 1000); });
      continue;
    }
    if (status.version !== map.version && rebuilding) {
      saveView();
      location.reload();
      return;
    }
    if (status.version !== map.version) {
      const parts = [status.added && plural(status.added, 'new note'), status.removed && `${status.removed.toLocaleString('en-US')} removed`].filter(Boolean);
      updateButton.textContent = `Update map: ${parts.join(', ') || 'changes found'}`;
      updateButton.hidden = false;
      sayRefresh('Rebuild map');
    } else if (now) {
      sayRefresh(rebuilding ? 'Rebuild failed' : 'Up to date');
      rebuilding = false;
      clearTimeout(refreshNote);
      refreshNote = setTimeout(() => { sayRefresh('Rebuild map'); }, 2500);
    } else sayRefresh('Rebuild map');
    return;
  }
}
refreshButton.addEventListener('click', () => { if (!rebuilding) checkForChanges(true, true); });
updateButton.addEventListener('click', () => { saveView(); location.reload(); });
addEventListener('focus', () => checkForChanges(false));

// The server says when something changed on disk. The message holds no names.
const liveEvents = new EventSource('/api/events');
liveEvents.onmessage = (event) => {
  if (event.data === 'tree') reloadTree();
  if (event.data === 'map') { checkForChanges(false); reloadTree(); }
};

// ---- drawing only when needed ----
let queued = false;
function invalidate() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(frame);
}
function frame(now) {
  queued = false;
  const animating = runTweens(now);
  const steering = stepArrows(now);
  const moving = controls.update();
  camera.updateMatrixWorld();
  updateNear();
  const fading = fadeLinks();
  renderer.render(scene, camera);
  const taken = [];
  placeNoteLabels(taken);
  placeClusterLabels(taken);
  window.__frames = (window.__frames ?? 0) + 1;
  if (animating || steering || moving || fading || tweens.size) invalidate();
}
controls.addEventListener('change', invalidate);

function resize() {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  applyShift();
  camera.updateProjectionMatrix();
  shared.uScale.value = innerHeight * renderer.getPixelRatio();
  invalidate();
}
addEventListener('resize', resize);

viewShift = shiftTarget();
resize();
applyLook(settings.look);
await applySwitches();
try {
  const saved = sessionStorage.getItem(LENS_KEY);
  if (saved !== 'sections' && LENSES[saved] && !lensBar.hidden) setLens(saved);
} catch { /* private window */ }
await document.fonts.ready;
clusterLabels.forEach((l) => { l.width = 0; });
invalidate();
restoreView();
checkForChanges(false);
window.__readyAt = performance.now();
// Test hooks for the speed and flow checks.
window.__map = { reloadTree, selectNote, openCluster, zoomToCluster, closePanel, pick, camera, controls, data: map, near: () => nearClusters, focus: () => focus, selected: () => selected?.title ?? null, crossingsShown: () => crossingLines.filter((l) => l.visible).length };
