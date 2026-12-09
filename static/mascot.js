import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const MODEL_URL = '/static/bolt.glb'; // built by blender/build_bolt.py

/*
 * Bolt: an original, toy-like 3D robot mascot built from primitives.
 *
 * Everything it does is driven by real app events:
 *   setState('idle' | 'listening' | 'processing' | 'speaking' | 'saved' | 'error')
 *   setLevel(0..1)   real mic level (listening)
 *   onWord()         a real transcript word (listening) or TTS word boundary (speaking)
 *   murmur(seconds)  mouth moves for a short non-verbal sound (e.g. an "mm-hmm" hum)
 *
 * Arms use a tiny 2-bone IK so the hands can reach real targets (the ears, the head,
 * a cheer pose) instead of rotating stiffly.
 */

const CANVAS_SIZE = 340;
const INACTIVITY_RESET_MS = 3000;
const SILENCE_THRESHOLD = 0.05;
const SILENCE_TIMEOUT = 1.0;

const DEFAULT_RADIUS = 4.4;
const DEFAULT_PHI = THREE.MathUtils.degToRad(82);
const DEFAULT_THETA = 0;
const TARGET_Y = 0.16;

const DEG = THREE.MathUtils.degToRad;

const COLORS = {
  shell: 0xe9edf3,
  accent: 0x4f8cff,
  visor: 0x04070d,
  metal: 0x8e98a9,
  darkMetal: 0x3a4456,
  seam: 0x9aa3b2,
  irisIdle: new THREE.Color(0x4f8cff),
  irisListen: new THREE.Color(0x6fc3ff),
  irisProcess: new THREE.Color(0x8aa8ff),
  irisSpeak: new THREE.Color(0x5fa4ff),
  irisSaved: new THREE.Color(0x5eead4),
  irisError: new THREE.Color(0xffb020),
};

const VALID_STATES = new Set(['idle', 'listening', 'processing', 'speaking', 'saved', 'error']);

// Shoulder pivots and bone lengths (robot-root space).
const SHOULDER = { x: 0.47, y: 0.13, z: 0.02 };
const UPPER_LEN = 0.27;
const FORE_LEN = 0.25;
const REST_HAND = { x: 0.53, y: -0.36 };

function basePose(state) {
  const p = {
    headPitch: 0, headYaw: 0, headRoll: 0, antennaTilt: 0,
    eyeScale: 1, eyeLookY: 0, eyeLookX: 0,
    irisGlow: 0.35, antennaGlow: 0.2, stripeSweep: 0, earGlow: 0.1,
    irisColor: COLORS.irisIdle,
  };
  switch (state) {
    case 'listening':
      return { ...p, headPitch: DEG(7), antennaTilt: DEG(12), eyeScale: 1.16, irisGlow: 0.5, antennaGlow: 0.45, earGlow: 0.65, irisColor: COLORS.irisListen };
    case 'processing':
      return { ...p, headPitch: DEG(-6), headRoll: DEG(-7), eyeLookY: 0.022, eyeLookX: -0.012, irisGlow: 0.5, antennaGlow: 0.5, stripeSweep: 1, irisColor: COLORS.irisProcess };
    case 'speaking':
      return { ...p, headPitch: DEG(-2), eyeScale: 1.05, irisGlow: 0.6, antennaGlow: 0.3, irisColor: COLORS.irisSpeak };
    case 'saved':
      return { ...p, headPitch: DEG(-8), antennaTilt: DEG(-6), eyeScale: 1.1, eyeLookY: 0.008, irisGlow: 0.9, antennaGlow: 0.85, irisColor: COLORS.irisSaved };
    case 'error':
      return { ...p, headPitch: DEG(5), antennaTilt: DEG(-10), eyeScale: 0.9, irisGlow: 0.9, antennaGlow: 0.6, irisColor: COLORS.irisError };
    default:
      return p;
  }
}

const lerp = THREE.MathUtils.lerp;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const damp = (rate, dt) => 1 - Math.exp(-rate * dt);

/** Planar 2-bone IK. Angles follow Object3D.rotation.z with the bone at rest pointing down (-y). */
function solveArm(sx, sy, tx, ty, outward) {
  let dx = tx - sx;
  let dy = ty - sy;
  let d = Math.hypot(dx, dy) || 1e-4;
  const maxD = UPPER_LEN + FORE_LEN - 1e-3;
  const minD = Math.abs(UPPER_LEN - FORE_LEN) + 0.02;
  const k = clamp(d, minD, maxD) / d;
  dx *= k; dy *= k; d *= k;
  const phi = Math.atan2(dx, -dy);
  const a = Math.acos(clamp((UPPER_LEN ** 2 + d * d - FORE_LEN ** 2) / (2 * UPPER_LEN * d), -1, 1));
  let best = null;
  for (const s of [1, -1]) {
    const t1 = phi + s * a;
    const ex = UPPER_LEN * Math.sin(t1);
    if (!best || ex * outward > best.ex * outward) best = { t1, ex, ey: -UPPER_LEN * Math.cos(t1) };
  }
  const t2 = Math.atan2(dx - best.ex, -(dy - best.ey));
  return [best.t1, t2 - best.t1, t2];
}

function stripeMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: {
      uBaseColor: { value: new THREE.Color(COLORS.accent) },
      uBaseGlow: { value: 0.45 },
      uSweepActive: { value: 0 },
      uSweepPos: { value: 0 },
      uSpeakPulse: { value: 0 },
    },
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
    fragmentShader: `
      uniform vec3 uBaseColor; uniform float uBaseGlow, uSweepActive, uSweepPos, uSpeakPulse; varying vec2 vUv;
      void main(){
        float edge = 0.85 + 0.15 * (1.0 - abs(vUv.y - 0.5) * 2.0);
        vec3 col = uBaseColor * (0.5 + uBaseGlow * 0.6) * edge;
        float sweep = exp(-pow(abs(vUv.x - uSweepPos) / 0.11, 2.0)) * uSweepActive;
        col += vec3(0.75, 0.9, 1.0) * sweep;
        col += vec3(0.55, 0.78, 1.0) * uSpeakPulse * 0.9;
        gl_FragColor = vec4(col, 1.0);
      }`,
  });
}

function groundMaterial() {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: { uColor: { value: new THREE.Color(COLORS.accent) }, uOpacity: { value: 0.45 } },
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
    fragmentShader: `
      uniform vec3 uColor; uniform float uOpacity; varying vec2 vUv;
      void main(){
        float d = distance(vUv, vec2(0.5)) * 2.0;
        float contact = exp(-d * d * 9.0);            // tight dark contact shadow
        float glow = exp(-d * d * 3.0) * 0.55;        // soft coloured hover glow
        vec3 col = mix(uColor, vec3(0.0), contact * 0.85);
        gl_FragColor = vec4(col, clamp((contact * 0.9 + glow) * uOpacity, 0.0, 1.0));
      }`,
  });
}

export function createMascot(container) {
  if (!container) throw new Error('createMascot requires a valid DOM container');
  let disposed = false;

  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  let reducedMotion = motionQuery.matches;
  const onMotionChange = (e) => { reducedMotion = e.matches; };
  motionQuery.addEventListener('change', onMotionChange);

  // ---------- renderer / scene ----------
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(dpr);
  renderer.setSize(CANVAS_SIZE, CANVAS_SIZE, false);
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;

  const canvas = renderer.domElement;
  canvas.className = 'mascot-canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Bolt, interactive 3D speech assistant mascot. Drag to rotate.');
  container.appendChild(canvas);

  const resetChip = document.createElement('button');
  resetChip.type = 'button';
  resetChip.className = 'mascot-reset-chip';
  resetChip.textContent = '↺';
  resetChip.title = 'Reset view';
  resetChip.setAttribute('aria-label', 'Reset mascot view');
  container.appendChild(resetChip);

  const scene = new THREE.Scene();
  // Image-based lighting gives the shell and metal believable reflections.
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = envTex;

  const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 25);
  const defaultCamPos = new THREE.Vector3()
    .setFromSpherical(new THREE.Spherical(DEFAULT_RADIUS, DEFAULT_PHI, DEFAULT_THETA))
    .add(new THREE.Vector3(0, TARGET_Y, 0));
  camera.position.copy(defaultCamPos);

  const controls = new OrbitControls(camera, canvas);
  controls.target.set(0, TARGET_Y, 0);
  controls.enableZoom = false;
  controls.enablePan = false;
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minPolarAngle = DEG(60);
  controls.maxPolarAngle = DEG(100);
  controls.rotateSpeed = 0.72;
  controls.update();

  scene.add(new THREE.HemisphereLight(0xdfe9ff, 0x141b2a, 0.55));
  const key = new THREE.DirectionalLight(0xffffff, 1.6);
  key.position.set(2.2, 3.4, 3.0);
  scene.add(key);
  const rim = new THREE.DirectionalLight(COLORS.accent, 1.4);
  rim.position.set(-2.8, 1.6, -2.4);
  scene.add(rim);
  const fill = new THREE.DirectionalLight(0xbfd4ff, 0.35);
  fill.position.set(-2.5, 0.5, 2.5);
  scene.add(fill);

  // ---------- materials ----------
  const shellMat = new THREE.MeshPhysicalMaterial({
    color: COLORS.shell, roughness: 0.34, metalness: 0.0, clearcoat: 0.8, clearcoatRoughness: 0.22, envMapIntensity: 0.9,
  });
  const metalMat = new THREE.MeshStandardMaterial({ color: COLORS.metal, roughness: 0.3, metalness: 0.92, envMapIntensity: 1.1 });
  const darkMetalMat = new THREE.MeshStandardMaterial({ color: COLORS.darkMetal, roughness: 0.42, metalness: 0.75 });
  const seamMat = new THREE.MeshStandardMaterial({ color: COLORS.seam, roughness: 0.6, metalness: 0.2 });
  const visorMat = new THREE.MeshPhysicalMaterial({
    color: COLORS.visor, roughness: 0.06, metalness: 0.3, clearcoat: 1, clearcoatRoughness: 0.04, envMapIntensity: 1.4,
  });
  const irisMat = new THREE.MeshBasicMaterial({ color: COLORS.irisIdle.clone(), toneMapped: false });
  const pupilMat = new THREE.MeshBasicMaterial({ color: 0x02040a });
  const glintMat = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
  const glowMat = new THREE.MeshBasicMaterial({ color: COLORS.accent, transparent: true, opacity: 0.8, toneMapped: false });
  const earGlowMat = new THREE.MeshBasicMaterial({ color: COLORS.accent, transparent: true, opacity: 0.3, toneMapped: false });
  const mouthMat = new THREE.MeshBasicMaterial({ color: COLORS.accent, toneMapped: false });
  const antennaTipMat = new THREE.MeshStandardMaterial({
    color: COLORS.accent, emissive: new THREE.Color(COLORS.accent), emissiveIntensity: 0.4, roughness: 0.2, metalness: 0.1,
  });
  const stripeMat = stripeMaterial();
  const groundMat = groundMaterial();

  // ---------- model ----------
  const ground = new THREE.Mesh(new THREE.CircleGeometry(0.75, 48), groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(0, -0.86, 0);
  scene.add(ground);

  let root = new THREE.Group();
  scene.add(root);

  // Hover base
  const base = new THREE.Group();
  base.position.set(0, -0.58, 0);
  root.add(base);
  const baseRing = new THREE.Mesh(new THREE.TorusGeometry(0.31, 0.055, 20, 48), metalMat);
  baseRing.rotation.x = Math.PI / 2;
  base.add(baseRing);
  const baseCap = new THREE.Mesh(new THREE.CylinderGeometry(0.27, 0.3, 0.06, 40), darkMetalMat);
  base.add(baseCap);
  const baseGlow = new THREE.Mesh(new THREE.TorusGeometry(0.22, 0.02, 12, 40), glowMat);
  baseGlow.rotation.x = Math.PI / 2;
  baseGlow.position.y = -0.035;
  base.add(baseGlow);

  // Torso
  const torso = new THREE.Mesh(new RoundedBoxGeometry(0.78, 0.7, 0.6, 6, 0.14), shellMat);
  torso.position.set(0, -0.1, 0);
  root.add(torso);
  const waistSeam = new THREE.Mesh(new RoundedBoxGeometry(0.786, 0.014, 0.606, 4, 0.006), seamMat);
  waistSeam.position.set(0, -0.3, 0);
  root.add(waistSeam);
  const chestPlate = new THREE.Mesh(new RoundedBoxGeometry(0.62, 0.3, 0.02, 4, 0.04), seamMat);
  chestPlate.position.set(0, -0.04, 0.293);
  root.add(chestPlate);
  const chestPanel = new THREE.Mesh(new RoundedBoxGeometry(0.6, 0.28, 0.02, 4, 0.035), shellMat);
  chestPanel.position.set(0, -0.04, 0.298);
  root.add(chestPanel);
  const stripe = new THREE.Mesh(new RoundedBoxGeometry(0.46, 0.07, 0.02, 3, 0.012), stripeMat);
  stripe.position.set(0, -0.02, 0.309);
  root.add(stripe);
  const screwGeo = new THREE.CylinderGeometry(0.013, 0.013, 0.01, 12);
  for (const [x, y] of [[-0.26, 0.07], [0.26, 0.07], [-0.26, -0.15], [0.26, -0.15]]) {
    const s = new THREE.Mesh(screwGeo, metalMat);
    s.rotation.x = Math.PI / 2;
    s.position.set(x, y, 0.31);
    root.add(s);
  }

  // Arms: shoulder -> upper arm -> elbow -> forearm -> hand
  const arms = [-1, 1].map((side) => {
    const shoulder = new THREE.Group();
    shoulder.position.set(side * SHOULDER.x, SHOULDER.y, SHOULDER.z);
    root.add(shoulder);
    shoulder.add(new THREE.Mesh(new THREE.SphereGeometry(0.075, 20, 14), metalMat));
    const upper = new THREE.Mesh(new THREE.CapsuleGeometry(0.052, UPPER_LEN - 0.08, 6, 14), shellMat);
    upper.position.y = -UPPER_LEN / 2;
    shoulder.add(upper);
    const elbow = new THREE.Group();
    elbow.position.y = -UPPER_LEN;
    shoulder.add(elbow);
    elbow.add(new THREE.Mesh(new THREE.SphereGeometry(0.056, 16, 12), metalMat));
    const fore = new THREE.Mesh(new THREE.CapsuleGeometry(0.048, FORE_LEN - 0.08, 6, 14), shellMat);
    fore.position.y = -FORE_LEN / 2;
    elbow.add(fore);
    const wrist = new THREE.Group();
    wrist.position.y = -FORE_LEN;
    elbow.add(wrist);
    const hand = new THREE.Mesh(new THREE.SphereGeometry(0.075, 20, 16), darkMetalMat);
    hand.scale.set(0.8, 1.05, 0.95);
    hand.position.y = -0.03;
    wrist.add(hand);
    const thumb = new THREE.Mesh(new THREE.CapsuleGeometry(0.022, 0.05, 4, 8), darkMetalMat);
    thumb.position.set(-side * 0.055, -0.02, 0.03);
    thumb.rotation.z = side * DEG(35);
    wrist.add(thumb);
    return { side, shoulder, elbow, wrist, target: new THREE.Vector2(side * REST_HAND.x, REST_HAND.y) };
  });

  // Neck + head
  const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.13, 0.14, 28), metalMat);
  neck.position.set(0, 0.29, 0);
  root.add(neck);
  let head = new THREE.Group();
  head.position.set(0, 0.35, 0);
  root.add(head);
  const headShell = new THREE.Mesh(new RoundedBoxGeometry(0.72, 0.5, 0.56, 6, 0.13), shellMat);
  headShell.position.set(0, 0.25, 0);
  head.add(headShell);
  const headSeam = new THREE.Mesh(new RoundedBoxGeometry(0.726, 0.012, 0.566, 4, 0.006), seamMat);
  headSeam.position.set(0, 0.06, 0);
  head.add(headSeam);
  const visorFrame = new THREE.Mesh(new RoundedBoxGeometry(0.6, 0.36, 0.04, 5, 0.07), darkMetalMat);
  visorFrame.position.set(0, 0.25, 0.268);
  head.add(visorFrame);
  const visor = new THREE.Mesh(new RoundedBoxGeometry(0.56, 0.32, 0.04, 5, 0.06), visorMat);
  visor.position.set(0, 0.25, 0.276);
  head.add(visor);

  // Eyes
  const eyeGroups = [];
  const irisHolders = [];
  const irisGeo = new THREE.RingGeometry(0.034, 0.066, 40);
  const pupilGeo = new THREE.CircleGeometry(0.034, 28);
  const glintGeo = new THREE.CircleGeometry(0.012, 14);
  const eyeRimGeo = new THREE.TorusGeometry(0.084, 0.012, 12, 40);
  for (const x of [-0.13, 0.13]) {
    const g = new THREE.Group();
    g.position.set(x, 0.29, 0.298);
    head.add(g);
    g.add(new THREE.Mesh(eyeRimGeo, darkMetalMat));
    const holder = new THREE.Group();
    holder.position.z = 0.002;
    g.add(holder);
    holder.add(new THREE.Mesh(irisGeo, irisMat));
    const pupil = new THREE.Mesh(pupilGeo, pupilMat);
    pupil.position.z = 0.001;
    holder.add(pupil);
    const glint = new THREE.Mesh(glintGeo, glintMat);
    glint.position.set(0.024, 0.024, 0.002);
    holder.add(glint);
    eyeGroups.push(g);
    irisHolders.push(holder);
  }

  // LED mouth: 7 bars that animate with speech
  const MOUTH_Y = 0.14;
  const mouthBars = [];
  const barGeo = new RoundedBoxGeometry(0.018, 0.06, 0.008, 2, 0.008);
  for (let i = 0; i < 7; i++) {
    const b = new THREE.Mesh(barGeo, mouthMat);
    b.position.set((i - 3) * 0.028, MOUTH_Y, 0.299);
    head.add(b);
    mouthBars.push(b);
  }

  // Ear speakers (the hands cup these while listening)
  const EAR_X = 0.375;
  const ears = [-1, 1].map((side) => {
    const ear = new THREE.Group();
    ear.position.set(side * EAR_X, 0.26, 0);
    head.add(ear);
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 0.05, 32), metalMat);
    cap.rotation.z = Math.PI / 2;
    ear.add(cap);
    const glow = new THREE.Mesh(new THREE.TorusGeometry(0.06, 0.012, 10, 32), earGlowMat);
    glow.rotation.y = Math.PI / 2;
    glow.position.x = side * 0.028;
    ear.add(glow);
    return ear;
  });

  // Antenna
  let antenna = new THREE.Group();
  antenna.position.set(0, 0.5, -0.02);
  head.add(antenna);
  const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.06, 0.035, 20), metalMat);
  collar.position.y = 0.012;
  antenna.add(collar);
  const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.013, 0.018, 0.2, 14), metalMat);
  stem.position.y = 0.12;
  antenna.add(stem);
  const tip = new THREE.Mesh(new THREE.SphereGeometry(0.045, 24, 18), antennaTipMat);
  tip.position.y = 0.235;
  antenna.add(tip);

  // ---------- sound-wave arcs (pooled) ----------
  const arcGeoR = new THREE.RingGeometry(0.88, 1.0, 32, 1, -0.55, 1.1); // opens to +x
  const waves = [];
  for (let i = 0; i < 18; i++) {
    const mat = new THREE.MeshBasicMaterial({
      color: COLORS.accent, transparent: true, opacity: 0, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending, toneMapped: false, side: THREE.DoubleSide,
    });
    const m = new THREE.Mesh(arcGeoR, mat);
    m.renderOrder = 10;
    m.visible = false;
    head.add(m);
    waves.push({ mesh: m, life: -1, dur: 1, kind: 'out', side: 1, strength: 1 });
  }
  function spawnWave(kind, side, strength = 1) {
    const w = waves.find((x) => x.life < 0);
    if (!w) return;
    w.life = 0;
    w.kind = kind;
    w.side = side;
    w.strength = strength;
    w.dur = kind === 'out' ? 0.9 : 0.7;
    w.mesh.visible = true;
    w.mesh.rotation.set(0, 0, side < 0 ? Math.PI : 0);
  }

  // ---------- swap in the Blender model when it loads ----------
  // The procedural robot above is the fallback; bolt.glb has the same named,
  // pivoted parts, so the animation code below drives either one.
  const liveMaterials = {
    IrisDisk: irisMat, Mouth: mouthMat, EarGlow: earGlowMat, BaseGlow: glowMat,
    Stripe: stripeMat, AntennaTip: antennaTipMat, Glint: glintMat,
  };
  function adoptModel(gltf) {
    if (disposed) return;
    const model = gltf.scene;
    const byName = (n) => model.getObjectByName(n);
    const needed = ['Bolt', 'Head', 'Antenna', 'ShoulderL', 'ShoulderR', 'ElbowL', 'ElbowR', 'WristL', 'WristR', 'EyeL', 'EyeR', 'IrisL', 'IrisR'];
    const missing = needed.filter((n) => !byName(n));
    if (missing.length) { console.warn('bolt.glb missing nodes, keeping fallback:', missing); return; }

    model.traverse((o) => {
      if (!o.isMesh) return;
      const key = Object.keys(liveMaterials).find((k) => o.name.startsWith(k));
      if (key) { o.material.dispose(); o.material = liveMaterials[key]; }
      else if (o.material?.isMeshStandardMaterial) o.material.envMapIntensity = o.material.metalness > 0.5 ? 1.1 : 0.9;
    });

    const oldRoot = root;
    const newRoot = byName('Bolt');
    scene.add(model);
    scene.remove(oldRoot);
    root = newRoot;
    head = byName('Head');
    antenna = byName('Antenna');
    for (const arm of arms) {
      const t = arm.side < 0 ? 'L' : 'R';
      arm.shoulder = byName('Shoulder' + t);
      arm.elbow = byName('Elbow' + t);
      arm.wrist = byName('Wrist' + t);
    }
    eyeGroups.splice(0, eyeGroups.length, byName('EyeL'), byName('EyeR'));
    irisHolders.splice(0, irisHolders.length, byName('IrisL'), byName('IrisR'));
    const bars = [...Array(7).keys()].map((i) => byName('Mouth' + i)).filter(Boolean);
    if (bars.length === 7) mouthBars.splice(0, mouthBars.length, ...bars);
    for (const w of waves) head.add(w.mesh);

    // Free the fallback's GPU resources (shared live materials are kept).
    const keep = new Set(Object.values(liveMaterials));
    oldRoot.traverse((o) => {
      o.geometry?.dispose();
      if (o.material && !keep.has(o.material) && !waves.some((w) => w.mesh === o)) o.material.dispose();
    });
    container.dataset.model = 'glb';
  }
  new GLTFLoader().load(MODEL_URL, adoptModel, undefined, (err) => console.warn('bolt.glb failed, using fallback', err));

  // ---------- view controls ----------
  let isDragging = false;
  let isReturning = false;
  let returnTimer = null;
  const sph = new THREE.Spherical();
  const tmpV = new THREE.Vector3();
  const onStart = () => { isDragging = true; isReturning = false; clearTimeout(returnTimer); };
  const onEnd = () => {
    isDragging = false;
    clearTimeout(returnTimer);
    returnTimer = setTimeout(() => { if (!isDragging && !disposed) isReturning = true; }, INACTIVITY_RESET_MS);
  };
  controls.addEventListener('start', onStart);
  controls.addEventListener('end', onEnd);
  function resetView() {
    clearTimeout(returnTimer);
    isReturning = false;
    controls.target.set(0, TARGET_Y, 0);
    camera.position.copy(defaultCamPos);
    controls.update();
  }
  resetChip.addEventListener('click', resetView);

  // ---------- state ----------
  let state = 'idle';
  let stateTime = 0;
  const pose = { ...basePose('idle'), irisColor: COLORS.irisIdle.clone() };
  let target = basePose('idle');

  let rawLevel = 0;
  let level = 0;
  let silence = 0;
  let nod = -1;
  let speakEnergy = 0; // drives the mouth + outgoing waves
  let murmurLeft = 0;
  let gestureSide = 1;
  let gesture = 0; // speaking hand gesture envelope
  let waveCooldown = 0;
  let earWaveCooldown = 0;
  let oneShot = -1; // saved / error timer
  let lookTimer = 2;
  const look = { yaw: 0, pitch: 0, tyaw: 0, tpitch: 0 };
  let blinkIn = 3 + Math.random() * 3;
  let blink = -1;
  let elapsed = 0;
  let sweep = 0;

  function setState(name) {
    const next = VALID_STATES.has(name) ? name : 'idle';
    if (next === state && next !== 'saved' && next !== 'error') return;
    state = next;
    stateTime = 0;
    target = basePose(next);
    if (next !== 'listening') rawLevel = 0;
    oneShot = next === 'saved' || next === 'error' ? 0 : -1;
    if (next === 'speaking') speakEnergy = Math.max(speakEnergy, 0.5);
  }

  function setLevel(v) {
    rawLevel = Number.isFinite(v) ? clamp(v, 0, 1) : 0;
    if (rawLevel >= SILENCE_THRESHOLD) silence = 0;
  }

  function onWord() {
    if (state === 'listening') nod = 0;
    else if (state === 'speaking') {
      speakEnergy = 1;
      gesture = Math.min(1, gesture + 0.35);
      if (waveCooldown <= 0) { spawnWave('out', 1); spawnWave('out', -1); waveCooldown = 0.16; }
    }
  }

  function murmur(seconds = 0.6) {
    murmurLeft = Math.max(murmurLeft, seconds);
    nod = 0;
  }

  // ---------- frame loop ----------
  const tmpColor = new THREE.Color();
  const white = new THREE.Color(0xffffff);
  const earLocal = new THREE.Vector3();
  const headLocal = new THREE.Vector3();
  let raf = null;
  let last = performance.now();

  function desiredHand(arm) {
    const s = arm.side;
    const t = stateTime;
    switch (state) {
      case 'listening': {
        // Cup the hand just behind the ear speaker.
        earLocal.set(s * (EAR_X + 0.07), 0.26, -0.02);
        head.localToWorld(earLocal);
        root.worldToLocal(earLocal);
        const wobble = Math.sin(elapsed * 3 + s) * 0.01 * (0.5 + level);
        return [earLocal.x, earLocal.y + wobble];
      }
      case 'processing': {
        if (s === 1) {
          // "Thinking": right hand scratches the side of the head.
          headLocal.set(EAR_X + 0.05, 0.47, 0);
          head.localToWorld(headLocal);
          root.worldToLocal(headLocal);
          return [headLocal.x, headLocal.y + Math.sin(elapsed * 14) * 0.012];
        }
        return [s * REST_HAND.x, REST_HAND.y];
      }
      case 'speaking': {
        const g = gesture * (s === gestureSide ? 1 : 0.35);
        return [s * (REST_HAND.x + 0.12 * g), REST_HAND.y + 0.3 * g + Math.sin(elapsed * 4 + s) * 0.02 * g];
      }
      case 'saved': {
        const up = Math.sin(clamp(t / 0.9, 0, 1) * Math.PI);
        return [s * (REST_HAND.x + 0.1 * up), REST_HAND.y + 0.85 * up];
      }
      case 'error': {
        const shrug = Math.sin(clamp(t / 1.2, 0, 1) * Math.PI);
        return [s * (REST_HAND.x + 0.16 * shrug), REST_HAND.y + 0.2 * shrug];
      }
      default:
        return [s * REST_HAND.x, REST_HAND.y + Math.sin(elapsed * 1.6 + s * 1.3) * 0.015];
    }
  }

  function step(now) {
    if (disposed || document.visibilityState === 'hidden') { raf = null; return; }
    // rAF timestamps can be slightly earlier than performance.now() on the first
    // frame; a negative dt would run every damped lerp backwards and explode.
    const dt = clamp((now - last) / 1000, 0, 0.05);
    last = now;
    elapsed += dt;
    stateTime += dt;

    // camera auto-return
    if (isReturning && !isDragging) {
      tmpV.copy(camera.position).sub(controls.target);
      sph.setFromVector3(tmpV);
      const k = damp(5, dt);
      sph.theta = lerp(sph.theta, DEFAULT_THETA, k);
      sph.phi = lerp(sph.phi, DEFAULT_PHI, k);
      sph.radius = DEFAULT_RADIUS;
      tmpV.setFromSpherical(sph);
      camera.position.copy(controls.target).add(tmpV);
      if (Math.abs(sph.theta - DEFAULT_THETA) < 0.002 && Math.abs(sph.phi - DEFAULT_PHI) < 0.002) {
        camera.position.copy(defaultCamPos);
        isReturning = false;
      }
    }
    controls.update();

    // pose blending (critically damped toward the state's target)
    const kp = damp(9, dt);
    for (const key of Object.keys(target)) {
      if (key === 'irisColor') pose.irisColor.lerp(target.irisColor, kp);
      else pose[key] = lerp(pose[key], target[key], kp);
    }

    // mic level
    if (state === 'listening') {
      silence = rawLevel < SILENCE_THRESHOLD ? silence + dt : 0;
      const eff = silence > SILENCE_TIMEOUT ? 0 : rawLevel;
      level += (eff - level) * damp(eff > level ? 14 : 5, dt);
    } else level += (0 - level) * damp(8, dt);

    // one-shots
    let hop = 0, squashY = 1, squashXZ = 1, shake = 0;
    if (oneShot >= 0) {
      oneShot += dt;
      if (state === 'saved') {
        const p = clamp(oneShot / 0.45, 0, 1);
        hop = Math.sin(p * Math.PI) * 0.09;
        const w = Math.sin(p * Math.PI * 2);
        squashY = 1 + w * 0.06;
        squashXZ = 1 - w * 0.035;
        if (oneShot > 1.1) setState('idle');
      } else if (state === 'error') {
        if (oneShot < 0.6) shake = Math.sin((oneShot / 0.6) * Math.PI * 5) * (1 - oneShot / 0.6) * DEG(12);
        if (oneShot > 1.6) setState('idle');
      }
    }

    // nod
    let nodPitch = 0;
    if (nod >= 0) {
      nod += dt;
      if (nod > 0.28) nod = -1;
      else nodPitch = Math.sin((nod / 0.28) * Math.PI) * DEG(6);
    }

    // speaking energy, gestures, mouth
    murmurLeft = Math.max(0, murmurLeft - dt);
    if (murmurLeft > 0) speakEnergy = Math.max(speakEnergy, 0.45 + 0.25 * Math.sin(elapsed * 22));
    const sustain = state === 'speaking' ? 0.35 : 0;
    speakEnergy += (sustain - speakEnergy) * damp(state === 'speaking' ? 3.5 : 6, dt);
    gesture += (0 - gesture) * damp(1.6, dt);
    if (state === 'speaking' && Math.random() < dt * 0.4) gestureSide = -gestureSide;

    // outgoing waves while speaking; incoming waves at the ears follow the real mic level
    waveCooldown -= dt;
    earWaveCooldown -= dt;
    if ((state === 'speaking' || murmurLeft > 0) && waveCooldown <= 0) {
      spawnWave('out', 1, 0.6 + speakEnergy * 0.4);
      spawnWave('out', -1, 0.6 + speakEnergy * 0.4);
      waveCooldown = 0.34;
    }
    if (state === 'listening' && level > 0.08 && earWaveCooldown <= 0) {
      spawnWave('in', 1, level);
      spawnWave('in', -1, level);
      earWaveCooldown = 0.42 - level * 0.22;
    }
    for (const w of waves) {
      if (w.life < 0) continue;
      w.life += dt;
      const p = w.life / w.dur;
      if (p >= 1) { w.life = -1; w.mesh.visible = false; w.mesh.material.opacity = 0; continue; }
      if (w.kind === 'out') {
        // ")))" arcs centred on the mouth, travelling out past the sides of the head
        const r = lerp(0.3, 0.66, p);
        w.mesh.scale.set(r, r * 0.85, 1);
        w.mesh.position.set(0, MOUTH_Y + 0.02, 0.31);
        w.mesh.material.opacity = Math.sin(Math.min(1, p * 1.6) * Math.PI * 0.5) * Math.pow(1 - p, 1.2) * 1.4 * w.strength;
      } else {
        const r = lerp(0.36, 0.09, p);
        w.mesh.scale.set(r, r, 1);
        w.mesh.position.set(w.side * (EAR_X + 0.12), 0.26, 0.12);
        w.mesh.material.opacity = Math.sin(p * Math.PI) * 0.85 * clamp(w.strength * 1.6, 0.25, 1);
      }
      w.mesh.material.color.copy(pose.irisColor).lerp(white, 0.35);
    }

    // idle life: look around + blink (blink in every state except error)
    let hoverY = 0;
    let headRollLife = 0;
    let headYawLife = 0;
    let blinkF = 1;
    if (!reducedMotion) {
      if (state === 'idle') {
        hoverY = Math.sin(elapsed * 1.7) * 0.035;
        lookTimer -= dt;
        if (lookTimer <= 0) {
          look.tyaw = (Math.random() - 0.5) * DEG(22);
          look.tpitch = (Math.random() - 0.5) * DEG(10);
          lookTimer = 2.5 + Math.random() * 3;
        }
      } else {
        look.tyaw = 0;
        look.tpitch = 0;
        hoverY = Math.sin(elapsed * (state === 'listening' ? 2.2 : 1.5)) * 0.022;
      }
      look.yaw = lerp(look.yaw, look.tyaw, damp(2.2, dt));
      look.pitch = lerp(look.pitch, look.tpitch, damp(2.2, dt));
      if (state === 'listening') headRollLife = Math.sin(elapsed * 0.9) * DEG(6) + level * DEG(4);
      if (state === 'speaking') {
        headRollLife = Math.sin(elapsed * 2.4) * DEG(4);
        headYawLife = Math.sin(elapsed * 1.3) * DEG(6);
        nodPitch += speakEnergy * Math.sin(elapsed * 9) * DEG(3);
      }
      if (state === 'processing') headYawLife = Math.sin(elapsed * 0.8) * DEG(5);

      if (state !== 'error') {
        blinkIn -= dt;
        if (blinkIn <= 0 && blink < 0) blink = 0;
        if (blink >= 0) {
          blink += dt;
          if (blink > 0.14) { blink = -1; blinkIn = 2.5 + Math.random() * 4; }
          else blinkF = 1 - Math.sin((blink / 0.14) * Math.PI) * 0.95;
        }
      }
    }

    // apply body
    const yOff = reducedMotion ? 0 : hoverY + hop;
    root.position.y = 0.04 + yOff;
    root.scale.set(reducedMotion ? 1 : squashXZ, reducedMotion ? 1 : squashY, reducedMotion ? 1 : squashXZ);
    if (reducedMotion) {
      head.rotation.set(0, 0, 0);
      antenna.rotation.set(0, 0, 0);
    } else {
      head.rotation.set(
        pose.headPitch + nodPitch + look.pitch,
        pose.headYaw + shake + headYawLife + look.yaw,
        pose.headRoll + headRollLife,
      );
      antenna.rotation.set(pose.antennaTilt + (state === 'listening' ? Math.sin(elapsed * 7) * DEG(4) * level : 0), 0, Math.sin(elapsed * 1.1) * DEG(3));
    }
    head.updateMatrixWorld(true);

    // arms (IK toward smoothed hand targets)
    for (const arm of arms) {
      const [tx, ty] = reducedMotion ? [arm.side * REST_HAND.x, REST_HAND.y] : desiredHand(arm);
      const k = damp(state === 'listening' || state === 'saved' ? 7 : 5, dt);
      arm.target.x = lerp(arm.target.x, tx, k);
      arm.target.y = lerp(arm.target.y, ty, k);
      const [a1, a2, world] = solveArm(arm.side * SHOULDER.x, SHOULDER.y, arm.target.x, arm.target.y, arm.side);
      arm.shoulder.rotation.set(0, 0, a1);
      arm.elbow.rotation.set(0, 0, a2);
      // Turn the hand so the palm faces inward when raised (cupping the ear).
      const raise = clamp((arm.target.y - REST_HAND.y) / 0.9, 0, 1);
      arm.wrist.rotation.set(0, 0, -world + arm.side * DEG(160) * raise);
    }

    // eyes
    const eyeS = reducedMotion ? 1 : pose.eyeScale;
    for (let i = 0; i < eyeGroups.length; i++) {
      eyeGroups[i].scale.set(eyeS, eyeS * blinkF, 1);
      irisHolders[i].position.x = reducedMotion ? 0 : pose.eyeLookX + look.yaw * -0.04;
      irisHolders[i].position.y = reducedMotion ? 0 : pose.eyeLookY;
    }

    // mouth bars
    for (let i = 0; i < mouthBars.length; i++) {
      const centre = 1 - Math.abs(i - 3) / 4;
      const n = 0.5 + 0.5 * Math.sin(elapsed * (17 + i * 3.1) + i * 1.7);
      const h = 0.12 + speakEnergy * (0.35 + 0.65 * n) * (0.5 + 0.5 * centre);
      mouthBars[i].scale.y = reducedMotion ? 0.3 + speakEnergy * 0.4 : h;
    }

    // glow
    const calm = state === 'listening' && silence > SILENCE_TIMEOUT;
    const irisG = Math.min(1, (calm ? 0.26 : pose.irisGlow) + level * 0.6 + speakEnergy * 0.2);
    tmpColor.copy(pose.irisColor).lerp(white, irisG * 0.4);
    irisMat.color.copy(tmpColor);
    mouthMat.color.copy(pose.irisColor).lerp(white, 0.15 + speakEnergy * 0.35);
    const antG = Math.min(1, (calm ? 0.15 : pose.antennaGlow) + level * 0.85);
    antennaTipMat.color.copy(pose.irisColor);
    antennaTipMat.emissive.copy(pose.irisColor);
    antennaTipMat.emissiveIntensity = 0.3 + antG * 1.6;
    earGlowMat.color.copy(pose.irisColor);
    earGlowMat.opacity = 0.15 + pose.earGlow * 0.5 + level * 0.4;
    glowMat.color.copy(pose.irisColor);
    glowMat.opacity = 0.5 + irisG * 0.4;

    const sh = 1 - yOff * 3.2;
    ground.scale.set(sh, sh, 1);
    groundMat.uniforms.uColor.value.copy(pose.irisColor);
    groundMat.uniforms.uOpacity.value = clamp(0.5 - yOff * 2.5 + level * 0.15, 0.25, 0.7);

    if (pose.stripeSweep > 0.01) sweep = (sweep + dt * 0.6) % 1;
    stripeMat.uniforms.uBaseGlow.value = 0.42 + level * 0.35 + speakEnergy * 0.3;
    stripeMat.uniforms.uSweepActive.value = reducedMotion ? 0 : pose.stripeSweep;
    stripeMat.uniforms.uSweepPos.value = sweep;
    stripeMat.uniforms.uSpeakPulse.value = state === 'speaking' ? speakEnergy * 0.6 : 0;

    renderer.render(scene, camera);
    raf = requestAnimationFrame(step);
  }

  function startLoop() {
    if (disposed || raf !== null || document.visibilityState === 'hidden') return;
    last = performance.now();
    raf = requestAnimationFrame(step);
  }
  function stopLoop() {
    if (raf !== null) cancelAnimationFrame(raf);
    raf = null;
  }
  const onVis = () => (document.visibilityState === 'hidden' ? stopLoop() : startLoop());
  document.addEventListener('visibilitychange', onVis);
  startLoop();

  function destroy() {
    if (disposed) return;
    disposed = true;
    stopLoop();
    clearTimeout(returnTimer);
    document.removeEventListener('visibilitychange', onVis);
    motionQuery.removeEventListener('change', onMotionChange);
    controls.removeEventListener('start', onStart);
    controls.removeEventListener('end', onEnd);
    resetChip.removeEventListener('click', resetView);
    controls.dispose();
    scene.traverse((o) => {
      o.geometry?.dispose();
      if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => m.dispose());
    });
    envTex.dispose();
    pmrem.dispose();
    renderer.dispose();
    canvas.remove();
    resetChip.remove();
  }

  function debug() {
    return {
      state,
      arms: arms.map((a) => [a.shoulder.rotation.z, a.elbow.rotation.z, a.wrist.rotation.z, a.target.x, a.target.y]),
      waves: waves.filter((w) => w.mesh.visible).map((w) => [w.kind, w.life, w.mesh.scale.x, w.mesh.material.opacity]),
      pose: { ...pose, irisColor: pose.irisColor.getHexString() },
      speakEnergy, murmurLeft, level,
    };
  }

  return { setState, setLevel, onWord, murmur, resetView, destroy, debug, get state() { return state; } };
}
