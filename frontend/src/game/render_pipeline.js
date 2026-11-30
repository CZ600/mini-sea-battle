import * as THREE from 'three';
import { SUN_DIR, CLOUD_BASE_GLSL, CLOUD_HEIGHT, updateSceneFog } from './atmosphere.js';
import { getGraphicsQuality, subscribeGraphicsQuality, GRAPHICS_TIER } from './graphics_settings.js';
import { updateSceneVisuals, POINT_SCALE } from './scene_sync.js';
import { FXAAShader } from 'three/addons/shaders/FXAAShader.js';

// 渲染管线。
//
// 引擎只认一个接口：renderer.render(scene, camera)。这个类就是那个
// renderer —— scene.js 的 createRenderer() 把真正的 WebGLRenderer 包在这里，
// 三个引擎（单机 / 组队 / 联机）一行都不用改。每帧依次做：
//
//   0. 场景视觉同步（舰船浮态、倒影排除表）
//   1. 太阳阴影相机跟随玩家舰船，并按纹素对齐（阴影不随镜头爬动）
//   2. 海面平面倒影：镜像相机 + 斜截近裁面，画到一张降分辨率的 HDR 贴图
//   3. 主画面画进 HDR 目标（半浮点 + 多重采样）
//   4. 辉光：软阈值提取 + 三级降采样模糊
//   5. 合成：ACES 色调映射 + 暗角 + 抖动（抑制天空渐变的色带）
//   6. 云影贴图：把云层密度俯视画成一张小图，海面与所有受光材质共用
//
// 画质分三档（见 graphics_settings.js），"自动"模式下实测帧时间持续偏高
// 就沿阶梯逐级降档。低档直接出画，跳过 2~5。

export const QUALITY_PRESETS = Object.freeze({
  high: { msaa: 4, fxaa: false, reflection: 0.5, shadowMapSize: 2048, bloom: true, hdr: true },
  medium: { msaa: 0, fxaa: true, reflection: 0.35, shadowMapSize: 1536, bloom: true, hdr: true },
  low: { msaa: 0, fxaa: false, reflection: 0, shadowMapSize: 1024, bloom: false, hdr: false },
});

// 自动模式的降档阶梯：先降渲染分辨率，再降档位。
export const AUTO_LADDER = Object.freeze([
  { tier: 'high', scale: 1.0 },
  { tier: 'high', scale: 0.8 },
  { tier: 'medium', scale: 1.0 },
  { tier: 'medium', scale: 0.78 },
  { tier: 'low', scale: 1.0 },
]);

// 云影贴图覆盖的世界范围（米）：正方形，跟随相机。
export const CLOUD_SHADOW_SIZE = 8000;
const CLOUD_SHADOW_RES = 256;

// 云影贴图的共享 uniform：海面着色器和所有受光材质（scene.js 的
// applyEnvironmentShading）都引用这同一个对象，渲染管线每帧更新。
// 阳光斜穿云层：海面 P 处的影子来自云层平面上的 P + uSunOffset；反过来说，
// 贴图上位置 W 存的是云层上 W + uSunOffset 处的云量 —— 海面算云的倒影时
// 查同一张贴图要减回去。
export const CLOUD_SHADOW_UNIFORMS = {
  tCloudShadow: { value: null },
  uCloudCenter: { value: new THREE.Vector2() },
  uCloudSize: { value: CLOUD_SHADOW_SIZE },
  uSunOffset: { value: new THREE.Vector2(SUN_DIR.x / SUN_DIR.y * CLOUD_HEIGHT, SUN_DIR.z / SUN_DIR.y * CLOUD_HEIGHT) },
};

// ── 平面倒影的临时量（与 three.js Reflector 同一套数学）──────────────────
const _reflectorPlane = new THREE.Plane();
const _normal = new THREE.Vector3(0, 1, 0);
const _reflectorWorldPos = new THREE.Vector3();
const _cameraWorldPos = new THREE.Vector3();
const _rotationMatrix = new THREE.Matrix4();
const _lookAtPos = new THREE.Vector3();
const _clipPlane = new THREE.Vector4();
const _q = new THREE.Vector4();
const _view = new THREE.Vector3();
const _target = new THREE.Vector3();
const BIAS_MATRIX = new THREE.Matrix4().set(
  0.5, 0, 0, 0.5,
  0, 0.5, 0, 0.5,
  0, 0, 0.5, 0.5,
  0, 0, 0, 1,
);

// 太阳方向的固定基：阴影相机在光空间里按纹素对齐用。
const LIGHT_RIGHT = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), SUN_DIR).normalize();
const LIGHT_UP = new THREE.Vector3().crossVectors(SUN_DIR, LIGHT_RIGHT).normalize();

const _v2 = new THREE.Vector2();
const _v3 = new THREE.Vector3();
const _clearColor = new THREE.Color();

function makeTarget(w, h, { type = THREE.HalfFloatType, depth = false, samples = 0 } = {}) {
  const rt = new THREE.WebGLRenderTarget(w, h, {
    type,
    format: THREE.RGBAFormat,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: depth,
    stencilBuffer: false,
    samples,
  });
  rt.texture.generateMipmaps = false;
  return rt;
}

const QUAD_VERTEX = /* glsl */`
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const DOWNSAMPLE_FRAGMENT = /* glsl */`
  uniform sampler2D tSrc;
  uniform vec2 uTexel;
  varying vec2 vUv;
  void main() {
    // 4 个双线性采样点各覆盖 2×2 像素，合计是 4×4 的盒式降采样。
    vec3 c = texture2D(tSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
    c += texture2D(tSrc, vUv + uTexel * vec2( 1.0, -1.0)).rgb;
    c += texture2D(tSrc, vUv + uTexel * vec2(-1.0,  1.0)).rgb;
    c += texture2D(tSrc, vUv + uTexel * vec2( 1.0,  1.0)).rgb;
    gl_FragColor = vec4(c * 0.25, 1.0);
  }
`;

const PREFILTER_FRAGMENT = /* glsl */`
  uniform sampler2D tSrc;
  uniform vec2 uTexel;
  uniform float uThreshold;
  uniform float uKnee;
  varying vec2 vUv;
  void main() {
    vec3 c = texture2D(tSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
    c += texture2D(tSrc, vUv + uTexel * vec2( 1.0, -1.0)).rgb;
    c += texture2D(tSrc, vUv + uTexel * vec2(-1.0,  1.0)).rgb;
    c += texture2D(tSrc, vUv + uTexel * vec2( 1.0,  1.0)).rgb;
    c *= 0.25;
    // 软阈值：只让 HDR 的高光（太阳耀斑、日面、炮口焰）溢出到辉光里。
    float br = max(c.r, max(c.g, c.b));
    float soft = clamp(br - uThreshold + uKnee, 0.0, 2.0 * uKnee);
    soft = soft * soft / (4.0 * uKnee + 1e-4);
    float contrib = max(soft, br - uThreshold) / max(br, 1e-4);
    gl_FragColor = vec4(c * contrib, 1.0);
  }
`;

const BLUR_FRAGMENT = /* glsl */`
  uniform sampler2D tSrc;
  uniform vec2 uDir;
  varying vec2 vUv;
  void main() {
    vec3 sum = texture2D(tSrc, vUv).rgb * 0.2270270270;
    sum += (texture2D(tSrc, vUv + uDir * 1.3846153846).rgb
          + texture2D(tSrc, vUv - uDir * 1.3846153846).rgb) * 0.3162162162;
    sum += (texture2D(tSrc, vUv + uDir * 3.2307692308).rgb
          + texture2D(tSrc, vUv - uDir * 3.2307692308).rgb) * 0.0702702703;
    gl_FragColor = vec4(sum, 1.0);
  }
`;

const COMPOSITE_FRAGMENT = /* glsl */`
  uniform sampler2D tScene;
  uniform sampler2D tBloom0;
  uniform sampler2D tBloom1;
  uniform sampler2D tBloom2;
  uniform float uBloom;
  uniform float uVignette;
  varying vec2 vUv;
  void main() {
    vec3 c = texture2D(tScene, vUv).rgb;
    vec3 bloom = texture2D(tBloom0, vUv).rgb * 0.55
               + texture2D(tBloom1, vUv).rgb * 0.35
               + texture2D(tBloom2, vUv).rgb * 0.30;
    c += bloom * uBloom;
    // 轻微暗角：把视线收到画面中央，边缘只压暗一点点。
    vec2 d = vUv - 0.5;
    c *= 1.0 - uVignette * dot(d, d) * 1.6;
    gl_FragColor = vec4(c, 1.0);
    #include <tonemapping_fragment>
    // 这里自己做 sRGB 编码（不用 colorspace_fragment）：走 FXAA 的中档要先画进
    // 一张中间贴图，three 对非屏幕目标不做色彩空间转换，而 FXAA 需要在
    // 感知空间（sRGB）上比较亮度。
    gl_FragColor.rgb = mix(gl_FragColor.rgb * 12.92,
                           1.055 * pow(gl_FragColor.rgb, vec3(1.0 / 2.4)) - 0.055,
                           step(vec3(0.0031308), gl_FragColor.rgb));
    // 抖动：天空渐变在 8bit 输出上的色带被打散成细噪点。
    float n = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
    gl_FragColor.rgb += (n - 0.5) / 255.0;
  }
`;

const CLOUD_SHADOW_FRAGMENT = /* glsl */`
  uniform float time;
  uniform vec2 uCenter;
  uniform float uSize;
  uniform vec2 uSunOffset;
  varying vec2 vUv;
  ${CLOUD_BASE_GLSL}
  void main() {
    vec2 world = uCenter + (vUv - 0.5) * uSize;
    // 阳光斜穿云层：海面 P 处的影子来自云层平面上的 P + sunDir.xz/sunDir.y × H。
    float m = cloudBase(world + uSunOffset, time);
    float cover = smoothstep(0.49, 0.69, m);
    float vis = 1.0 - cover * 0.78;
    gl_FragColor = vec4(vis, vis, vis, 1.0);
  }
`;

export class RenderPipeline {
  constructor(renderer) {
    this._r = renderer;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // 每帧只更新一次阴影贴图：倒影 pass 与主 pass 共用同一张。
    renderer.shadowMap.autoUpdate = false;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;

    this._quadScene = new THREE.Scene();
    this._quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this._quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
    this._quad.frustumCulled = false;
    this._quadScene.add(this._quad);

    this._downMat = new THREE.ShaderMaterial({
      uniforms: { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() } },
      vertexShader: QUAD_VERTEX, fragmentShader: DOWNSAMPLE_FRAGMENT, depthTest: false, depthWrite: false,
    });
    this._prefilterMat = new THREE.ShaderMaterial({
      uniforms: {
        tSrc: { value: null }, uTexel: { value: new THREE.Vector2() },
        uThreshold: { value: 1.0 }, uKnee: { value: 0.6 },
      },
      vertexShader: QUAD_VERTEX, fragmentShader: PREFILTER_FRAGMENT, depthTest: false, depthWrite: false,
    });
    this._blurMat = new THREE.ShaderMaterial({
      uniforms: { tSrc: { value: null }, uDir: { value: new THREE.Vector2() } },
      vertexShader: QUAD_VERTEX, fragmentShader: BLUR_FRAGMENT, depthTest: false, depthWrite: false,
    });
    this._compositeMat = new THREE.ShaderMaterial({
      uniforms: {
        tScene: { value: null }, tBloom0: { value: null }, tBloom1: { value: null }, tBloom2: { value: null },
        uBloom: { value: 0.08 }, uVignette: { value: 0.22 },
      },
      vertexShader: QUAD_VERTEX, fragmentShader: COMPOSITE_FRAGMENT, depthTest: false, depthWrite: false,
    });
    this._fxaaMat = new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null }, resolution: { value: new THREE.Vector2(1 / 1024, 1 / 512) } },
      vertexShader: FXAAShader.vertexShader, fragmentShader: FXAAShader.fragmentShader,
      depthTest: false, depthWrite: false,
    });
    this._cloudShadowMat = new THREE.ShaderMaterial({
      uniforms: {
        time: { value: 0 },
        uCenter: CLOUD_SHADOW_UNIFORMS.uCloudCenter,
        uSize: { value: CLOUD_SHADOW_SIZE },
        uSunOffset: CLOUD_SHADOW_UNIFORMS.uSunOffset,
      },
      vertexShader: QUAD_VERTEX, fragmentShader: CLOUD_SHADOW_FRAGMENT, depthTest: false, depthWrite: false,
    });

    this._virtualCamera = new THREE.PerspectiveCamera();
    this._textureMatrix = new THREE.Matrix4();
    this._hidden = [];
    this._shadowTarget = null;
    this._shadowRadius = -1;

    this.stats = { tier: 'high', scale: 1, calls: 0, triangles: 0, frameMs: 0, avgFrameMs: 0 };
    this._mode = getGraphicsQuality();
    this._unsubscribe = subscribeGraphicsQuality((q) => {
      this._mode = q;
      this._applyQuality(true);
    });
    this._applyQuality(true);
  }

  // ── 对外接口（引擎只用 render / dispose）───────────────────────────────

  get domElement() { return this._r.domElement; }
  get info() { return this._r.info; }
  getContext() { return this._r.getContext(); }

  // 指定阴影跟随的对象：传一个返回玩家舰船 group 的函数（升级 / 重生后
  // group 会换，函数每次取最新的），或直接传 group。null = 按相机估计。
  setShadowTarget(target) {
    this._shadowTarget = target;
  }

  render(scene, camera) {
    const r = this._r;
    this._scene = scene;
    const now = performance.now();
    const dt = this._lastNow ? Math.min(0.25, (now - this._lastNow) / 1000) : 1 / 60;
    this._lastNow = now;
    this._adapt(dt);

    updateSceneVisuals(scene, camera, dt, now);
    camera.updateMatrixWorld();
    updateSceneFog(scene, camera);
    this._prepareScene(scene, camera);
    this._ensureTargets();
    // 点粒子（航行水花）的像素比例：随视野角（开镜时变窄）和实际渲染分辨率走
    POINT_SCALE.value = camera.projectionMatrix.elements[5] * this._h * 0.5;
    this._updateCloudShadow(scene, camera);

    const preset = QUALITY_PRESETS[this._tier];
    const water = scene.userData.water;
    let reflected = false;
    let shadowQueued = false;

    if (water) {
      // 渐变海面网格跟随相机：位置对齐到最细一格，近处的采样点才不会游动。
      const fine = water.userData.fineSize || 1;
      water.position.x = Math.round(camera.position.x / fine) * fine;
      water.position.z = Math.round(camera.position.z / fine) * fine;
    }

    if (preset.reflection > 0 && water && this._reflRT && this._updateReflectionCamera(camera)) {
      reflected = true;
      const domeU = scene.userData.skyDome?.material.uniforms;
      const prevDisk = domeU?.uSunDisk.value;
      if (domeU) { domeU.uSunDisk.value = 0; domeU.uReflPass.value = 1; }

      this._hide(scene.userData._overlayList, true);
      const waterVisible = water.visible;
      water.visible = false;

      // 倒影与主画面共用同一张阴影贴图：本帧的第一次场景渲染负责更新它。
      r.toneMapping = THREE.NoToneMapping;
      r.shadowMap.needsUpdate = true;
      shadowQueued = true;
      // 清屏的 alpha 必须是 0：海面着色器把 alpha 当作"这个像素有倒影内容"
      // 的遮罩，空白的区域改用解析天空。
      const background = scene.background;
      const prevAutoClear = r.autoClear;
      r.getClearColor(_clearColor);
      const prevClearAlpha = r.getClearAlpha();
      r.setRenderTarget(this._reflRT);
      scene.background = null;
      r.setClearColor(0x000000, 0);
      r.autoClear = false;
      r.clear(true, true, false);
      r.render(scene, this._virtualCamera);
      r.autoClear = prevAutoClear;
      r.setClearColor(_clearColor, prevClearAlpha);
      scene.background = background;

      water.visible = waterVisible;
      this._hide(scene.userData._overlayList, false);
      if (domeU) { domeU.uSunDisk.value = prevDisk; domeU.uReflPass.value = 0; }
    }

    // 海面着色器在主 pass 里按投影矩阵采样倒影贴图。
    if (water?.material?.uniforms) {
      const u = water.material.uniforms;
      if (u.uReflTex) u.uReflTex.value = reflected ? this._reflRT.texture : null;
      if (u.uReflTexel && this._reflRT) u.uReflTexel.value.set(1 / this._reflRT.width, 1 / this._reflRT.height);
      if (u.uReflMatrix) u.uReflMatrix.value.copy(this._textureMatrix);
      if (u.uHasReflection) u.uHasReflection.value = reflected ? 1 : 0;
    }

    if (!shadowQueued) r.shadowMap.needsUpdate = true;
    if (preset.hdr) {
      // 场景画进线性 HDR 目标（不做色调映射），合成时再统一映射。
      r.toneMapping = THREE.NoToneMapping;
      r.setRenderTarget(this._sceneRT);
      r.render(scene, camera);
      this._captureStats();
      this._bloom();
      r.toneMapping = THREE.ACESFilmicToneMapping;
      if (preset.fxaa) {
        this._draw(this._compositeMat, this._ldrRT);
        this._fxaaMat.uniforms.tDiffuse.value = this._ldrRT.texture;
        this._draw(this._fxaaMat, null);
      } else {
        this._draw(this._compositeMat, null);
      }
    } else {
      r.toneMapping = THREE.ACESFilmicToneMapping;
      r.setRenderTarget(null);
      r.render(scene, camera);
      this._captureStats();
    }
    this.stats.frameMs = performance.now() - now;
  }

  dispose() {
    this._unsubscribe();
    this._disposeTargets();
    for (const m of [this._downMat, this._prefilterMat, this._blurMat, this._compositeMat, this._fxaaMat, this._cloudShadowMat]) m.dispose();
    this._quad.geometry.dispose();
    const scene = this._scene;
    if (scene) {
      scene.environment = null;
      scene.userData._pipelineReady = false;
      scene.userData._envMap?.dispose();
      scene.userData._envMap = null;
    }
    this._r.dispose();
  }

  // ── 画质 ───────────────────────────────────────────────────────────────

  _applyQuality(reset) {
    if (this._mode === 'auto') {
      if (reset || this._ladderIndex === undefined) this._ladderIndex = 0;
    } else {
      this._ladderIndex = AUTO_LADDER.findIndex((s) => s.tier === this._mode);
    }
    const step = AUTO_LADDER[this._ladderIndex] || AUTO_LADDER[0];
    this._tier = step.tier;
    GRAPHICS_TIER.value = step.tier;
    this._scale = step.scale;
    this.stats.tier = this._tier;
    this.stats.scale = this._scale;
    this._qualityChangedAt = performance.now();
    this._frameAcc = 0;
    this._frameCount = 0;
    this._shadowRadius = -1;
    this._disposeTargets();
    if (this._sun) {
      const size = QUALITY_PRESETS[this._tier].shadowMapSize;
      this._sun.shadow.mapSize.set(size, size);
      if (this._sun.shadow.map) {
        this._sun.shadow.map.dispose();
        this._sun.shadow.map = null;
      }
    }
  }

  _adapt(dt) {
    if (this._mode !== 'auto') return;
    // 预热期（着色器编译、贴图上传）与卡顿尖峰不参与统计。
    if (performance.now() - this._qualityChangedAt < 3000 || dt > 0.25) return;
    this._frameAcc += dt;
    this._frameCount++;
    if (this._frameCount < 45) return;
    const avgMs = (this._frameAcc / this._frameCount) * 1000;
    this._frameAcc = 0;
    this._frameCount = 0;
    this.stats.avgFrameMs = avgMs;
    // 45 帧的平均帧时间持续高于 ~45fps 的水平才降档。
    if (avgMs > 21 && this._ladderIndex < AUTO_LADDER.length - 1) {
      this._ladderIndex++;
      this._applyQuality(false);
    }
  }

  // ── 渲染目标 ───────────────────────────────────────────────────────────

  _maxSamples(want) {
    try {
      const gl = this._r.getContext();
      if (!gl || !gl.getInternalformatParameter) return 0;
      const arr = gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA16F, gl.SAMPLES);
      if (!arr || arr.length === 0) return 0;
      let best = 0;
      for (const s of arr) if (s <= want && s > best) best = s;
      return best;
    } catch {
      return 0;
    }
  }

  _ensureTargets() {
    this._r.getDrawingBufferSize(_v2);
    const preset = QUALITY_PRESETS[this._tier];
    const w = Math.max(8, Math.floor(_v2.x * this._scale));
    const h = Math.max(8, Math.floor(_v2.y * this._scale));
    if (w === this._w && h === this._h) return;
    this._disposeTargets();
    this._w = w;
    this._h = h;
    this.stats.msaa = 0;
    if (!preset.hdr) return;

    const msaa = preset.msaa ? this._maxSamples(preset.msaa) : 0;
    this._sceneRT = makeTarget(w, h, { depth: true, samples: msaa });
    this.stats.msaa = msaa;
    if (preset.reflection > 0) {
      this._reflRT = makeTarget(
        Math.max(8, Math.floor(w * preset.reflection)),
        Math.max(8, Math.floor(h * preset.reflection)),
        { depth: true },
      );
    }
    this._bloomRT = [0, 1, 2].map((i) => {
      const bw = Math.max(4, w >> (i + 1));
      const bh = Math.max(4, h >> (i + 1));
      return { a: makeTarget(bw, bh), b: makeTarget(bw, bh), w: bw, h: bh };
    });
    if (preset.fxaa) this._ldrRT = makeTarget(w, h, { type: THREE.UnsignedByteType });
    this._fxaaMat.uniforms.resolution.value.set(1 / w, 1 / h);
  }

  _disposeTargets() {
    for (const key of ['_sceneRT', '_reflRT', '_ldrRT', '_cloudShadowRT']) {
      if (this[key]) { this[key].dispose(); this[key] = null; }
    }
    if (this._bloomRT) {
      for (const b of this._bloomRT) { b.a.dispose(); b.b.dispose(); }
      this._bloomRT = null;
    }
    this._w = -1;
    this._h = -1;
  }

  _draw(material, target) {
    this._quad.material = material;
    this._r.setRenderTarget(target);
    this._r.render(this._quadScene, this._quadCamera);
  }

  _captureStats() {
    const ir = this._r.info.render;
    this.stats.calls = ir.calls;
    this.stats.triangles = ir.triangles;
  }

  _bloom() {
    const src = this._sceneRT;
    const pre = this._prefilterMat.uniforms;
    const [b0, b1, b2] = this._bloomRT;
    const down = this._downMat.uniforms;

    pre.tSrc.value = src.texture;
    pre.uTexel.value.set(0.5 / this._w, 0.5 / this._h);
    this._draw(this._prefilterMat, b0.a);
    this._blurPass(b0);

    down.tSrc.value = b0.a.texture;
    down.uTexel.value.set(0.5 / b0.w, 0.5 / b0.h);
    this._draw(this._downMat, b1.a);
    this._blurPass(b1);

    down.tSrc.value = b1.a.texture;
    down.uTexel.value.set(0.5 / b1.w, 0.5 / b1.h);
    this._draw(this._downMat, b2.a);
    this._blurPass(b2);

    const comp = this._compositeMat.uniforms;
    comp.tScene.value = src.texture;
    comp.tBloom0.value = b0.a.texture;
    comp.tBloom1.value = b1.a.texture;
    comp.tBloom2.value = b2.a.texture;
  }

  // 水平方向 a → b，垂直方向 b → a；模糊后的结果仍在 a。
  _blurPass(b) {
    const u = this._blurMat.uniforms;
    u.tSrc.value = b.a.texture;
    u.uDir.value.set(1 / b.w, 0);
    this._draw(this._blurMat, b.b);
    u.tSrc.value = b.b.texture;
    u.uDir.value.set(0, 1 / b.h);
    this._draw(this._blurMat, b.a);
  }

  // ── 场景准备：阴影 / 环境光照 ──────────────────────────────────────────

  _prepareScene(scene, camera) {
    const ud = scene.userData;
    if (!ud._pipelineReady) {
      ud._pipelineReady = true;
      this._setupShadow(scene);
    }
    if (ud.skyDome && !ud._envMap && !ud.skyDome.userData.noEnv) this._buildEnvironment(scene);
    this._updateShadowFocus(scene, camera);
  }

  _setupShadow(scene) {
    const sun = scene.userData.sun;
    if (!sun) return;
    this._sun = sun;
    sun.castShadow = true;
    const size = QUALITY_PRESETS[this._tier].shadowMapSize;
    sun.shadow.mapSize.set(size, size);
    sun.shadow.camera.near = 20;
    sun.shadow.camera.far = 1200;
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.06;
    if (!sun.target.parent) scene.add(sun.target);
  }

  _buildEnvironment(scene) {
    const ud = scene.userData;
    const dome = ud.skyDome;
    const u = dome.material.uniforms;
    const prevDisk = u.uSunDisk?.value;
    if (u.uSunDisk) u.uSunDisk.value = 0;      // 环境图里不要日面：高光由平行光负责
    let pmrem = null;
    try {
      pmrem = new THREE.PMREMGenerator(this._r);
      const envScene = new THREE.Scene();
      envScene.add(new THREE.Mesh(dome.geometry, dome.material));
      ud._envMap = pmrem.fromScene(envScene, 0, 1, 20000);
      scene.environment = ud._envMap.texture;
    } catch (e) {
      console.warn('环境光照贴图生成失败，材质退化为纯灯光照明', e);
    } finally {
      if (u.uSunDisk) u.uSunDisk.value = prevDisk;
      pmrem?.dispose();
    }
  }

  _updateShadowFocus(scene, camera) {
    const sun = this._sun;
    if (!sun || !sun.castShadow) return;
    let fx;
    let fz;
    let radius = 60;
    const target = typeof this._shadowTarget === 'function' ? this._shadowTarget() : this._shadowTarget;
    if (target && target.parent) {
      target.getWorldPosition(_v3);
      fx = _v3.x;
      fz = _v3.z;
      const hull = target.userData.hull;
      if (hull) radius = hull.length * 0.8 + 16;
    } else {
      camera.getWorldDirection(_v3);
      fx = camera.position.x + _v3.x * 45;
      fz = camera.position.z + _v3.z * 45;
    }
    // 光空间里对齐到阴影纹素：相机移动时阴影边缘不会爬动。
    const texel = (2 * radius) / sun.shadow.mapSize.x;
    let a = fx * LIGHT_RIGHT.x + fz * LIGHT_RIGHT.z;
    let b = fx * LIGHT_UP.x + fz * LIGHT_UP.z;
    a = Math.round(a / texel) * texel;
    b = Math.round(b / texel) * texel;
    fx = LIGHT_RIGHT.x * a + LIGHT_UP.x * b;
    fz = LIGHT_RIGHT.z * a + LIGHT_UP.z * b;

    sun.position.set(fx + SUN_DIR.x * 500, SUN_DIR.y * 500, fz + SUN_DIR.z * 500);
    sun.target.position.set(fx, 0, fz);
    if (radius !== this._shadowRadius) {
      this._shadowRadius = radius;
      const c = sun.shadow.camera;
      c.left = -radius;
      c.right = radius;
      c.top = radius;
      c.bottom = -radius;
      c.updateProjectionMatrix();
    }
  }

  // ── 云影贴图 ───────────────────────────────────────────────────────────

  _updateCloudShadow(scene, camera) {
    if (!this._cloudShadowRT) {
      this._cloudShadowRT = makeTarget(CLOUD_SHADOW_RES, CLOUD_SHADOW_RES, { type: THREE.UnsignedByteType });
      CLOUD_SHADOW_UNIFORMS.tCloudShadow.value = this._cloudShadowRT.texture;
    }
    // 云每秒只漂移几米，每 4 帧更新一次足够。
    this._cloudTick = (this._cloudTick || 0) + 1;
    if (this._cloudTick % 4 !== 1) return;
    const step = CLOUD_SHADOW_SIZE / CLOUD_SHADOW_RES;
    // 中心对齐到贴图纹素，否则贴图内容会随相机"游动"。
    CLOUD_SHADOW_UNIFORMS.uCloudCenter.value.set(
      Math.round(camera.position.x / step) * step,
      Math.round(camera.position.z / step) * step,
    );
    this._cloudShadowMat.uniforms.time.value = scene.userData.skyDome?.material.uniforms.time.value ?? 0;
    this._draw(this._cloudShadowMat, this._cloudShadowRT);
  }

  // ── 平面倒影 ───────────────────────────────────────────────────────────

  _hide(list, hide) {
    if (!list) return;
    if (hide) {
      this._hidden.length = 0;
      for (const o of list) {
        if (o.visible) {
          o.visible = false;
          this._hidden.push(o);
        }
      }
    } else {
      for (const o of this._hidden) o.visible = true;
      this._hidden.length = 0;
    }
  }

  _updateReflectionCamera(camera) {
    // 镜像相机关于 y = 0 平面成像；相机在水面以下时没有倒影可画。
    _reflectorWorldPos.set(0, 0, 0);
    _cameraWorldPos.setFromMatrixPosition(camera.matrixWorld);
    _view.subVectors(_reflectorWorldPos, _cameraWorldPos);
    if (_view.dot(_normal) > 0) return false;
    _view.reflect(_normal).negate();
    _view.add(_reflectorWorldPos);

    _rotationMatrix.extractRotation(camera.matrixWorld);
    _lookAtPos.set(0, 0, -1);
    _lookAtPos.applyMatrix4(_rotationMatrix);
    _lookAtPos.add(_cameraWorldPos);
    _target.subVectors(_reflectorWorldPos, _lookAtPos);
    _target.reflect(_normal).negate();
    _target.add(_reflectorWorldPos);

    const vc = this._virtualCamera;
    vc.layers.mask = camera.layers.mask;
    vc.position.copy(_view);
    vc.up.set(0, 1, 0);
    vc.up.applyMatrix4(_rotationMatrix);
    vc.up.reflect(_normal);
    vc.lookAt(_target);
    vc.near = camera.near;
    vc.far = camera.far;
    vc.updateMatrixWorld();
    vc.projectionMatrix.copy(camera.projectionMatrix);

    // 海面顶点的世界坐标 → 倒影贴图 UV 的投影矩阵（用未做斜裁的原投影）。
    this._textureMatrix.copy(BIAS_MATRIX);
    this._textureMatrix.multiply(vc.projectionMatrix);
    this._textureMatrix.multiply(vc.matrixWorldInverse);

    // 斜截近裁面：只画水面以上的东西，水下船体与海床不会混进倒影。
    _reflectorPlane.setFromNormalAndCoplanarPoint(_normal, _reflectorWorldPos);
    _reflectorPlane.applyMatrix4(vc.matrixWorldInverse);
    _clipPlane.set(_reflectorPlane.normal.x, _reflectorPlane.normal.y, _reflectorPlane.normal.z, _reflectorPlane.constant);
    const pm = vc.projectionMatrix;
    const e = pm.elements;
    _q.x = (Math.sign(_clipPlane.x) + e[8]) / e[0];
    _q.y = (Math.sign(_clipPlane.y) + e[9]) / e[5];
    _q.z = -1.0;
    _q.w = (1.0 + e[10]) / e[14];
    _clipPlane.multiplyScalar(2.0 / _clipPlane.dot(_q));
    e[2] = _clipPlane.x;
    e[6] = _clipPlane.y;
    e[10] = _clipPlane.z + 1.0 - 0.003;
    e[14] = _clipPlane.w;
    vc.projectionMatrixInverse.copy(pm).invert();
    return true;
  }
}
