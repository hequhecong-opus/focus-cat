/**
 * Spirit Pet System — 灵宠变身渲染系统 (GLB 3D Model)
 *
 * 核心职责：
 * 1. 加载 GLB 3D 模型 + GLTFLoader + Three.js + GSAP
 * 2. 管理灵宠变身生命周期（触发 → 生长morph → idle → 收缩）
 * 3. 通过 executeJavaScript 注入 notchWindow 执行
 *
 * 设计原则：
 * - Three.js WebGLRenderer alpha=true，透明窗口兼容
 * - 所有资源内联（npm 依赖读取 + GLB base64），禁止 CDN
 * - GSAP Timeline 编排动画，确保 60fps
 * - 真实 3D 模型 + 骨骼动画 + 环绕魔法粒子
 */

import path from 'path';
import fs from 'fs';
import { PetLevel } from '../shared/pet-spec';
import { SpiritPetMorphSpec, getSpiritPetSpec, getSpiritMorphTotalMs } from '../shared/spirit-pet-spec';

/**
 * 读取 Three.js 和 GSAP 的内联脚本
 */
export function loadSpiritPetScripts(): { threeScript: string; gsapScript: string } {
  const threePath = path.join(
    __dirname, '..', '..', 'node_modules', 'three', 'build', 'three.cjs'
  );
  const gsapPath = path.join(
    __dirname, '..', '..', 'node_modules', 'gsap', 'dist', 'gsap.min.js'
  );

  let threeScript = '';
  let gsapScript = '';

  try {
    const rawCjs = fs.readFileSync(threePath, 'utf-8');
    threeScript = `window.THREE = (function() {
  var exports = {};
  var module = { exports: exports };
  ${rawCjs}
  return module.exports;
})(); void 0;`;
  } catch (err) {
    console.error('[SpiritPet] Failed to load three.js:', err);
  }

  try {
    gsapScript = fs.readFileSync(gsapPath, 'utf-8');
  } catch (err) {
    console.error('[SpiritPet] Failed to load gsap:', err);
  }

  return { threeScript, gsapScript };
}

/**
 * 读取 GLTFLoader 浏览器 bundle（支持 meshopt 解压）
 * 注：bundle 导出到 __gltfBundle 变量，需追加赋值到 window.THREE 上
 */
export function loadGLTFLoaderBundle(): string {
  const bundlePath = path.join(__dirname, '..', '..', 'assets', 'gltf-loader-bundle.js');
  try {
    const bundle = fs.readFileSync(bundlePath, 'utf-8');
    // 将 bundle 导出的 GLTFLoader/MeshoptDecoder 挂载到 window.THREE
    return bundle + `\nif(window.THREE && typeof __gltfBundle !== 'undefined') { window.THREE.GLTFLoader = __gltfBundle.GLTFLoader; window.THREE.MeshoptDecoder = __gltfBundle.MeshoptDecoder; }\nvoid 0;`;
  } catch (err) {
    console.error('[SpiritPet] Failed to load gltf-loader-bundle.js:', err);
    return '';
  }
}

/**
 * 读取灵宠对应的 GLB 模型文件（base64 编码）
 */
export function loadSpiritModelData(level: PetLevel): string {
  const spec = getSpiritPetSpec(level);
  const modelPath = path.join(__dirname, '..', '..', 'assets', 'models', spec.modelFile);
  try {
    const buffer = fs.readFileSync(modelPath);
    return buffer.toString('base64');
  } catch (err) {
    console.error(`[SpiritPet] Failed to load model ${spec.modelFile}:`, err);
    return '';
  }
}

/**
 * 生成灵宠变身的内联 JavaScript 代码（注入到 notchWindow 执行）
 * 使用 GLTFLoader 加载真实 3D 模型 + AnimationMixer 播放骨骼动画
 */
export function buildSpiritPetInlineJS(
  screenW: number,
  screenH: number,
  spec: SpiritPetMorphSpec,
  modelBase64: string,
  bubble: { emoji: string; message: string }
): string {
  return `
(function() {
  'use strict';

  // ===== 灵宠变身系统初始化 =====
  if (window.__spiritPetActive) return;

  const THREE = window.THREE;
  const gsap = window.gsap;
  const GLTFLoader = window.THREE.GLTFLoader;
  const MeshoptDecoder = window.THREE.MeshoptDecoder;

  if (!THREE || !gsap || !GLTFLoader) {
    console.error('[SpiritPet] THREE/gsap/GLTFLoader not available');
    return;
  }

  window.__spiritPetActive = true;
  const SCREEN_W = ${screenW};
  const SCREEN_H = ${screenH};
  const SPEC = ${JSON.stringify(spec)};
  const MODEL_BASE64 = '${modelBase64}';
  const BUBBLE = ${JSON.stringify(bubble)};

  // 计算灵宠目标尺寸
  const TARGET_SIZE = Math.min(SCREEN_W, SCREEN_H) * SPEC.screenRatio;

  // ===== 创建 Three.js 场景 =====
  const canvas = document.createElement('canvas');
  canvas.id = 'spiritPetCanvas';
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:9999;background:transparent;';
  document.body.appendChild(canvas);

  // ===== 口吐气泡（DOM 层，飞入后在猫嘴部上方弹出通知内容）=====
  const bubbleEl = document.createElement('div');
  bubbleEl.id = 'spiritBubble';
  bubbleEl.style.cssText =
    'position:absolute;left:50%;top:50%;transform:translate(-50%,-100%) scale(0);' +
    'transform-origin:50% 110%;opacity:0;z-index:10000;pointer-events:none;' +
    'max-width:260px;min-width:120px;padding:12px 18px;border-radius:18px;' +
    'background:#FFFFFF;color:#0F172A;font:500 15px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;' +
    'box-shadow:0 12px 36px rgba(0,0,0,0.28),0 4px 12px rgba(0,0,0,0.12);' +
    'display:flex;align-items:center;gap:10px;will-change:transform,opacity;' +
    'transition:transform 0.4s cubic-bezier(0.175,0.885,0.32,1.275),opacity 0.3s ease-out;';
  const bubbleText = document.createElement('span');
  bubbleText.style.cssText = 'flex:1;word-break:break-word;';
  bubbleText.textContent = BUBBLE.message || '';
  if (BUBBLE.emoji) {
    const bubbleEmoji = document.createElement('span');
    bubbleEmoji.style.cssText = 'font-size:22px;flex-shrink:0;';
    bubbleEmoji.textContent = BUBBLE.emoji;
    bubbleEl.appendChild(bubbleEmoji);
  }
  bubbleEl.appendChild(bubbleText);
  document.body.appendChild(bubbleEl);
  // 气泡位置：模型中心(屏幕中央)正上方，模型半高之上
  const bubbleOffsetY = TARGET_SIZE * 0.5 + 24;
  function positionBubble() {
    bubbleEl.style.left = (SCREEN_W / 2) + 'px';
    bubbleEl.style.top = (SCREEN_H / 2 - bubbleOffsetY) + 'px';
  }
  positionBubble();
  function showBubble() {
    positionBubble();
    bubbleEl.style.opacity = '1';
    bubbleEl.style.transform = 'translate(-50%,-100%) scale(1)';
  }
  function hideBubble() {
    bubbleEl.style.opacity = '0';
    bubbleEl.style.transform = 'translate(-50%,-100%) scale(0)';
  }
  hideBubble();

  const renderer = new THREE.WebGLRenderer({
    canvas: canvas,
    alpha: true,
    premultipliedAlpha: false,
    antialias: true,
    powerPreference: 'high-performance',
  });
  renderer.setSize(SCREEN_W, SCREEN_H);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.2;

  const scene = new THREE.Scene();

  // 透视相机（3D 模型渲染）
  const camera = new THREE.PerspectiveCamera(45, SCREEN_W / SCREEN_H, 0.1, 2000);
  camera.position.set(0, 0, TARGET_SIZE * 1.6);
  camera.lookAt(0, 0, 0);

  // ===== 飞入路径参数（3D 世界坐标）=====
  // 灵宠从屏幕底部飞入到屏幕中央：用相机 fov + camZ 推算 z=0 平面上的可见半高，
  // 进而得到"屏幕底部之外"对应的世界坐标 Y。
  const FLY_FOV = 45;
  const FLY_CAM_Z = TARGET_SIZE * 1.6;
  const HALF_VISIBLE_H = Math.tan((FLY_FOV * Math.PI / 180) / 2) * FLY_CAM_Z;
  // 起飞点：屏幕底部之外再加模型半高缓冲，确保完全从屏幕底部之外飞入
  const FLY_START_Y = -(HALF_VISIBLE_H + TARGET_SIZE * 0.3);
  // 当前飞行 Y 偏移（render loop 读取，飞入过程中补间到 0）
  let currentFlyY = 0;

  // ===== 灯光 =====
  // 柔和环境光
  const ambientLight = new THREE.AmbientLight(0xffffff, 0.4);
  scene.add(ambientLight);

  // 主方向光（从上方45度）
  const mainLight = new THREE.DirectionalLight(0xffffff, 1.2);
  mainLight.position.set(1, 2, 3);
  scene.add(mainLight);

  // 带灵宠主题色的补光（rim light 效果）
  const rimLight = new THREE.DirectionalLight(new THREE.Color(SPEC.glowColor), 0.8);
  rimLight.position.set(-2, 0, -1);
  scene.add(rimLight);

  // 底部补光（减弱阴影）
  const fillLight = new THREE.DirectionalLight(0xffffff, 0.3);
  fillLight.position.set(0, -1, 2);
  scene.add(fillLight);

  // ===== 环绕魔法粒子 =====
  const ambientCount = SPEC.ambientParticleCount;
  const ambientGeom = new THREE.BufferGeometry();
  const ambPositions = new Float32Array(ambientCount * 3);
  const ambAngles = new Float32Array(ambientCount);
  const ambRadii = new Float32Array(ambientCount);
  const ambSpeeds = new Float32Array(ambientCount);
  const ambPhases = new Float32Array(ambientCount);

  for (let i = 0; i < ambientCount; i++) {
    ambAngles[i] = Math.random() * Math.PI * 2;
    ambRadii[i] = TARGET_SIZE * 0.25 + Math.random() * TARGET_SIZE * 0.3;
    ambSpeeds[i] = 0.3 + Math.random() * 0.7;
    ambPhases[i] = Math.random() * Math.PI * 2;
  }
  ambientGeom.setAttribute('position', new THREE.BufferAttribute(ambPositions, 3));
  ambientGeom.setAttribute('aAngle', new THREE.BufferAttribute(ambAngles, 1));
  ambientGeom.setAttribute('aRadius', new THREE.BufferAttribute(ambRadii, 1));
  ambientGeom.setAttribute('aSpeed', new THREE.BufferAttribute(ambSpeeds, 1));
  ambientGeom.setAttribute('aPhase', new THREE.BufferAttribute(ambPhases, 1));

  const ambientVertexShader = \`
    uniform float uTime;
    uniform float uOrbitSpeed;
    uniform float uFloatAmp;
    attribute float aAngle;
    attribute float aRadius;
    attribute float aSpeed;
    attribute float aPhase;
    varying float vBrightness;
    void main() {
      float angle = aAngle + uTime * aSpeed * uOrbitSpeed;
      float r = aRadius + sin(uTime * 0.5 + aPhase) * 20.0;
      vec3 pos = vec3(
        cos(angle) * r,
        sin(angle) * r * 0.6 + sin(uTime * 0.8 + aPhase) * uFloatAmp,
        sin(angle * 0.7 + uTime * 0.3) * r * 0.3
      );
      vBrightness = 0.5 + 0.5 * sin(uTime * 2.0 + aPhase);
      vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
      gl_Position = projectionMatrix * mvPosition;
      gl_PointSize = (2.5 + vBrightness * 3.0) * (300.0 / -mvPosition.z);
    }
  \`;
  const ambientFragmentShader = \`
    uniform vec3 uGlowColor;
    uniform float uOpacity;
    varying float vBrightness;
    void main() {
      vec2 center = gl_PointCoord - 0.5;
      float dist = length(center);
      if (dist > 0.5) discard;
      float alpha = smoothstep(0.5, 0.0, dist) * vBrightness * uOpacity;
      gl_FragColor = vec4(uGlowColor, alpha);
    }
  \`;

  const ambientMaterial = new THREE.ShaderMaterial({
    vertexShader: ambientVertexShader,
    fragmentShader: ambientFragmentShader,
    uniforms: {
      uTime: { value: 0.0 },
      uOrbitSpeed: { value: SPEC.idleAnimation.orbitSpeed },
      uFloatAmp: { value: SPEC.idleAnimation.floatAmp },
      uGlowColor: { value: new THREE.Color(SPEC.glowColor) },
      uOpacity: { value: 0.0 },
    },
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const ambientParticles = new THREE.Points(ambientGeom, ambientMaterial);
  scene.add(ambientParticles);

  // ===== 加载 3D 模型 =====
  let mixer = null;
  let modelGroup = null;
  let modelReady = false;

  // Base64 → ArrayBuffer
  function base64ToArrayBuffer(b64) {
    const binary = atob(b64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
  }

  const loader = new GLTFLoader();
  if (MeshoptDecoder) {
    loader.setMeshoptDecoder(MeshoptDecoder);
  }

  const glbBuffer = base64ToArrayBuffer(MODEL_BASE64);
  loader.parse(glbBuffer, '', function(gltf) {
    const model = gltf.scene;

    // 计算模型包围盒并归一化缩放
    const box = new THREE.Box3().setFromObject(model);
    const size = new THREE.Vector3();
    box.getSize(size);
    const maxDim = Math.max(size.x, size.y, size.z);
    const scaleFactor = (TARGET_SIZE * 0.6) / maxDim;  // 模型占目标区域60%

    model.scale.setScalar(scaleFactor);

    // 居中模型
    const center = new THREE.Vector3();
    box.getCenter(center);
    model.position.sub(center.multiplyScalar(scaleFactor));
    model.position.y -= TARGET_SIZE * 0.05; // 略微下移

    // 增强材质（更高对比度 + 发光边缘）
    model.traverse(function(child) {
      if (child.isMesh) {
        child.castShadow = true;
        child.receiveShadow = true;
        if (child.material) {
          child.material.envMapIntensity = 1.5;
          // 添加微妙的自发光（灵宠感）
          if (child.material.emissive) {
            child.material.emissive = new THREE.Color(SPEC.glowColor);
            child.material.emissiveIntensity = 0.1;
          }
        }
      }
    });

    // 创建容器（用于整体缩放动画）
    modelGroup = new THREE.Group();
    modelGroup.add(model);
    modelGroup.scale.setScalar(0.1); // 飞入起始缩放（飞行过程中 0.1 → 1.0 边飞边放大）
    modelGroup.visible = false;
    scene.add(modelGroup);

    // 设置动画
    if (gltf.animations && gltf.animations.length > 0) {
      mixer = new THREE.AnimationMixer(model);
      // 找到指定的 idle 动画
      let idleClip = gltf.animations.find(
        a => a.name === SPEC.modelIdleAnimation
      ) || gltf.animations[0];
      const action = mixer.clipAction(idleClip);
      action.play();
    }

    modelReady = true;
    startAnimation();
  }, function(err) {
    console.error('[SpiritPet] GLB parse error:', err);
    // parse 失败时 modelReady 永为 false → startAnimation 不执行 → cleanup(onComplete) 永不触发，
    // 但 render() 循环持续 requestAnimationFrame + renderer.render，WebGLRenderer/canvas/几何永不释放，
    // notchWindow 存活期间 GPU 持续占用。此处主动 cleanup 止漏。
    try { cleanup(); } catch (e) { console.error('[SpiritPet] cleanup after parse error failed:', e); }
  });

  // ===== 渲染循环 =====
  let animating = true;
  let startTime = performance.now();
  const clock = new THREE.Clock();

  function render() {
    if (!animating) return;
    const elapsed = (performance.now() - startTime) / 1000;
    const delta = clock.getDelta();

    // 更新骨骼动画
    if (mixer) mixer.update(delta);

    // 更新环绕粒子
    ambientMaterial.uniforms.uTime.value = elapsed;

    // 呼吸动画（idle 态下模型微微起伏）
    if (modelGroup && modelGroup.visible) {
      const breathScale = 1 + Math.sin(elapsed * SPEC.idleAnimation.breathFreq * Math.PI * 2) * SPEC.idleAnimation.breathAmp;
      const baseScale = modelGroup.userData.targetScale || 1;
      modelGroup.scale.setScalar(baseScale * breathScale);

      // 飞入偏移（飞入过程中 currentFlyY: FLY_START_Y → 0）+ 着陆后 idle 浮动
      const floatY = (currentFlyY > -2)
        ? Math.sin(elapsed * 0.5) * SPEC.idleAnimation.floatAmp
        : 0;
      modelGroup.position.y = currentFlyY + floatY;

      // 慢速自转
      modelGroup.rotation.y += delta * 0.15;
    }

    renderer.render(scene, camera);
    requestAnimationFrame(render);
  }
  render();

  // ===== GSAP 动画编排 =====
  function startAnimation() {
    if (!modelReady || !modelGroup) return;

    const T = SPEC.morphTimeline;

    // 直接开始（charge 延迟已在主进程 setTimeout 处理）
    modelGroup.visible = true;
    modelGroup.userData.targetScale = 0.1;
    // 起飞：置于屏幕底部之外，准备飞入
    currentFlyY = FLY_START_Y;
    modelGroup.position.y = FLY_START_Y;

    const tl = gsap.timeline({
      onComplete: function() {
        shrinkTimeline.play();
      }
    });

    // Phase 1a: 飞入 — 从屏幕底部飞到屏幕中央（position.y 0.1→1.0 同步放大）
    tl.to(modelGroup.scale, {
      x: 1, y: 1, z: 1,
      duration: T.grow / 1000,
      ease: 'back.out(1.2)',
      onUpdate: function() {
        modelGroup.userData.targetScale = modelGroup.scale.x;
      }
    }, 0);

    // Phase 1b: 飞入位置补间（边飞边放大，与 scale 共用同一 timeline 时段）
    tl.to({ v: currentFlyY }, {
      v: 0,
      duration: T.grow / 1000,
      ease: 'power2.out',
      onUpdate: function() {
        currentFlyY = this.targets()[0].v;
      }
    }, 0);

    // Phase 1b: 自发光强度增强（生长时闪耀）
    tl.fromTo(rimLight, { intensity: 3 }, {
      intensity: 0.8,
      duration: T.grow / 1000,
      ease: 'power2.out',
      }, 0);

      // Phase 2: 环绕粒子淡入
      tl.to(ambientMaterial.uniforms.uOpacity, {
        value: 0.8,
        duration: T.materialize / 1000,
        ease: 'power2.in',
      }, T.grow * 0.6 / 1000);

      // Phase 2b: 口吐气泡（飞入完成后弹出通知内容）
      tl.call(function() { showBubble(); }, [], T.grow / 1000);

      // Phase 3: 展示 idle（保持一段时间）
      tl.to({}, { duration: T.display / 1000 });

      // 收缩时间轴
      const shrinkTimeline = gsap.timeline({ paused: true, onComplete: cleanup });

      // 收缩前先收起气泡
      shrinkTimeline.call(function() { hideBubble(); }, [], 0);

      shrinkTimeline.to(ambientMaterial.uniforms.uOpacity, {
        value: 0,
        duration: 0.3,
        ease: 'power2.out',
      }, 0);

      shrinkTimeline.to(modelGroup.scale, {
        x: 0.05, y: 0.05, z: 0.05,
        duration: T.shrink / 1000 * 0.8,
        ease: 'power3.in',
        onUpdate: function() {
          modelGroup.userData.targetScale = modelGroup.scale.x;
        }
      }, 0.1);

      // 公开 dismiss API
      window.__spiritPetDismiss = function() {
        tl.pause();
        shrinkTimeline.play();
      };
  }

  // ===== 清理函数 =====
  function cleanup() {
    animating = false;
    hideBubble();
    if (bubbleEl && bubbleEl.parentNode) bubbleEl.parentNode.removeChild(bubbleEl);
    if (mixer) mixer.stopAllAction();
    scene.traverse(function(obj) {
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        if (Array.isArray(obj.material)) {
          obj.material.forEach(function(m) { m.dispose(); });
        } else {
          obj.material.dispose();
        }
      }
    });
    renderer.dispose();
    canvas.remove();
    window.__spiritPetActive = false;
  }

  window.__spiritPetCleanup = cleanup;
  // 默认 dismiss = cleanup，确保 startAnimation 赋值前外部调用 __spiritPetDismiss 不致 TypeError
  window.__spiritPetDismiss = window.__spiritPetDismiss || function() { cleanup(); };
})();
`;
}

/**
 * 获取灵宠变身总时长（用于 notchWindow 调度）
 */
export function getSpiritPetDuration(level: PetLevel): number {
  return getSpiritMorphTotalMs(level);
}
