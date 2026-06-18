/**
 * Spirit Pet System — 灵宠变身渲染系统
 *
 * 核心职责：
 * 1. 生成内联 Three.js + GSAP + 自定义 Shader 的 HTML/JS 代码
 * 2. 管理灵宠变身生命周期（触发 → morphing → idle → 收缩）
 * 3. 通过 executeJavaScript 注入 notchWindow 执行
 *
 * 设计原则：
 * - Three.js WebGLRenderer alpha=true，透明窗口兼容
 * - 所有资源内联（npm 依赖读取），禁止 CDN
 * - GSAP Timeline 编排六段动画，确保 60fps
 * - 粒子 Shader morphing 实现 Q版→灵宠的视觉连续性
 */

import path from 'path';
import fs from 'fs';
import { PetLevel } from '../shared/pet-spec';
import { SpiritPetMorphSpec, getSpiritPetSpec, getSpiritMorphTotalMs } from '../shared/spirit-pet-spec';

/**
 * 读取 Three.js 和 GSAP 的内联脚本
 * Three.js r170+ 仅提供 CJS 格式，需要 IIFE 包装使其在浏览器 script 标签中可用
 * （与现有 matter.js/lottie-web 内联方式一致）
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
    // 包装 CJS 为浏览器 IIFE，将 exports 挂载到 window.THREE
    threeScript = `window.THREE = (function() {
  var exports = {};
  var module = { exports: exports };
  ${rawCjs}
  return module.exports;
})();`;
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
 * 生成灵宠变身的内联 JavaScript 代码（注入到 notchWindow 执行）
 * 这段代码在 notchWindow 的 data URL HTML 环境中运行
 */
export function buildSpiritPetInlineJS(
  screenW: number,
  screenH: number,
  spec: SpiritPetMorphSpec
): string {
  return `
(function() {
  'use strict';

  // ===== 灵宠变身系统初始化 =====
  if (window.__spiritPetActive) return; // 防重入

  const THREE = window.THREE;
  const gsap = window.gsap;
  if (!THREE || !gsap) {
    console.error('[SpiritPet] THREE or gsap not available');
    return;
  }

  window.__spiritPetActive = true;
  const SCREEN_W = ${screenW};
  const SCREEN_H = ${screenH};
  const SPEC = ${JSON.stringify(spec)};

  // 计算灵宠目标尺寸
  const TARGET_SIZE = Math.min(SCREEN_W, SCREEN_H) * SPEC.screenRatio;
  const CENTER_X = SCREEN_W / 2;
  const CENTER_Y = SCREEN_H / 2;

  // ===== 创建 Three.js 场景 =====
  const canvas = document.createElement('canvas');
  canvas.id = 'spiritPetCanvas';
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:9999;background:transparent;';
  document.body.appendChild(canvas);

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

  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(
    -SCREEN_W / 2, SCREEN_W / 2,
    SCREEN_H / 2, -SCREEN_H / 2,
    0.1, 1000
  );
  camera.position.z = 500;

  // ===== 颜色工具 =====
  function hexToVec3(hex) {
    const c = new THREE.Color(hex);
    return new THREE.Vector3(c.r, c.g, c.b);
  }

  // ===== 生成灵宠目标几何（程序化轮廓采样点）=====
  function generateSpiritGeometry(type, detail, size) {
    const points = [];
    const halfSize = size / 2;

    switch(type) {
      case 'rat': {
        // 巨型鼠形：椭圆体 + 耳朵 + 尾巴
        for (let i = 0; i < detail * 40; i++) {
          const theta = Math.random() * Math.PI * 2;
          const phi = Math.random() * Math.PI;
          const bodyW = halfSize * 0.6;
          const bodyH = halfSize * 0.8;
          let x = bodyW * Math.sin(phi) * Math.cos(theta);
          let y = bodyH * Math.cos(phi) * 0.7;
          let z = bodyW * 0.3 * Math.sin(phi) * Math.sin(theta);
          // 耳朵（顶部两侧凸起）
          if (Math.random() < 0.1) {
            const side = Math.random() < 0.5 ? -1 : 1;
            x = side * halfSize * 0.3 + (Math.random() - 0.5) * 20;
            y = halfSize * 0.6 + Math.random() * halfSize * 0.25;
            z = (Math.random() - 0.5) * 15;
          }
          // 尾巴（底部延伸）
          if (Math.random() < 0.08) {
            const t = Math.random();
            x = halfSize * 0.5 * Math.sin(t * 3) * (1 - t);
            y = -halfSize * 0.5 - t * halfSize * 0.4;
            z = (Math.random() - 0.5) * 10;
          }
          points.push(x, y, z);
        }
        break;
      }
      case 'panther': {
        // 优雅猎豹：修长身躯 + 长尾
        for (let i = 0; i < detail * 42; i++) {
          const t = Math.random();
          // 身体主轴（水平椭球）
          const bodyLen = halfSize * 1.2;
          const bodyH = halfSize * 0.45;
          let x = (t - 0.5) * bodyLen * 2;
          let y = (Math.random() - 0.5) * bodyH;
          let z = (Math.random() - 0.5) * bodyH * 0.6;
          // 头部（前端圆形）
          if (Math.random() < 0.12) {
            x = halfSize * 0.6 + Math.random() * halfSize * 0.15;
            y = bodyH * 0.3 + (Math.random() - 0.5) * halfSize * 0.25;
            z = (Math.random() - 0.5) * halfSize * 0.2;
          }
          // 尾巴（后端曲线）
          if (Math.random() < 0.1) {
            const tt = Math.random();
            x = -halfSize * 0.6 - tt * halfSize * 0.5;
            y = halfSize * 0.1 * Math.sin(tt * Math.PI * 2);
            z = (Math.random() - 0.5) * 15;
          }
          // 四肢
          if (Math.random() < 0.08) {
            const legX = (Math.random() - 0.5) * bodyLen;
            x = legX;
            y = -bodyH - Math.random() * halfSize * 0.3;
            z = (Math.random() < 0.5 ? -1 : 1) * halfSize * 0.15;
          }
          points.push(x, y, z);
        }
        break;
      }
      case 'lion': {
        // 威武巨狮：厚实身躯 + 鬃毛环
        for (let i = 0; i < detail * 45; i++) {
          const theta = Math.random() * Math.PI * 2;
          const phi = Math.random() * Math.PI;
          const bodyR = halfSize * 0.5;
          let x = bodyR * Math.sin(phi) * Math.cos(theta);
          let y = bodyR * Math.cos(phi) * 0.7;
          let z = bodyR * 0.4 * Math.sin(phi) * Math.sin(theta);
          // 鬃毛（头部周围密集粒子环）
          if (Math.random() < 0.2) {
            const maneAngle = Math.random() * Math.PI * 2;
            const maneR = halfSize * 0.35 + Math.random() * halfSize * 0.2;
            x = Math.cos(maneAngle) * maneR * 0.8;
            y = halfSize * 0.35 + Math.sin(maneAngle) * maneR * 0.6;
            z = (Math.random() - 0.5) * halfSize * 0.3;
          }
          // 四肢（粗壮）
          if (Math.random() < 0.1) {
            x = (Math.random() - 0.5) * bodyR * 1.5;
            y = -bodyR - Math.random() * halfSize * 0.35;
            z = (Math.random() < 0.5 ? -1 : 1) * halfSize * 0.2;
          }
          points.push(x, y, z);
        }
        break;
      }
      case 'dragon': {
        // 展翅巨龙：S形身躯 + 双翼 + 角 + 尾
        for (let i = 0; i < detail * 47; i++) {
          const t = Math.random();
          // S形身躯
          let x = (t - 0.5) * halfSize * 1.5;
          let y = Math.sin(t * Math.PI * 1.5) * halfSize * 0.3;
          let z = (Math.random() - 0.5) * halfSize * 0.3;
          // 双翼（巨大展开）
          if (Math.random() < 0.25) {
            const side = Math.random() < 0.5 ? -1 : 1;
            const wingT = Math.random();
            x = side * (halfSize * 0.3 + wingT * halfSize * 0.7);
            y = halfSize * 0.15 - wingT * halfSize * 0.3 + (Math.random() - 0.5) * 20;
            z = (Math.random() - 0.5) * halfSize * 0.1;
          }
          // 头部 + 角
          if (Math.random() < 0.08) {
            x = halfSize * 0.6 + (Math.random() - 0.5) * halfSize * 0.2;
            y = halfSize * 0.25 + Math.random() * halfSize * 0.2;
            z = (Math.random() - 0.5) * halfSize * 0.15;
          }
          // 尾巴（长而弯曲）
          if (Math.random() < 0.08) {
            const tt = Math.random();
            x = -halfSize * 0.5 - tt * halfSize * 0.6;
            y = -halfSize * 0.1 - tt * halfSize * 0.2 + Math.sin(tt * 4) * 15;
            z = Math.sin(tt * Math.PI) * 20;
          }
          points.push(x, y, z);
        }
        break;
      }
    }
    return new Float32Array(points);
  }

  // ===== 粒子 Shader =====
  const vertexShader = \`
    uniform float uMorphProgress;
    uniform float uTime;
    uniform float uPointSize;
    uniform float uExpand;
    attribute vec3 aTargetPosition;
    attribute float aDelay;
    attribute float aRandom;
    varying float vAlpha;
    varying float vRandom;

    // 简单噪声
    float noise(float x) {
      return fract(sin(x * 12.9898) * 43758.5453);
    }

    void main() {
      float adjustedProgress = smoothstep(aDelay * 0.3, aDelay * 0.3 + 0.4, uMorphProgress);

      // 起始位置（中心散射）
      vec3 startPos = position;

      // 扩散阶段：粒子向外扩散
      vec3 expandDir = normalize(position + vec3(noise(aRandom * 100.0) - 0.5, noise(aRandom * 200.0) - 0.5, noise(aRandom * 300.0) - 0.5));
      vec3 expandedPos = startPos + expandDir * uExpand * (0.5 + aRandom * 0.5);

      // 混合：expandedPos → targetPos
      vec3 morphed = mix(expandedPos, aTargetPosition, adjustedProgress);

      // 噪声扰动（过渡中抖动，到达后稳定）
      float turbulence = (1.0 - adjustedProgress) * 15.0;
      morphed.x += sin(uTime * 2.0 + aRandom * 6.28) * turbulence;
      morphed.y += cos(uTime * 1.7 + aRandom * 3.14) * turbulence;
      morphed.z += sin(uTime * 2.3 + aRandom * 9.42) * turbulence * 0.3;

      vAlpha = smoothstep(0.0, 0.3, uMorphProgress) * (0.6 + 0.4 * adjustedProgress);
      vRandom = aRandom;

      vec4 mvPosition = modelViewMatrix * vec4(morphed, 1.0);
      gl_Position = projectionMatrix * mvPosition;
      gl_PointSize = uPointSize * (1.0 + 0.5 * adjustedProgress) * (300.0 / -mvPosition.z);
    }
  \`;

  const fragmentShader = \`
    uniform vec3 uPrimaryColor;
    uniform vec3 uSecondaryColor;
    uniform vec3 uGlowColor;
    uniform float uGlowIntensity;
    uniform float uMorphProgress;
    uniform float uTime;
    varying float vAlpha;
    varying float vRandom;

    void main() {
      vec2 center = gl_PointCoord - 0.5;
      float dist = length(center);
      if (dist > 0.5) discard;

      // 径向衰减
      float radialAlpha = smoothstep(0.5, 0.0, dist);

      // 颜色混合：primary → secondary 随 random
      vec3 baseColor = mix(uPrimaryColor, uSecondaryColor, vRandom);

      // 发光效果（到达后增强）
      float glowFactor = uGlowIntensity * uMorphProgress * (1.0 - dist * 1.5);
      vec3 finalColor = baseColor + uGlowColor * glowFactor * 0.5;

      // 脉冲闪烁
      float pulse = 0.85 + 0.15 * sin(uTime * 3.0 + vRandom * 6.28);

      gl_FragColor = vec4(finalColor, radialAlpha * vAlpha * pulse);
    }
  \`;

  // ===== 环绕粒子 Shader (idle态的光点环绕) =====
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
        sin(angle * 0.7 + uTime * 0.3) * r * 0.2
      );
      vBrightness = 0.5 + 0.5 * sin(uTime * 2.0 + aPhase);
      vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
      gl_Position = projectionMatrix * mvPosition;
      gl_PointSize = (2.0 + vBrightness * 2.0) * (300.0 / -mvPosition.z);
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

  // ===== 构建粒子系统 =====
  const particleCount = SPEC.particleCount;
  const targetPositions = generateSpiritGeometry(
    SPEC.geometryType, SPEC.geometryDetail, TARGET_SIZE
  );

  // 确保起始位置和目标位置数量一致
  const actualCount = Math.min(particleCount, Math.floor(targetPositions.length / 3));
  const startPositions = new Float32Array(actualCount * 3);
  const delays = new Float32Array(actualCount);
  const randoms = new Float32Array(actualCount);

  // 起始位置：从 Q 版宠物的位置（notch 区域中心）散射
  const petEl = document.getElementById('petCat');
  let startCX = SCREEN_W / 2;
  let startCY = SCREEN_H * 0.55; // GROUND_Y
  if (petEl) {
    const rect = petEl.getBoundingClientRect();
    if (rect.width > 0) {
      startCX = rect.left + rect.width / 2;
      startCY = rect.top + rect.height / 2;
    }
  }

  for (let i = 0; i < actualCount; i++) {
    // 起始位置集中在 Q 版宠物位置附近（小范围散射）
    const angle = Math.random() * Math.PI * 2;
    const radius = Math.random() * 30;
    startPositions[i * 3] = Math.cos(angle) * radius;
    startPositions[i * 3 + 1] = Math.sin(angle) * radius;
    startPositions[i * 3 + 2] = (Math.random() - 0.5) * 20;

    delays[i] = Math.random();
    randoms[i] = Math.random();
  }

  // 裁剪 targetPositions 到 actualCount
  const trimmedTarget = new Float32Array(actualCount * 3);
  for (let i = 0; i < actualCount * 3; i++) {
    trimmedTarget[i] = targetPositions[i] || 0;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(startPositions, 3));
  geometry.setAttribute('aTargetPosition', new THREE.BufferAttribute(trimmedTarget, 3));
  geometry.setAttribute('aDelay', new THREE.BufferAttribute(delays, 1));
  geometry.setAttribute('aRandom', new THREE.BufferAttribute(randoms, 1));

  const material = new THREE.ShaderMaterial({
    vertexShader: vertexShader,
    fragmentShader: fragmentShader,
    uniforms: {
      uMorphProgress: { value: 0.0 },
      uTime: { value: 0.0 },
      uPointSize: { value: SPEC.particleBaseSize },
      uExpand: { value: 0.0 },
      uPrimaryColor: { value: hexToVec3(SPEC.primaryColor) },
      uSecondaryColor: { value: hexToVec3(SPEC.secondaryColor) },
      uGlowColor: { value: hexToVec3(SPEC.glowColor) },
      uGlowIntensity: { value: SPEC.glowIntensity },
    },
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });

  const particles = new THREE.Points(geometry, material);
  particles.position.set(0, 0, 0);
  scene.add(particles);

  // ===== 环绕粒子 (idle态) =====
  const ambientCount = SPEC.ambientParticleCount;
  const ambientGeom = new THREE.BufferGeometry();
  const ambAngles = new Float32Array(ambientCount);
  const ambRadii = new Float32Array(ambientCount);
  const ambSpeeds = new Float32Array(ambientCount);
  const ambPhases = new Float32Array(ambientCount);
  const ambPositions = new Float32Array(ambientCount * 3); // placeholder

  for (let i = 0; i < ambientCount; i++) {
    ambAngles[i] = Math.random() * Math.PI * 2;
    ambRadii[i] = TARGET_SIZE * 0.4 + Math.random() * TARGET_SIZE * 0.3;
    ambSpeeds[i] = 0.3 + Math.random() * 0.7;
    ambPhases[i] = Math.random() * Math.PI * 2;
    ambPositions[i * 3] = 0;
    ambPositions[i * 3 + 1] = 0;
    ambPositions[i * 3 + 2] = 0;
  }

  ambientGeom.setAttribute('position', new THREE.BufferAttribute(ambPositions, 3));
  ambientGeom.setAttribute('aAngle', new THREE.BufferAttribute(ambAngles, 1));
  ambientGeom.setAttribute('aRadius', new THREE.BufferAttribute(ambRadii, 1));
  ambientGeom.setAttribute('aSpeed', new THREE.BufferAttribute(ambSpeeds, 1));
  ambientGeom.setAttribute('aPhase', new THREE.BufferAttribute(ambPhases, 1));

  const ambientMaterial = new THREE.ShaderMaterial({
    vertexShader: ambientVertexShader,
    fragmentShader: ambientFragmentShader,
    uniforms: {
      uTime: { value: 0.0 },
      uOrbitSpeed: { value: SPEC.idleAnimation.orbitSpeed },
      uFloatAmp: { value: SPEC.idleAnimation.floatAmp },
      uGlowColor: { value: hexToVec3(SPEC.glowColor) },
      uOpacity: { value: 0.0 },
    },
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });

  const ambientParticles = new THREE.Points(ambientGeom, ambientMaterial);
  scene.add(ambientParticles);

  // ===== 眼睛发光点（两个大粒子在灵宠头部位置）=====
  const eyeGeom = new THREE.BufferGeometry();
  const eyePositions = new Float32Array([
    -TARGET_SIZE * 0.08, TARGET_SIZE * 0.25, 50,
    TARGET_SIZE * 0.08, TARGET_SIZE * 0.25, 50,
  ]);
  eyeGeom.setAttribute('position', new THREE.BufferAttribute(eyePositions, 3));

  const eyeMaterial = new THREE.PointsMaterial({
    size: 12,
    color: new THREE.Color(SPEC.glowColor),
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });

  const eyes = new THREE.Points(eyeGeom, eyeMaterial);
  scene.add(eyes);

  // ===== 渲染循环 =====
  let animating = true;
  let startTime = performance.now();

  function render() {
    if (!animating) return;
    const elapsed = (performance.now() - startTime) / 1000;
    material.uniforms.uTime.value = elapsed;
    ambientMaterial.uniforms.uTime.value = elapsed;

    // 呼吸动画
    const breathScale = 1 + Math.sin(elapsed * SPEC.idleAnimation.breathFreq * Math.PI * 2) * SPEC.idleAnimation.breathAmp;
    particles.scale.set(breathScale, breathScale, 1);

    // 眼睛脉冲
    const eyePulse = 0.6 + 0.4 * Math.sin(elapsed * SPEC.idleAnimation.eyePulseFreq * Math.PI * 2);
    eyeMaterial.opacity = eyePulse * material.uniforms.uMorphProgress.value;

    renderer.render(scene, camera);
    requestAnimationFrame(render);
  }
  render();

  // ===== GSAP 动画编排 =====
  const T = SPEC.morphTimeline;
  const tl = gsap.timeline({
    onComplete: function() {
      // 展示结束后开始收缩
      shrinkTimeline.play();
    }
  });

  // Phase 1: 扩散（隐藏 Q版宠物 + 粒子从中心扩散）
  tl.to(material.uniforms.uExpand, {
    value: TARGET_SIZE * 0.6,
    duration: (T.dissolve + T.expand) / 1000,
    ease: 'power2.out',
  }, 0);

  // Phase 2: Morph progress（粒子聚合到目标形状）
  tl.to(material.uniforms.uMorphProgress, {
    value: 1.0,
    duration: (T.coalesce + T.materialize) / 1000,
    ease: 'power3.inOut',
  }, (T.dissolve + T.expand * 0.5) / 1000);

  // Phase 3: 环绕粒子淡入
  tl.to(ambientMaterial.uniforms.uOpacity, {
    value: 0.8,
    duration: T.materialize / 1000,
    ease: 'power2.in',
  }, (T.dissolve + T.expand + T.coalesce * 0.7) / 1000);

  // Phase 4: 等待展示
  tl.to({}, { duration: T.display / 1000 });

  // 收缩时间轴（反向）
  const shrinkTimeline = gsap.timeline({ paused: true, onComplete: cleanup });

  shrinkTimeline.to(ambientMaterial.uniforms.uOpacity, {
    value: 0,
    duration: 0.3,
    ease: 'power2.out',
  }, 0);

  shrinkTimeline.to(material.uniforms.uMorphProgress, {
    value: 0,
    duration: T.shrink / 1000 * 0.7,
    ease: 'power3.in',
  }, 0.1);

  shrinkTimeline.to(material.uniforms.uExpand, {
    value: 0,
    duration: T.shrink / 1000 * 0.5,
    ease: 'power2.in',
  }, T.shrink / 1000 * 0.4);

  // 隐藏 Q版 pet 并在开始时触发
  if (petEl) {
    petEl.style.transition = 'opacity 0.3s';
    petEl.style.opacity = '0';
  }

  // 开始动画（延迟 charge 时间）
  gsap.delayedCall(T.charge / 1000, function() {
    tl.play();
  });

  // ===== 清理函数 =====
  function cleanup() {
    animating = false;
    // 恢复 Q 版宠物
    if (petEl) {
      petEl.style.opacity = '';
      petEl.style.transition = '';
    }
    // 销毁 Three.js 资源
    geometry.dispose();
    material.dispose();
    ambientGeom.dispose();
    ambientMaterial.dispose();
    eyeGeom.dispose();
    eyeMaterial.dispose();
    renderer.dispose();
    canvas.remove();
    // 清理引用
    window.__spiritPetActive = false;
    tl.kill();
    shrinkTimeline.kill();
  }

  // ===== 公开 API =====
  window.__spiritPetDismiss = function() {
    tl.pause();
    shrinkTimeline.play();
  };

  window.__spiritPetCleanup = cleanup;
})();
`;
}

/**
 * 获取灵宠变身总时长（用于 notchWindow 调度）
 */
export function getSpiritPetDuration(level: PetLevel): number {
  return getSpiritMorphTotalMs(level);
}
