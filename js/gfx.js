import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// Beeldkwaliteit, gedeeld door alle oefeningen:
//  - reliëf (normal maps) en ruis voor de getekende texturen,
//  - spiegeling van de ruimte zelf (één opname van de scène als omgevingskaart),
//  - de beeldketen: omgevingsschaduw (AO), gloed rond lampen, onscherpe achtergrond bij de keuze.
// De beeldketen draait alleen op een gewone computer; op telefoon/tablet, in VR en op een
// apparaat dat het niet bijhoudt tekent js/sim.js de scène rechtstreeks.

// ------------------------------------------------------------------
// Kleurverloop van licht naar scherm
// ------------------------------------------------------------------
// AgX met iets meer contrast en kleur. Fel licht op huid verkleurt niet naar oranje of geel (zoals bij
// ACES), en wit loopt zacht uit. Staat in de shader van three zelf (THREE.CustomToneMapping), zodat het
// met en zonder beeldketen, en in VR, hetzelfde oogt.
THREE.ShaderChunk.tonemapping_pars_fragment = THREE.ShaderChunk.tonemapping_pars_fragment.replace(
  'vec3 CustomToneMapping( vec3 color ) { return color; }',
  `vec3 CustomToneMapping( vec3 color ) {
	vec3 c = pow( saturate( AgXToneMapping( color ) ), vec3( 1.0 / 2.2 ) );
	c = mix( c, c * c * ( 3.0 - 2.0 * c ), 0.5 );
	c = mix( vec3( dot( c, vec3( 0.2126, 0.7152, 0.0722 ) ) ), c, 1.22 );
	return pow( saturate( c ), vec3( 2.2 ) );
}`,
);

// ------------------------------------------------------------------
// Minder tekenopdrachten
// ------------------------------------------------------------------
// Voegt de vaste, ondoorzichtige onderdelen onder `root` samen per materiaal. `keep`: onderdelen (met
// alles eronder) die los blijven omdat ze bewegen of later nog veranderen.
export function mergeStatic(root, keep = []) {
  root.updateMatrixWorld(true);
  const inv = root.matrixWorld.clone().invert();
  const groups = new Map();
  const walk = (n) => {
    if (keep.includes(n)) return;
    if (n.isMesh && !n.isInstancedMesh && !n.isSkinnedMesh && !Array.isArray(n.material) && !n.material.transparent && !n.children.length) {
      const key = `${n.material.uuid}|${n.castShadow}|${n.receiveShadow}|${n.renderOrder}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(n);
    }
    n.children.forEach(walk);
  };
  walk(root);
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const geos = list.map((n) => {
      const g = n.geometry.index ? n.geometry.toNonIndexed() : n.geometry.clone();
      for (const name of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].includes(name)) g.deleteAttribute(name);
      g.clearGroups();
      return g.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, n.matrixWorld));
    });
    const m = new THREE.Mesh(mergeGeometries(geos), list[0].material);
    m.castShadow = list[0].castShadow;
    m.receiveShadow = list[0].receiveShadow;
    m.renderOrder = list[0].renderOrder;
    list.forEach((n) => n.removeFromParent());
    root.add(m);
  }
}

// ------------------------------------------------------------------
// Texturen
// ------------------------------------------------------------------

// Naadloos herhaalbare ruis (0…1) met `oct` lagen; `cells` = aantal cellen van de grofste laag.
export function tileNoise(size, cells, oct, rnd) {
  const out = new Float32Array(size * size);
  let amp = 1;
  let sum = 0;
  for (let o = 0; o < oct; o++, cells *= 2, amp *= 0.5) {
    const grid = Float32Array.from({ length: cells * cells }, () => rnd());
    sum += amp;
    for (let y = 0; y < size; y++) {
      const fy = (y / size) * cells;
      const y0 = Math.floor(fy);
      const ty = fy - y0;
      const sy = ty * ty * (3 - 2 * ty);
      const r0 = y0 * cells;
      const r1 = ((y0 + 1) % cells) * cells;
      for (let x = 0; x < size; x++) {
        const fx = (x / size) * cells;
        const x0 = Math.floor(fx);
        const x1 = (x0 + 1) % cells;
        const tx = fx - x0;
        const sx = tx * tx * (3 - 2 * tx);
        const a = grid[r0 + x0] + (grid[r0 + x1] - grid[r0 + x0]) * sx;
        const b = grid[r1 + x0] + (grid[r1 + x1] - grid[r1 + x0]) * sx;
        out[y * size + x] += (a + (b - a) * sy) * amp;
      }
    }
  }
  for (let i = 0; i < out.length; i++) out[i] /= sum;
  return out;
}

// Grijswaarden-textuur (bijvoorbeeld ruwheid) uit een functie (i, x, y) → 0…1.
export function dataTexture(size, fn) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  const img = g.createImageData(size, size);
  for (let i = 0; i < size * size; i++) {
    const v = Math.max(0, Math.min(255, fn(i, i % size, Math.floor(i / size)) * 255));
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v;
    img.data[i * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

// Normal map uit een hoogtetekening (wit = hoog, zwart = diep). De randen lopen naadloos door.
export function relief(w, h, draw, strength = 2) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  draw(g, w, h);
  const src = g.getImageData(0, 0, w, h).data;
  const img = g.createImageData(w, h);
  const H = (x, y) => src[(((y + h) % h) * w + ((x + w) % w)) * 4] / 255;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (H(x - 1, y) - H(x + 1, y)) * strength;
      const dy = (H(x, y + 1) - H(x, y - 1)) * strength;
      const l = 1 / Math.hypot(dx, dy, 1);
      const i = (y * w + x) * 4;
      img.data[i] = (dx * l * 0.5 + 0.5) * 255;
      img.data[i + 1] = (dy * l * 0.5 + 0.5) * 255;
      img.data[i + 2] = (l * 0.5 + 0.5) * 255;
      img.data[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}

// ------------------------------------------------------------------
// Spiegeling van de ruimte
// ------------------------------------------------------------------

// Eén opname van de scène vanaf `pos`, als omgevingskaart voor alle materialen. `hide`: wat er
// niet in mag staan (mensen, heftrucks: die bewegen).
export function captureEnvironment(renderer, scene, pos, hide = []) {
  const hidden = [];
  const off = (n) => {
    if (n.visible) {
      n.visible = false;
      hidden.push(n);
    }
  };
  hide.forEach(off);
  scene.traverse((n) => (n.isSkinnedMesh || n.isPoints || n.userData.forklift) && off(n));
  const pmrem = new THREE.PMREMGenerator(renderer);
  // De opname gebeurt altijd vanuit de oorsprong: schuif de scène er even omheen.
  const old = scene.position.clone();
  scene.position.copy(pos).negate();
  scene.updateMatrixWorld(true);
  const rt = pmrem.fromScene(scene, 0, 0.1, 80);
  scene.position.copy(old);
  scene.updateMatrixWorld(true);
  pmrem.dispose();
  hidden.forEach((n) => (n.visible = true));
  return rt.texture;
}

// Materiaal (de vloer) dat de ruimte op de juiste plek spiegelt: de kijkstraal wordt eerst met de
// wanden van de ruimte gesneden. Zonder dit schuiven de lampen in de vloer met je mee.
export function roomReflection(mat, { pos, min, max }) {
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uProbe = { value: pos };
    sh.uniforms.uRoomMin = { value: min };
    sh.uniforms.uRoomMax = { value: max };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vRoomPos;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvRoomPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    const chunk = THREE.ShaderChunk.envmap_physical_pars_fragment.replace(
      'vec4 envMapColor = textureCubeUV( envMap, reflectVec, roughness );',
      `vec3 tA = (uRoomMax - vRoomPos) / reflectVec;
			vec3 tB = (uRoomMin - vRoomPos) / reflectVec;
			vec3 tM = max(tA, tB);
			reflectVec = normalize(vRoomPos + reflectVec * min(min(tM.x, tM.y), tM.z) - uProbe);
			vec4 envMapColor = textureCubeUV( envMap, reflectVec, roughness );`,
    );
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vRoomPos;\nuniform vec3 uProbe;\nuniform vec3 uRoomMin;\nuniform vec3 uRoomMax;')
      .replace('#include <envmap_physical_pars_fragment>', chunk);
  };
  mat.customProgramCacheKey = () => 'roomReflection';
  return mat;
}

// ------------------------------------------------------------------
// Beeldketen
// ------------------------------------------------------------------
const VERT = 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';

const AO_FRAG = `
varying vec2 vUv;
uniform sampler2D tDepth;
uniform mat4 uProj;
uniform mat4 uInv;
uniform vec2 uTexel;
uniform float uRadius;
vec3 viewPos(vec2 uv){
  vec4 p = uInv * vec4(vec3(uv, texture2D(tDepth, uv).r) * 2.0 - 1.0, 1.0);
  return p.xyz / p.w;
}
void main(){
  vec3 p = viewPos(vUv);
  float dist = -p.z;
  if (dist > 45.0) { gl_FragColor = vec4(1.0, dist, 0.0, 1.0); return; }
  // Vlakrichting uit de diepte: per as de buur aan dezelfde kant van een rand.
  vec3 r = viewPos(vUv + vec2(uTexel.x, 0.0)) - p, l = p - viewPos(vUv - vec2(uTexel.x, 0.0));
  vec3 t = viewPos(vUv + vec2(0.0, uTexel.y)) - p, b = p - viewPos(vUv - vec2(0.0, uTexel.y));
  vec3 n = normalize(cross(abs(r.z) < abs(l.z) ? r : l, abs(t.z) < abs(b.z) ? t : b));
  float phi = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) * 6.2831853;
  // Straal in de ruimte, vertaald naar het scherm (dichtbij begrensd, anders worden het strepen).
  float rs = min(uRadius * uProj[1][1] * 0.5 / dist, 0.16);
  float aspect = uTexel.x / uTexel.y;
  float occ = 0.0;
  const int N = 14;
  for (int i = 0; i < N; i++) {
    float k = (float(i) + 0.5) / float(N);
    float a = phi + k * 6.2831853 * 5.0;
    vec3 v = viewPos(vUv + vec2(cos(a) * aspect, sin(a)) * k * rs) - p;
    float vv = dot(v, v);
    float f = max(uRadius * uRadius - vv, 0.0) / (uRadius * uRadius);
    occ += f * max(dot(v, n) - 0.012 - 0.002 * dist, 0.0) / (sqrt(vv) + 0.01);
  }
  float ao = clamp(1.0 - occ * 2.1 / float(N), 0.0, 1.0);
  gl_FragColor = vec4(mix(ao, 1.0, smoothstep(25.0, 45.0, dist)), dist, 0.0, 1.0);
}`;

// Ruis wegpoetsen, zonder over randen heen te vegen.
const BLUR_FRAG = `
varying vec2 vUv;
uniform sampler2D tAO;
uniform vec2 uDir;
void main(){
  vec2 c = texture2D(tAO, vUv).rg;
  float s = c.r, w = 1.0;
  for (int i = -4; i <= 4; i++) {
    if (i == 0) continue;
    vec2 q = texture2D(tAO, vUv + uDir * float(i)).rg;
    float k = exp(-float(i * i) * 0.09) * max(0.0, 1.0 - abs(q.g - c.g) * 14.0 / (1.0 + c.g * 0.6));
    s += q.r * k; w += k;
  }
  gl_FragColor = vec4(s / w, c.g, 0.0, 1.0);
}`;

const DOWN_FRAG = `
varying vec2 vUv;
uniform sampler2D tSrc;
uniform vec2 uTexel;
uniform float uFirst;
vec3 tap(vec2 o){
  vec3 c = min(texture2D(tSrc, vUv + o * uTexel).rgb, vec3(12.0));
  // Alleen wat feller is dan wit gaat gloeien.
  float l = max(c.r, max(c.g, c.b));
  return uFirst > 0.5 ? c * smoothstep(1.4, 3.6, l) : c;
}
void main(){
  vec3 c = tap(vec2(0.0)) * 4.0 + tap(vec2(-1.0, -1.0)) + tap(vec2(1.0, -1.0)) + tap(vec2(-1.0, 1.0)) + tap(vec2(1.0, 1.0));
  gl_FragColor = vec4(c / 8.0, 1.0);
}`;

const UP_FRAG = `
varying vec2 vUv;
uniform sampler2D tSrc;
uniform sampler2D tBase;
uniform vec2 uTexel;
void main(){
  vec3 c = vec3(0.0);
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    float w = (2.0 - abs(float(x))) * (2.0 - abs(float(y))) / 16.0;
    c += texture2D(tSrc, vUv + vec2(float(x), float(y)) * uTexel).rgb * w;
  }
  gl_FragColor = vec4(texture2D(tBase, vUv).rgb + c * 0.85, 1.0);
}`;

const FINAL_FRAG = `
varying vec2 vUv;
uniform sampler2D tColor;
uniform sampler2D tAO;
uniform sampler2D tBloom;
uniform sampler2D tDepth;
uniform mat4 uInv;
uniform vec2 uTexel;
uniform float uBloom;
uniform float uFocus;
float distAt(vec2 uv){
  vec4 p = uInv * vec4(vec3(uv, texture2D(tDepth, uv).r) * 2.0 - 1.0, 1.0);
  return -p.z / p.w;
}
vec3 sceneAt(vec2 uv){
  vec3 c = texture2D(tColor, uv).rgb;
  // Lampen en andere lichtbronnen krijgen geen schaduw; schaduw iets warm, niet zwart.
  float ao = mix(texture2D(tAO, uv).r, 1.0, smoothstep(0.9, 2.0, max(c.r, max(c.g, c.b))));
  return c * mix(vec3(0.16, 0.14, 0.13), vec3(1.0), ao);
}
void main(){
  vec3 c = sceneAt(vUv);
  if (uFocus > 0.01) {
    // Onscherpe achtergrond: wie vooraan staat blijft scherp en lekt niet uit over de achtergrond.
    float coc = smoothstep(3.4, 9.0, distAt(vUv)) * uFocus;
    if (coc > 0.02) {
      float w = 1.0;
      float phi = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) * 6.2831853;
      for (int i = 0; i < 20; i++) {
        float k = sqrt((float(i) + 0.5) / 20.0);
        float a = phi + float(i) * 2.39996;
        vec2 uv = vUv + vec2(cos(a) * uTexel.x / uTexel.y, sin(a)) * k * coc * 0.0065;
        float s = smoothstep(3.2, 4.4, distAt(uv));
        c += min(sceneAt(uv), vec3(6.0)) * s;
        w += s;
      }
      c /= w;
    }
  }
  c += texture2D(tBloom, vUv).rgb * uBloom;
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  // Nauwelijks zichtbare korrel: voorkomt strepen in egale wanden.
  gl_FragColor.rgb += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 220.0;
  #include <colorspace_fragment>
}`;

const BLOOM_LEVELS = 5;

export class Post {
  constructor(renderer, scene, camera) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.focus = 0; // 0…1: onscherpe achtergrond
    this.size = new THREE.Vector2();
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
    this.quad.frustumCulled = false;
    this.cam = new THREE.Camera();
    const mat = (fragmentShader, uniforms, extra = {}) =>
      new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader, uniforms, depthTest: false, depthWrite: false, toneMapped: false, ...extra });
    const u = (value = null) => ({ value });
    this.mAO = mat(AO_FRAG, { tDepth: u(), uProj: u(), uInv: u(), uTexel: u(new THREE.Vector2()), uRadius: u(0.55) });
    this.mBlur = mat(BLUR_FRAG, { tAO: u(), uDir: u(new THREE.Vector2()) });
    this.mDown = mat(DOWN_FRAG, { tSrc: u(), uTexel: u(new THREE.Vector2()), uFirst: u(0) });
    this.mUp = mat(UP_FRAG, { tSrc: u(), tBase: u(), uTexel: u(new THREE.Vector2()) });
    this.mFinal = mat(
      FINAL_FRAG,
      { tColor: u(), tAO: u(), tBloom: u(), tDepth: u(), uInv: u(), uTexel: u(new THREE.Vector2()), uBloom: u(0.1), uFocus: u(0) },
      { toneMapped: true },
    );
  }

  static supported(renderer) {
    return renderer.capabilities.isWebGL2 && renderer.extensions.has('EXT_color_buffer_float');
  }

  resize(w, h) {
    this.free();
    this.size.set(w, h);
    const rt = (rw, rh, extra = {}) =>
      new THREE.WebGLRenderTarget(Math.max(1, rw), Math.max(1, rh), { type: THREE.HalfFloatType, depthBuffer: false, ...extra });
    this.main = rt(w, h, { depthBuffer: true, samples: 4, depthTexture: new THREE.DepthTexture(w, h, THREE.UnsignedIntType) });
    const hw = Math.ceil(w / 2);
    const hh = Math.ceil(h / 2);
    this.ao = [rt(hw, hh), rt(hw, hh)];
    this.down = [];
    this.up = [];
    for (let i = 1; i <= BLOOM_LEVELS; i++) {
      this.down.push(rt(w >> i, h >> i));
      if (i < BLOOM_LEVELS) this.up.push(rt(w >> i, h >> i));
    }
  }

  // Al het videogeheugen van de keten vrijgeven (ook als de keten wordt uitgezet).
  free() {
    if (!this.main) return;
    this.main.depthTexture.dispose();
    for (const t of [this.main, ...this.ao, ...this.down, ...this.up]) t.dispose();
    this.main = null;
  }

  pass(mat, target) {
    this.quad.material = mat;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.quad, this.cam);
  }

  render() {
    const { renderer: r, camera, mAO, mBlur, mDown, mUp, mFinal } = this;
    const s = r.getDrawingBufferSize(new THREE.Vector2());
    if (!this.main || !s.equals(this.size)) this.resize(s.x, s.y);
    r.setRenderTarget(this.main);
    r.render(this.scene, camera);
    // De schermvullende stappen hebben geen schaduwkaarten nodig.
    const auto = r.shadowMap.autoUpdate;
    r.shadowMap.autoUpdate = false;

    const depth = this.main.depthTexture;
    const [a, b] = this.ao;
    mAO.uniforms.tDepth.value = depth;
    mAO.uniforms.uProj.value = camera.projectionMatrix;
    mAO.uniforms.uInv.value = camera.projectionMatrixInverse;
    mAO.uniforms.uTexel.value.set(1 / a.width, 1 / a.height);
    this.pass(mAO, a);
    mBlur.uniforms.tAO.value = a.texture;
    mBlur.uniforms.uDir.value.set(1 / a.width, 0);
    this.pass(mBlur, b);
    mBlur.uniforms.tAO.value = b.texture;
    mBlur.uniforms.uDir.value.set(0, 1 / a.height);
    this.pass(mBlur, a);

    let src = this.main;
    this.down.forEach((t, i) => {
      mDown.uniforms.tSrc.value = src.texture;
      mDown.uniforms.uTexel.value.set(1 / src.width, 1 / src.height);
      mDown.uniforms.uFirst.value = i ? 0 : 1;
      this.pass(mDown, t);
      src = t;
    });
    for (let i = this.up.length - 1; i >= 0; i--) {
      mUp.uniforms.tSrc.value = src.texture;
      mUp.uniforms.tBase.value = this.down[i].texture;
      mUp.uniforms.uTexel.value.set(1 / src.width, 1 / src.height);
      this.pass(mUp, this.up[i]);
      src = this.up[i];
    }

    const f = mFinal.uniforms;
    f.tColor.value = this.main.texture;
    f.tAO.value = a.texture;
    f.tBloom.value = src.texture;
    f.tDepth.value = depth;
    f.uInv.value = camera.projectionMatrixInverse;
    f.uTexel.value.set(1 / s.x, 1 / s.y);
    f.uFocus.value = this.focus;
    this.pass(mFinal, null);
    r.shadowMap.autoUpdate = auto;
  }
}
