'use strict';
/*
 * ポーンちゃん VRM + 2D表情 プロトタイプ
 * - ビルド不要。Three.js / @pixiv/three-vrm は importmap + CDN から読み込む。
 * - app.js 自体は通常スクリプトなので、index.html を file:// で直接開いても起動する
 *   （その場合 assets/ の自動読込はブラウザ制限で失敗するため、ファイル選択で手動読込する）。
 * - 可動域クランプは Drive の検証メモ実測に基づく:
 *   腕挙上は水平+約40°（=下ろした状態から130°）、肘の曲げ約81°、胸の回転約18°を確認済み。
 *   首・胸はその範囲に余裕を持たせた自然な範囲に制限する。
 */
const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
const rand = (a, b) => a + Math.random() * (b - a);
const DEG = Math.PI / 180;

const statusEl = $('status');
function setStatus(msg, isError) {
  statusEl.textContent = msg;
  statusEl.classList.toggle('error', !!isError);
}

/* ---------- ポーズパラメータと安全な可動域 ---------- */
// [key, label, min, max, default, step, unit]
const PARAMS = [
  ['headPitch', '首 上下（+で下向き）', -14, 20, 0, 0.5, '°'],
  ['headYaw', '首 左右', -38, 38, 0, 0.5, '°'],
  ['headRoll', '首 傾き', -16, 16, 0, 0.5, '°'],
  ['chestTwist', '胸 ひねり', -26, 26, 0, 0.5, '°'],
  ['chestPitch', '胸 前後（+で前傾）', -10, 16, 0, 0.5, '°'],
  ['hipShift', '重心 左右', -1, 1, 0, 0.01, ''],
  ['rArmRaise', '右腕 上げ（90°=水平）', 0, 130, 10, 1, '°'],
  ['rArmForward', '右腕 前出し', 0, 90, 8, 1, '°'],
  ['rElbow', '右肘 曲げ', 0, 81, 14, 1, '°'],
  ['lArmRaise', '左腕 上げ（90°=水平）', 0, 130, 10, 1, '°'],
  ['lArmForward', '左腕 前出し', 0, 90, 8, 1, '°'],
  ['lElbow', '左肘 曲げ', 0, 81, 14, 1, '°'],
];
const LIMITS = Object.fromEntries(PARAMS.map(([k, , a, b]) => [k, [a, b]]));
const DEFAULT_POSE = Object.fromEntries(PARAMS.map(([k, , , , d]) => [k, d]));
const clampPose = (p) => {
  for (const k in LIMITS) p[k] = clamp(p[k] ?? DEFAULT_POSE[k], LIMITS[k][0], LIMITS[k][1]);
  return p;
};

const PRESETS = [
  ['待機', {}],
  ['うなずき', { headPitch: 4 }, 'nod'],
  ['首かしげ', { headRoll: 12, headYaw: -10, chestTwist: 4 }],
  ['胸ひねり', { chestTwist: 20, headYaw: -14, hipShift: 0.35, rArmRaise: 22, lArmRaise: 16 }],
  ['右手差し出し', { rArmRaise: 84, rArmForward: 80, rElbow: 24, chestTwist: -10, headYaw: 8, headPitch: 2 }],
  ['右手ふり', { rArmRaise: 124, rArmForward: 18, rElbow: 72, headRoll: -6, headYaw: 6 }, 'wave'],
  ['軽いステップ', {}, 'step'],
  ['おじぎ', { chestPitch: 14, headPitch: 10, rArmRaise: 6, lArmRaise: 6, rElbow: 8, lElbow: 8 }],
];

/* ---------- 状態 ---------- */
const state = {
  pose: { ...DEFAULT_POSE },        // 現在値（補間中）
  target: { ...DEFAULT_POSE },      // 目標値
  anim: null,                        // {type, start}
  randomBody: false,
  nextRandomBody: 0,
  faceOn: true,
  randomFace: false,
  autoBlink: true,
  expression: 'normal',
  blinkUntil: 0,
  nextBlink: 2,
  talkUntil: 0,
  nextTalk: 0,
  nextRandomFace: 0,
  brightness: 1,
  faceAdjust: { scale: 1, y: 0, z: 0, cover: 0.96 },
};
try {
  const saved = JSON.parse(localStorage.getItem('pawn-face-adjust') || 'null');
  if (saved) Object.assign(state.faceAdjust, saved);
} catch (e) { /* localStorage 不可でも動かす */ }

let T, OrbitControls, GLTFLoader, VRMLoaderPlugin, VRMUtils;
let renderer, scene, camera, controls, clock;
let rig = null;        // {vrm, model, bones, base, legs, arms, height, restHip}
let face = null;       // 2D表情レイヤー
let camTween = null;

init().catch((e) => setStatus('初期化に失敗しました: ' + e.message, true));

async function init() {
  setStatus('Three.js を読み込み中…');
  T = await import('three');
  ({ OrbitControls } = await import('three/addons/controls/OrbitControls.js'));
  ({ GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js'));
  ({ VRMLoaderPlugin, VRMUtils } = await import('@pixiv/three-vrm'));

  const stage = $('stage');
  renderer = new T.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = T.SRGBColorSpace;
  renderer.toneMapping = T.NoToneMapping; // MToon / unlit の色をそのまま出す（白飛び・暗転防止）
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  stage.appendChild(renderer.domElement);

  scene = new T.Scene();
  scene.background = null;
  camera = new T.PerspectiveCamera(34, 1, 0.01, 50);
  camera.position.set(0, 0.56, 2.35);

  controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0.5, 0);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 0.18;
  controls.maxDistance = 5;
  controls.maxPolarAngle = 1.68;

  // ライティング: MToon は陰影が付くので、強すぎない正面光＋環境光で色味を保つ
  const hemi = new T.HemisphereLight(0xfff6ec, 0x8fa3b8, 1.15);
  const key = new T.DirectionalLight(0xfff2e2, 1.5);
  key.position.set(1.6, 2.6, 2.2);
  const rim = new T.DirectionalLight(0xa9cbee, 0.65);
  rim.position.set(-1.8, 1.8, -2.4);
  scene.add(hemi, key, rim);
  state.lights = [hemi, key, rim];
  state.lightBase = [1.15, 1.5, 0.65];

  const ground = new T.Mesh(
    new T.CircleGeometry(1.15, 64),
    new T.MeshBasicMaterial({ color: 0x22384c, transparent: true, opacity: 0.85 })
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.002;
  const grid = new T.GridHelper(2.3, 23, 0x3d5a73, 0x2b4359);
  grid.position.y = -0.001;
  scene.add(ground, grid);

  face = createFaceLayer();
  scene.add(face.group);

  buildUI();
  resize();
  new ResizeObserver(resize).observe(stage);
  clock = new T.Clock();
  renderer.setAnimationLoop(loop);

  await loadDefaultFaces();
  await loadDefaultModel();
  exposeQA();
}

function resize() {
  const stage = $('stage');
  const w = stage.clientWidth || 1, h = stage.clientHeight || 1;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}

/* ---------- VRM 読込 ---------- */
async function loadDefaultModel() {
  try {
    setStatus('VRM を読み込み中…（約41MB）');
    await setModel('assets/Pawn_VRM1_FullBody_Painted_01.vrm', 'Pawn_VRM1_FullBody_Painted_01.vrm');
  } catch (e) {
    setStatus('assets/ から自動読込できませんでした。「ファイル・調整」タブから .vrm を選んでください。', true);
    $('model-info').textContent = 'モデル未読込（手動選択待ち）';
  }
}

async function setModel(url, label) {
  const loader = new GLTFLoader();
  loader.register((parser) => new VRMLoaderPlugin(parser));
  const data = await loader.loadAsync(url);
  const vrm = data.userData.vrm;
  if (!vrm || !vrm.humanoid) throw new Error('有効な VRM ファイルではありません');
  VRMUtils.rotateVRM0(vrm);

  const model = new T.Group();
  model.add(vrm.scene);
  model.updateMatrixWorld(true);

  const names = ['hips', 'spine', 'chest', 'upperChest', 'neck', 'head',
    ...['left', 'right'].flatMap((s) => ['Shoulder', 'UpperArm', 'LowerArm', 'Hand', 'UpperLeg', 'LowerLeg', 'Foot'].map((n) => s + n))];
  const bones = {};
  for (const n of names) bones[n] = vrm.humanoid.getNormalizedBoneNode(n);
  for (const n of ['hips', 'spine', 'head', 'leftUpperArm', 'rightUpperArm', 'leftUpperLeg', 'rightUpperLeg']) {
    if (!bones[n]) throw new Error('必要なボーンが不足しています: ' + n);
  }

  const box = new T.Box3().setFromObject(vrm.scene, true);
  const height = box.max.y - box.min.y;
  const hipPos = bones.hips.getWorldPosition(new T.Vector3());
  model.position.set(-hipPos.x, -box.min.y, -hipPos.z);
  model.updateMatrixWorld(true);

  const base = new Map();
  for (const n of Object.values(bones)) {
    if (n) base.set(n, { p: n.position.clone(), q: n.quaternion.clone() });
  }
  const restHip = bones.hips.getWorldPosition(new T.Vector3());

  const track = (a, b, c) => {
    const l1 = a.getWorldPosition(new T.Vector3()).distanceTo(b.getWorldPosition(new T.Vector3()));
    const l2 = b.getWorldPosition(new T.Vector3()).distanceTo(c.getWorldPosition(new T.Vector3()));
    return { a, b, c, l1, l2 };
  };
  const legs = ['left', 'right'].map((s) => {
    const f = track(bones[s + 'UpperLeg'], bones[s + 'LowerLeg'], bones[s + 'Foot']);
    f.anchor = bones[s + 'Foot'].getWorldPosition(new T.Vector3());
    f.orientation = bones[s + 'Foot'].getWorldQuaternion(new T.Quaternion());
    f.side = Math.sign(bones[s + 'UpperLeg'].getWorldPosition(new T.Vector3()).x - restHip.x) || 1;
    f.pole = new T.Vector3(f.side * 0.17, 0, 1);
    return f;
  });
  const arms = ['left', 'right'].map((s) => {
    const f = track(bones[s + 'UpperArm'], bones[s + 'LowerArm'], bones[s + 'Hand']);
    f.side = Math.sign(bones[s + 'UpperArm'].getWorldPosition(new T.Vector3()).x - restHip.x) || 1;
    f.pole = new T.Vector3(f.side * 0.55, -0.3, -1);
    return f;
  });

  if (rig) { scene.remove(rig.model); VRMUtils.deepDispose(rig.model); }
  rig = { vrm, model, bones, base, legs, arms, height, restHip, label };
  scene.add(model);
  $('model-info').textContent =
    `${label} / 全高 ${height.toFixed(3)} m / VRM ${vrm.meta.metaVersion}` +
    (vrm.expressionManager && vrm.expressionManager.expressions.length
      ? ` / 表情シェイプキー ${vrm.expressionManager.expressions.length} 件`
      : ' / 表情シェイプキーなし（2Dレイヤー使用）');
  setStatus('読み込み完了: ' + label);
}

/* ---------- 2ボーンIK（腕・脚） ---------- */
const _v1 = () => new T.Vector3();
function aim(node, child, point) {
  const p = node.getWorldPosition(_v1());
  const oldDir = child.getWorldPosition(_v1()).sub(p).normalize();
  const wantDir = point.clone().sub(p).normalize();
  if (oldDir.lengthSq() < 0.9 || wantDir.lengthSq() < 0.9) return;
  const worldQ = new T.Quaternion().setFromUnitVectors(oldDir, wantDir)
    .multiply(node.getWorldQuaternion(new T.Quaternion()));
  node.quaternion.copy(worldQ.premultiply(node.parent.getWorldQuaternion(new T.Quaternion()).invert()));
  node.updateWorldMatrix(true, true);
}
function solveIK(f, target) {
  const p = f.a.getWorldPosition(_v1());
  const u = target.clone().sub(p);
  const dist = u.length();
  if (dist < 1e-6) return;
  u.multiplyScalar(1 / dist);
  const d = clamp(dist, Math.abs(f.l1 - f.l2) + 1e-5, f.l1 + f.l2 - 1e-5);
  const x = (f.l1 * f.l1 - f.l2 * f.l2 + d * d) / (2 * d);
  let n = f.pole.clone().addScaledVector(u, -f.pole.dot(u));
  if (n.lengthSq() < 1e-6) n = new T.Vector3(0, 0, -1).addScaledVector(u, u.z);
  n.normalize();
  const joint = p.clone().addScaledVector(u, x)
    .addScaledVector(n, Math.sqrt(Math.max(0, f.l1 * f.l1 - x * x)));
  aim(f.a, f.b, joint);
  aim(f.b, f.c, p.clone().addScaledVector(u, d));
}

/* ---------- ポーズ適用 ---------- */
function spin(bone, x, y, z) {
  if (!bone || !rig.base.has(bone)) return;
  bone.quaternion.copy(rig.base.get(bone).q)
    .multiply(new T.Quaternion().setFromEuler(new T.Euler(x, y, z, 'YXZ')));
}

function applyPose(p, t) {
  if (!rig) return;
  const { bones, base, legs, arms, restHip, model } = rig;
  for (const [n, v] of base) { n.position.copy(v.p); n.quaternion.copy(v.q); }

  // 呼吸（常時）: 胸の微小な前後＋重心の上下
  const breath = Math.sin(t * 1.7);
  const chestPitch = (p.chestPitch + breath * 1.1) * DEG;
  const chestTwist = p.chestTwist * DEG;

  // アニメーション（うなずき／手ふり／ステップ）の上乗せ
  let nod = 0, waveElbow = 0, waveRaise = 0;
  let stepFoot = [null, null], stepHipZ = 0, stepHipX = 0, stepArmSwing = 0;
  if (state.anim) {
    const el = t - state.anim.start;
    if (state.anim.type === 'nod') {
      const dur = 1.7;
      if (el > dur) state.anim = null;
      else nod = Math.sin((el / dur) * Math.PI * 4) * 9 * Math.sin((el / dur) * Math.PI);
    } else if (state.anim.type === 'wave') {
      waveElbow = Math.sin(t * 7) * 13;
      waveRaise = Math.sin(t * 7 + 0.6) * 4;
    } else if (state.anim.type === 'step') {
      const dur = 3.2;
      if (el > dur) state.anim = null;
      else {
        // 右足 → 左足 の順に、その場で軽く踏み出す
        const phase = (a, b) => clamp((el - a) / (b - a), 0, 1);
        const uR = phase(0.15, 1.55), uL = phase(1.65, 3.05);
        const sR = Math.sin(Math.PI * uR), sL = Math.sin(Math.PI * uL);
        stepFoot[1] = { z: 0.16 * sR, lift: 0.045 * sR };
        stepFoot[0] = { z: 0.16 * sL, lift: 0.045 * sL };
        stepHipZ = 0.045 * Math.max(sR, sL);
        stepHipX = 0.02 * (sL - sR);
        stepArmSwing = 10 * (sR - sL);
      }
    }
  }

  // 腰（重心移動＋呼吸＋ステップ）
  const shortLeg = Math.min(...legs.map((f) => f.l1 + f.l2));
  const dest = restHip.clone().add(new T.Vector3(
    p.hipShift * 0.035 + stepHipX,
    -0.008 - Math.abs(p.hipShift) * 0.012 + breath * 0.0018,
    stepHipZ
  ));
  bones.hips.position.copy(bones.hips.parent.worldToLocal(dest.clone()));
  spin(bones.hips, 0, -p.hipShift * 0.10, p.hipShift * 0.07);

  // 胴体（脊柱→胸→上胸に分配して1か所に曲げを集中させない）
  spin(bones.spine, chestPitch * 0.35, chestTwist * 0.35, -p.hipShift * 0.05);
  spin(bones.chest, chestPitch * 0.45, chestTwist * 0.45, -p.hipShift * 0.03);
  spin(bones.upperChest, chestPitch * 0.20, chestTwist * 0.20, 0);

  // 首・頭（neck 40% / head 60%）
  const hp = (p.headPitch + nod) * DEG, hy = p.headYaw * DEG, hr = p.headRoll * DEG;
  spin(bones.neck, hp * 0.4, hy * 0.4, hr * 0.4);
  spin(bones.head, hp * 0.6, hy * 0.6, hr * 0.6);
  model.updateMatrixWorld(true);

  // 脚: 接地アンカーへIK（ステップ時は片足だけ前に出す）。腰が届かない場合は腰を下げる
  const targets = legs.map((f, i) => {
    const target = f.anchor.clone();
    if (stepFoot[i]) { target.z += stepFoot[i].z; target.y += stepFoot[i].lift; }
    return target;
  });
  for (let i = 0; i < 5; i++) {
    const over = Math.max(0, ...legs.map((f, j) =>
      stepFoot[j] && stepFoot[j].lift > 0.004 ? 0
        : f.a.getWorldPosition(_v1()).distanceTo(targets[j]) - (f.l1 + f.l2) * 0.994));
    if (over < 1e-5) break;
    dest.y -= Math.min(over * 1.5, shortLeg * 0.045);
    bones.hips.position.copy(bones.hips.parent.worldToLocal(dest.clone()));
    model.updateMatrixWorld(true);
  }
  legs.forEach((f, i) => {
    solveIK(f, targets[i]);
    f.c.quaternion.copy(f.orientation)
      .premultiply(f.c.parent.getWorldQuaternion(new T.Quaternion()).invert());
    f.c.updateWorldMatrix(true, true);
  });

  // 腕: 挙上角・前出し角・肘曲げ角から手首目標を決めてIK
  const armPose = [
    { raise: p.lArmRaise - stepArmSwing, forward: p.lArmForward, elbow: p.lElbow },
    { raise: p.rArmRaise + waveRaise + stepArmSwing, forward: p.rArmForward, elbow: p.rElbow + waveElbow },
  ];
  arms.forEach((f, i) => {
    const raise = clamp(armPose[i].raise, 0, 130) * DEG;      // 水平+40°が上限
    const forward = clamp(armPose[i].forward, 0, 90) * DEG;
    const elbow = clamp(armPose[i].elbow, 0, 81) * DEG;       // 肘81°が上限
    const dir = new T.Vector3(
      f.side * Math.sin(raise) * Math.cos(forward),
      -Math.cos(raise),
      Math.sin(raise) * Math.sin(forward) + 0.05
    ).normalize();
    // 肘の曲げ角から肩→手首の距離を決める（0°=まっすぐ）
    const dist = Math.sqrt(f.l1 * f.l1 + f.l2 * f.l2 + 2 * f.l1 * f.l2 * Math.cos(elbow));
    const shoulder = f.a.getWorldPosition(_v1());
    solveIK(f, shoulder.addScaledVector(dir, dist * 0.995));
  });

  rig.vrm.update(1 / 60);
}

/* ---------- 2D表情レイヤー ---------- */
// 頭部ボーンに追従する、顔前面に沿った曲面パッチ。真横〜背面ではフェードアウトする。
// VRM本体に塗り済みの顔があるため、目・口の下に肌色のカバーパッチを敷いて二重表示を防ぐ
// （カバーの濃さは「ファイル・調整」で変更可）。
function curvedPatchGeometry() {
  const n = 24, m = 14, pos = [], uv = [], idx = [];
  for (let j = 0; j <= m; j++) for (let i = 0; i <= n; i++) {
    const u = i / n, v = j / m, x = u - 0.5, y = v - 0.5;
    const z = Math.sqrt(Math.max(0, 1 - (2 * x) ** 2 * 0.78 - (2 * y) ** 2 * 0.30));
    pos.push(x, y, z);
    uv.push(u, v);
    if (i < n && j < m) { const a = j * (n + 1) + i, b = a + n + 1; idx.push(a, a + 1, b, a + 1, b + 1, b); }
  }
  const g = new T.BufferGeometry();
  g.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

function coverTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const ctx = c.getContext('2d');
  const grad = ctx.createRadialGradient(128, 128, 30, 128, 128, 128);
  grad.addColorStop(0, 'rgba(243,207,174,1)');
  grad.addColorStop(0.72, 'rgba(243,207,174,0.97)');
  grad.addColorStop(1, 'rgba(243,207,174,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);
  const tex = new T.CanvasTexture(c);
  tex.colorSpace = T.SRGBColorSpace;
  return tex;
}

function createFaceLayer() {
  const group = new T.Group();
  group.name = 'Face2DLayer';
  const geo = curvedPatchGeometry();
  const mk = (w, h, y, z, map) => {
    const mat = new T.MeshBasicMaterial({
      map: map || null, transparent: true, depthWrite: false,
      alphaTest: 0.015, toneMapped: false, side: T.FrontSide,
    });
    const mesh = new T.Mesh(geo, mat);
    mesh.scale.set(w, h, 0.02);
    mesh.position.set(0, y, z);
    mesh.renderOrder = 10;
    group.add(mesh);
    return mesh;
  };
  // 塗り済みの目・口を隠すのは目帯・口帯だけ（顔全体を覆うと光って見えるため）
  const coverTex = coverTexture();
  const coverEye = mk(0.104, 0.048, 0.030, 0.001, coverTex);
  const coverMouth = mk(0.046, 0.026, -0.010, 0.001, coverTex);
  coverEye.material.alphaTest = coverMouth.material.alphaTest = 0.001;
  const eye = mk(0.104, 0.042, 0.030, 0.004, null);
  const mouth = mk(0.034, 0.016, -0.010, 0.004, null);
  const full = mk(0.112, 0.112, 0.0, 0.004, null);
  full.visible = false;
  // Face02 レイヤー: 1080x1080 の顔座標オーバーレイを同じ曲面に重ねる
  const layerMeshes = [];
  for (let i = 0; i < 8; i++) {
    const m = mk(0.16, 0.16, 0.02, 0.002 + i * 0.0009, null);
    m.material.alphaTest = 0.004;
    m.renderOrder = 11 + i;
    m.visible = false;
    layerMeshes.push(m);
  }
  const layerTextures = {};

  const parts = {};        // eye_open / eye_closed / mouth_open / mouth_closed -> Texture
  let expressions = [];    // {id,label,eye,mouth} or {id,label,image:Texture}

  const loader = new T.TextureLoader();
  const loadTex = (url) => new Promise((resolve) => {
    loader.load(url, (tex) => { tex.colorSpace = T.SRGBColorSpace; resolve(tex); },
      undefined, () => resolve(null));
  });

  return {
    group, parts,
    get expressions() { return expressions; },
    setExpressions(list) { expressions = list; },
    async setLayer(name, url) {
      const tex = await loadTex(url);
      if (tex) layerTextures[name] = tex;
      return !!tex;
    },
    async setPart(name, url) {
      const tex = typeof url === 'string' ? await loadTex(url) : url;
      if (tex) parts[name] = tex;
      return !!tex;
    },
    addExpression(expr) {
      const i = expressions.findIndex((e) => e.id === expr.id);
      if (i >= 0) expressions[i] = expr; else expressions.push(expr);
    },
    update(t) {
      if (!rig || !state.faceOn) { group.visible = false; return; }
      const head = rig.bones.head;
      const headPos = head.getWorldPosition(_v1());
      const headQ = head.getWorldQuaternion(new T.Quaternion());
      const adj = state.faceAdjust;
      // 顔中心は頭ボーン原点の少し上・前（位置調整スライダーで微調整可）
      const offset = new T.Vector3(0, 0.0 + adj.y, 0.058 + adj.z).applyQuaternion(headQ);
      group.position.copy(headPos).add(offset);
      group.quaternion.copy(headQ);
      group.scale.setScalar(adj.scale);

      // 顔がカメラを向いていないときは消す（横顔・背面で浮かないように）
      const front = new T.Vector3(0, 0, 1).applyQuaternion(headQ);
      const toCam = camera.position.clone().sub(group.position).normalize();
      const facing = front.dot(toCam);
      const opacity = clamp((facing - 0.05) / 0.38, 0, 1);
      group.visible = opacity > 0.01;
      if (!group.visible) return;

      const expr = expressions.find((e) => e.id === state.expression) || expressions[0];
      const blinking = t < state.blinkUntil;
      const talking = t < state.talkUntil;
      const mouthOpen = talking && (Math.sin(t * 15) + 0.35 * Math.sin(t * 27) > 0.05);

      if (expr && expr.layers) {
        full.visible = eye.visible = mouth.visible = false;
        coverEye.visible = coverMouth.visible = false;
        const layers = [...expr.layers];
        // 瞬き: 笑い目・閉眼の表情以外では肌カバー＋閉眼インクを重ねる
        if (blinking && !expr.noBlink) layers.push('Eyes_Skin', 'Eyes_Ink');
        // 口パク: 肌カバー＋小開口／大開口を交互に重ねる
        if (talking) {
          layers.push('Mouth_Skin', mouthOpen ? 'Mouth_Large' : 'Mouth_Ink');
        }
        layerMeshes.forEach((m, i) => {
          const tex = layers[i] ? layerTextures[layers[i]] : null;
          m.visible = !!tex;
          if (tex) { m.material.map = tex; m.material.opacity = opacity; }
        });
      } else if (expr && expr.image) {
        layerMeshes.forEach((m) => { m.visible = false; });
        full.visible = true; eye.visible = mouth.visible = false;
        full.material.map = expr.image;
        full.material.opacity = opacity;
        coverEye.visible = coverMouth.visible = adj.cover > 0.01;
      } else {
        layerMeshes.forEach((m) => { m.visible = false; });
        full.visible = false; eye.visible = mouth.visible = true;
        const eyeName = blinking ? 'eye_closed' : (expr ? expr.eye : 'eye_open');
        const mouthName = mouthOpen ? 'mouth_open' : (expr ? expr.mouth : 'mouth_closed');
        if (parts[eyeName]) eye.material.map = parts[eyeName];
        if (parts[mouthName]) mouth.material.map = parts[mouthName];
        eye.material.opacity = mouth.material.opacity = opacity;
        eye.visible = !!eye.material.map;
        mouth.visible = !!mouth.material.map;
        // eye_closed は絵柄がキャンバス下寄りなので少し上げる
        eye.position.y = eyeName === 'eye_closed' ? 0.040 : 0.030;
        mouth.position.y = mouthName === 'mouth_closed' ? -0.004 : -0.010;
        coverEye.visible = adj.cover > 0.01 && eye.visible;
        coverMouth.visible = adj.cover > 0.01 && mouth.visible;
      }
      coverEye.material.opacity = coverMouth.material.opacity = opacity * adj.cover;
      for (const m of [coverEye, coverMouth, eye, mouth, full, ...layerMeshes]) {
        if (m.material.userData.map !== m.material.map) {
          m.material.userData.map = m.material.map;
          m.material.needsUpdate = true;
        }
      }
    },
  };
}

const DEFAULT_EXPRESSIONS = [
  { id: 'normal', label: '通常', layers: [] },
  { id: 'half', label: '半目', layers: ['Eyes_Skin', 'Eye_Half'] },
  { id: 'closed', label: '閉眼', noBlink: true, layers: ['Eyes_Skin', 'Eyes_Ink'] },
  { id: 'smileEyes', label: '笑い目', noBlink: true, layers: ['Eyes_Skin', 'Eye_Smile', 'Smile_Tint'] },
  { id: 'smallMouth', label: '小開口', layers: ['Mouth_Skin', 'Mouth_Ink'] },
  { id: 'largeMouth', label: '大開口', layers: ['Mouth_Skin', 'Mouth_Large'] },
  { id: 'smile', label: '笑顔', noBlink: true, layers: ['Eyes_Skin', 'Eye_Smile', 'Smile_Tint', 'Mouth_Skin', 'Mouth_Ink'] },
  { id: 'concern', label: '困り', layers: ['Brow_Concern', 'Mouth_Skin', 'Concern_Lips'] },
  { id: 'surprise', label: '驚き', layers: ['Brow_Surprise', 'Mouth_Skin', 'Mouth_Surprise'] },
];

async function loadDefaultFaces() {
  let manifest = null;
  try {
    const res = await fetch('assets/faces/manifest.json');
    if (res.ok) manifest = await res.json();
  } catch (e) { /* file:// では fetch 不可。手動選択に任せる */ }
  const parts = (manifest && manifest.parts) || {
    eye_open: 'eye_open.png', eye_closed: 'eye_closed.png',
    mouth_closed: 'mouth_closed.png', mouth_open: 'mouth_open.png',
  };
  let loaded = 0;
  for (const [name, file] of Object.entries(parts)) {
    if (await face.setPart(name, 'assets/faces/' + file)) loaded++;
  }
  let layerLoaded = 0;
  const layers = (manifest && manifest.layers) || {};
  for (const [name, file] of Object.entries(layers)) {
    if (await face.setLayer(name, 'assets/faces/' + file)) layerLoaded++;
  }
  face.setExpressions((manifest && manifest.expressions) || DEFAULT_EXPRESSIONS);
  buildExpressionButtons();
  if (!loaded && !layerLoaded) {
    setStatus('表情画像を自動読込できませんでした。「ファイル・調整」から表情画像を選んでください。', true);
  }
}

/* 表情画像のファイル名分類 */
const PART_PATTERNS = [
  [/eye.*(closed|close|blink)|blink|目閉|瞬き/i, 'eye_closed'],
  [/eye.*(open)|目開/i, 'eye_open'],
  [/mouth.*(open)|口開/i, 'mouth_open'],
  [/mouth.*(closed|close)|口閉/i, 'mouth_closed'],
];
const LABEL_MAP = [
  [/normal|通常|neutral/i, '通常'], [/smile|happy|笑|にっこり|喜/i, '笑顔'],
  [/surprise|驚|びっくり/i, '驚き'], [/sad|悲|泣/i, '悲しみ'],
  [/angry|怒/i, '怒り'], [/think|考/i, '考え中'], [/wink|ウインク/i, 'ウインク'],
  [/sleep|眠/i, '眠い'], [/shy|照/i, '照れ'],
];
async function addFaceFiles(files) {
  let firstNew = null, partCount = 0;
  for (const file of files) {
    if (!/^image\//.test(file.type)) continue;
    const url = URL.createObjectURL(file);
    const base = file.name.replace(/\.[^.]+$/, '');
    const part = PART_PATTERNS.find(([re]) => re.test(base));
    if (part) {
      if (await face.setPart(part[1], url)) partCount++;
    } else {
      const tex = await new Promise((resolve) => {
        new T.TextureLoader().load(url, (tx) => { tx.colorSpace = T.SRGBColorSpace; resolve(tx); },
          undefined, () => resolve(null));
      });
      if (!tex) continue;
      const label = (LABEL_MAP.find(([re]) => re.test(base)) || [null, base])[1];
      const id = 'file:' + base;
      face.addExpression({ id, label, image: tex });
      if (!firstNew) firstNew = id;
    }
  }
  buildExpressionButtons();
  if (firstNew) setExpression(firstNew, true);
  setStatus(`表情画像を読み込みました（パーツ ${partCount} 点${firstNew ? '＋表情ボタン追加' : ''}）`);
}

function setExpression(id, fromManual) {
  state.expression = id;
  if (fromManual && state.randomFace) {
    state.randomFace = false;
    $('random-face').checked = false;
  }
  document.querySelectorAll('#expression-buttons button').forEach((b) =>
    b.classList.toggle('active', b.dataset.expr === id));
}
function buildExpressionButtons() {
  const wrap = $('expression-buttons');
  wrap.innerHTML = '';
  for (const expr of face.expressions) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = expr.label;
    b.dataset.expr = expr.id;
    b.classList.toggle('active', expr.id === state.expression);
    b.onclick = () => setExpression(expr.id, true);
    wrap.appendChild(b);
  }
}

/* ---------- UI ---------- */
const sliderEls = {};
function sliderRow(parent, key, label, min, max, value, step, unit, onInput) {
  const row = document.createElement('label');
  row.className = 'slider-row';
  const name = document.createElement('span');
  name.textContent = label;
  const input = document.createElement('input');
  input.type = 'range'; input.min = min; input.max = max; input.step = step; input.value = value;
  const out = document.createElement('output');
  const show = () => { out.textContent = (+input.value).toFixed(step < 0.1 ? 2 : 0) + unit; };
  input.addEventListener('input', () => { show(); onInput(+input.value); });
  show();
  row.append(name, input, out);
  parent.appendChild(row);
  return { input, show };
}

function syncSliders() {
  for (const [key] of PARAMS) {
    const el = sliderEls[key];
    if (el) { el.input.value = state.target[key]; el.show(); }
  }
}

function setTargetPose(patch, animType) {
  Object.assign(state.target, DEFAULT_POSE, patch);
  clampPose(state.target);
  state.anim = animType ? { type: animType, start: clock ? clock.elapsedTime : 0 } : null;
  syncSliders();
}

function buildUI() {
  // タブ
  document.querySelectorAll('#tabs button').forEach((b) => {
    b.onclick = () => {
      document.querySelectorAll('#tabs button').forEach((x) =>
        x.setAttribute('aria-selected', String(x === b)));
      document.querySelectorAll('.tab-page').forEach((p) =>
        { p.hidden = p.dataset.page !== b.dataset.tab; });
    };
  });

  // プリセット
  const presetWrap = $('pose-presets');
  for (const [label, patch, anim] of PRESETS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.onclick = () => {
      if (state.randomBody) { state.randomBody = false; $('random-body').checked = false; }
      setTargetPose(patch, anim);
      setStatus('ポーズ: ' + label);
    };
    presetWrap.appendChild(b);
  }

  // 部位スライダー
  const sliderWrap = $('sliders');
  for (const [key, label, min, max, def, step, unit] of PARAMS) {
    sliderEls[key] = sliderRow(sliderWrap, key, label, min, max, def, step, unit, (v) => {
      if (state.randomBody) { state.randomBody = false; $('random-body').checked = false; }
      state.anim = null;
      state.target[key] = v;
      clampPose(state.target);
    });
  }
  $('pose-reset').onclick = () => setTargetPose({}, null);

  // ランダム（体）
  $('random-body').onchange = (e) => {
    state.randomBody = e.target.checked;
    state.nextRandomBody = 0;
    if (state.randomBody) setStatus('ランダム自動再生（体）ON');
  };

  // 表情
  $('face-on').onchange = (e) => { state.faceOn = e.target.checked; };
  $('random-face').onchange = (e) => {
    state.randomFace = e.target.checked;
    state.nextRandomFace = 0; state.nextTalk = 0;
    if (state.randomFace) setStatus('ランダム自動再生（表情）ON');
  };
  $('auto-blink').onchange = (e) => { state.autoBlink = e.target.checked; };
  $('blink-once').onclick = () => { state.blinkUntil = clock.elapsedTime + 0.16; };
  $('talk-test').onclick = () => { state.talkUntil = clock.elapsedTime + 3; };

  // ファイル
  $('vrm-file').onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) await loadVrmFile(file);
  };
  $('face-files').onchange = async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    if (files.length) await addFaceFiles(files);
  };
  const stage = $('stage');
  stage.addEventListener('dragover', (e) => { e.preventDefault(); stage.classList.add('drag'); });
  stage.addEventListener('dragleave', () => stage.classList.remove('drag'));
  stage.addEventListener('drop', async (e) => {
    e.preventDefault();
    stage.classList.remove('drag');
    const files = [...e.dataTransfer.files];
    const vrmFile = files.find((f) => /\.vrm$/i.test(f.name));
    const images = files.filter((f) => /^image\//.test(f.type));
    if (vrmFile) await loadVrmFile(vrmFile);
    if (images.length) await addFaceFiles(images);
  });

  // 顔位置調整
  const adjWrap = $('face-adjust');
  const saveAdj = () => {
    try { localStorage.setItem('pawn-face-adjust', JSON.stringify(state.faceAdjust)); } catch (e) {}
  };
  const adjDefs = [
    ['scale', '顔レイヤー 大きさ', 0.7, 1.4, 0.01, ''],
    ['y', '顔レイヤー 上下', -0.04, 0.04, 0.001, 'm'],
    ['z', '顔レイヤー 前後', -0.03, 0.04, 0.001, 'm'],
    ['cover', '肌色カバー 濃さ', 0, 1, 0.01, ''],
  ];
  const adjEls = {};
  for (const [key, label, min, max, step, unit] of adjDefs) {
    adjEls[key] = sliderRow(adjWrap, key, label, min, max, state.faceAdjust[key], step, unit, (v) => {
      state.faceAdjust[key] = v;
      saveAdj();
    });
  }
  $('face-adjust-reset').onclick = () => {
    state.faceAdjust = { scale: 1, y: 0, z: 0, cover: 0.96 };
    for (const [key] of adjDefs) { adjEls[key].input.value = state.faceAdjust[key]; adjEls[key].show(); }
    saveAdj();
  };

  // 明るさ
  sliderRow($('display-adjust'), 'brightness', '明るさ', 0.6, 1.5, 1, 0.01, '', (v) => {
    state.brightness = v;
    state.lights.forEach((l, i) => { l.intensity = state.lightBase[i] * v; });
  });

  // カメラプリセット
  document.querySelectorAll('[data-camera]').forEach((b) => {
    b.onclick = () => setCamera(b.dataset.camera);
  });
  $('camera-front').onclick = () => {
    const d = camera.position.distanceTo(controls.target);
    tweenCamera(new T.Vector3(0, controls.target.y, d), controls.target.clone());
  };
}

async function loadVrmFile(file) {
  try {
    if (!/\.vrm$/i.test(file.name)) throw new Error('.vrm ファイルを選んでください');
    if (file.size > 120 * 1024 * 1024) throw new Error('120MB以内の .vrm を選んでください');
    const head = new DataView(await file.slice(0, 12).arrayBuffer());
    if (head.getUint32(0, true) !== 0x46546c67) throw new Error('VRM（glTF binary）形式ではありません');
    setStatus('VRM を読み込み中…');
    const url = URL.createObjectURL(file);
    try { await setModel(url, file.name); } finally { URL.revokeObjectURL(url); }
  } catch (e) {
    setStatus('VRM の読み込みに失敗しました: ' + e.message, true);
  }
}

/* ---------- カメラ ---------- */
const CAMERA_PRESETS = {
  full: { pos: [0, 0.56, 2.35], target: [0, 0.50, 0] },
  bust: { pos: [0.12, 0.80, 1.02], target: [0, 0.74, 0] },
  face: { pos: [0.03, 0.88, 0.52], target: [0, 0.85, 0] },
};
function tweenCamera(pos, target) {
  camTween = {
    fromPos: camera.position.clone(), toPos: pos,
    fromTarget: controls.target.clone(), toTarget: target,
    start: performance.now(), dur: 650,
  };
}
function setCamera(name) {
  const p = CAMERA_PRESETS[name];
  if (!p) return;
  document.querySelectorAll('[data-camera]').forEach((b) =>
    b.setAttribute('aria-pressed', String(b.dataset.camera === name)));
  tweenCamera(new T.Vector3(...p.pos), new T.Vector3(...p.target));
}

/* ---------- ランダム生成 ---------- */
function randomBodyPose() {
  const p = { ...DEFAULT_POSE };
  p.headYaw = rand(-26, 26);
  p.headPitch = rand(-6, 13);
  p.headRoll = rand(-10, 10);
  p.chestTwist = rand(-17, 17);
  p.chestPitch = rand(-3, 9);
  p.hipShift = rand(-0.65, 0.65);
  for (const s of ['r', 'l']) {
    p[s + 'ArmRaise'] = rand(6, 62);
    p[s + 'ArmForward'] = rand(0, 55);
    p[s + 'Elbow'] = rand(10, 68);
  }
  // ときどき片腕を高く上げる（上限130°の内側）
  if (Math.random() < 0.22) {
    const s = Math.random() < 0.5 ? 'r' : 'l';
    p[s + 'ArmRaise'] = rand(92, 122);
    p[s + 'Elbow'] = rand(35, 78);
  }
  // 顔は体のひねりと逆に少し戻して、視線が残るようにする
  p.headYaw = clamp(p.headYaw - p.chestTwist * 0.45, -38, 38);
  return clampPose(p);
}

/* ---------- メインループ ---------- */
function loop() {
  const dt = Math.min(clock.getDelta(), 0.05);
  const t = clock.elapsedTime;

  if (state.randomBody && t >= state.nextRandomBody) {
    state.target = randomBodyPose();
    state.anim = null;
    syncSliders();
    state.nextRandomBody = t + rand(2.4, 4.2);
  }
  // 目標ポーズへ滑らかに補間（Lerp）
  const k = 1 - Math.exp(-dt * 3.2);
  for (const key in state.pose) state.pose[key] = lerp(state.pose[key], state.target[key], k);
  clampPose(state.pose);
  applyPose(state.pose, t);

  // 表情: 瞬き・ランダム切替・口パク
  if ((state.autoBlink || state.randomFace) && t >= state.nextBlink) {
    state.blinkUntil = t + 0.16;
    state.nextBlink = t + rand(2, 5);
  }
  if (state.randomFace) {
    if (t >= state.nextRandomFace) {
      const ids = face.expressions.map((e) => e.id);
      if (ids.length) {
        // 通常を多めに、それ以外をときどき
        const id = Math.random() < 0.45 && ids.includes('normal')
          ? 'normal' : ids[Math.floor(Math.random() * ids.length)];
        setExpression(id, false);
      }
      state.nextRandomFace = t + rand(3, 7);
    }
    if (t >= state.nextTalk) {
      state.talkUntil = t + rand(1.2, 2.6);
      state.nextTalk = state.talkUntil + rand(2.5, 6);
    }
  }
  face.update(t);

  if (camTween) {
    const u = clamp((performance.now() - camTween.start) / camTween.dur, 0, 1);
    const e = u * u * (3 - 2 * u);
    camera.position.lerpVectors(camTween.fromPos, camTween.toPos, e);
    controls.target.lerpVectors(camTween.fromTarget, camTween.toTarget, e);
    if (u >= 1) camTween = null;
  }
  controls.update();
  renderer.render(scene, camera);
}

/* ---------- 検証用フック（スクリーンショット確認用） ---------- */
function exposeQA() {
  window.__pawnQA = {
    ready: () => !!rig,
    state: () => ({
      pose: { ...state.pose }, target: { ...state.target },
      expression: state.expression, anim: state.anim && state.anim.type,
      height: rig && rig.height,
      head: rig && rig.bones.head.getWorldPosition(new T.Vector3()).toArray(),
      hands: rig && rig.arms.map((f) => f.c.getWorldPosition(new T.Vector3()).toArray()),
      elbows: rig && rig.arms.map((f) => f.b.getWorldPosition(new T.Vector3()).toArray()),
      shoulders: rig && rig.arms.map((f) => f.a.getWorldPosition(new T.Vector3()).toArray()),
      ankles: rig && rig.legs.map((f) => f.c.getWorldPosition(new T.Vector3()).toArray()),
      faceVisible: face.group.visible,
      facePos: face.group.position.toArray(),
    }),
    setPose: (patch, anim) => { setTargetPose(patch, anim); state.pose = { ...state.target }; },
    preset: (i) => { const [label, patch, anim] = PRESETS[i]; setTargetPose(patch, anim); return label; },
    expression: (id) => setExpression(id, false),
    camera: (name) => setCamera(name),
    snapCamera: (name) => {
      const p = CAMERA_PRESETS[name];
      camera.position.set(...p.pos); controls.target.set(...p.target); camTween = null;
    },
    setFaceAdjust: (patch) => Object.assign(state.faceAdjust, patch),
    blink: () => { state.blinkUntil = clock.elapsedTime + 10; },
    talk: () => { state.talkUntil = clock.elapsedTime + 10; },
  };
}
