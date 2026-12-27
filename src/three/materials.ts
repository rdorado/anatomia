import * as THREE from 'three';
import { MaterialFinish } from '../types/faceParams';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface ProceduralTextureSet {
  clayBump: THREE.CanvasTexture;
  skinBump: THREE.CanvasTexture;
  skinRoughness: THREE.CanvasTexture;
  shadowMap: THREE.CanvasTexture;
  dispose: () => void;
}

export function createProceduralTextures(maxAnisotropy: number): ProceduralTextureSet {
  // 1. Subtle sculpting clay / plaster micro-grain bump texture
  const clayCanvas = document.createElement('canvas');
  clayCanvas.width = 256;
  clayCanvas.height = 256;
  const cCtx = clayCanvas.getContext('2d')!;
  const cImg = cCtx.createImageData(256, 256);
  const randClay = mulberry32(104729);
  for (let i = 0; i < 256 * 256; i++) {
    const base = 128 + (randClay() - 0.5) * 40;
    const v = Math.max(0, Math.min(255, Math.round(base)));
    cImg.data[i * 4] = v;
    cImg.data[i * 4 + 1] = v;
    cImg.data[i * 4 + 2] = v;
    cImg.data[i * 4 + 3] = 255;
  }
  cCtx.putImageData(cImg, 0, 0);
  const clayBump = new THREE.CanvasTexture(clayCanvas);
  clayBump.wrapS = THREE.RepeatWrapping;
  clayBump.wrapT = THREE.RepeatWrapping;
  clayBump.repeat.set(6, 6);
  clayBump.anisotropy = maxAnisotropy;

  // 2. Multi-scale human skin pore & micro-crease bump texture
  const skinCanvas = document.createElement('canvas');
  skinCanvas.width = 256;
  skinCanvas.height = 256;
  const sCtx = skinCanvas.getContext('2d')!;
  sCtx.fillStyle = '#808080';
  sCtx.fillRect(0, 0, 256, 256);
  const randSkin = mulberry32(314159);
  for (let i = 0; i < 4800; i++) {
    const x = randSkin() * 256;
    const y = randSkin() * 256;
    const r = 0.45 + randSkin() * 1.05;
    const shade = 92 + Math.floor(randSkin() * 24);
    sCtx.fillStyle = `rgb(${shade},${shade},${shade})`;
    sCtx.beginPath();
    sCtx.arc(x, y, r, 0, Math.PI * 2);
    sCtx.fill();
  }
  // Fine subtle skin micro-ridges
  for (let i = 0; i < 1600; i++) {
    const x = randSkin() * 256;
    const y = randSkin() * 256;
    const r = 0.65 + randSkin() * 1.4;
    const shade = 134 + Math.floor(randSkin() * 20);
    sCtx.fillStyle = `rgba(${shade},${shade},${shade},0.42)`;
    sCtx.beginPath();
    sCtx.arc(x, y, r, 0, Math.PI * 2);
    sCtx.fill();
  }
  const skinBump = new THREE.CanvasTexture(skinCanvas);
  skinBump.wrapS = THREE.RepeatWrapping;
  skinBump.wrapT = THREE.RepeatWrapping;
  skinBump.repeat.set(8, 8);
  skinBump.anisotropy = maxAnisotropy;

  // 3. Natural skin roughness breakup map (avoids uniform matte-plastic sheen)
  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = 256;
  roughCanvas.height = 256;
  const rCtx = roughCanvas.getContext('2d')!;
  rCtx.fillStyle = '#8c8c8c'; // ~0.55 base roughness
  rCtx.fillRect(0, 0, 256, 256);
  const randRough = mulberry32(271828);
  for (let i = 0; i < 650; i++) {
    const x = randRough() * 256;
    const y = randRough() * 256;
    const rad = 4 + randRough() * 16;
    const shade = 112 + Math.floor(randRough() * 48); // subtle velvety vs slightly dewy blotches
    const grad = rCtx.createRadialGradient(x, y, 0, x, y, rad);
    grad.addColorStop(0, `rgba(${shade},${shade},${shade},0.35)`);
    grad.addColorStop(1, `rgba(${shade},${shade},${shade},0)`);
    rCtx.fillStyle = grad;
    rCtx.beginPath();
    rCtx.arc(x, y, rad, 0, Math.PI * 2);
    rCtx.fill();
  }
  const skinRoughness = new THREE.CanvasTexture(roughCanvas);
  skinRoughness.wrapS = THREE.RepeatWrapping;
  skinRoughness.wrapT = THREE.RepeatWrapping;
  skinRoughness.repeat.set(3, 3);
  skinRoughness.anisotropy = maxAnisotropy;

  // 4. Soft radial contact shadow decal beneath bust/character
  const shCanvas = document.createElement('canvas');
  shCanvas.width = 256;
  shCanvas.height = 256;
  const shCtx = shCanvas.getContext('2d')!;
  const grad = shCtx.createRadialGradient(128, 128, 8, 128, 128, 124);
  grad.addColorStop(0, 'rgba(0,0,0,0.72)');
  grad.addColorStop(0.45, 'rgba(0,0,0,0.36)');
  grad.addColorStop(0.78, 'rgba(0,0,0,0.08)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  shCtx.fillStyle = grad;
  shCtx.fillRect(0, 0, 256, 256);
  const shadowMap = new THREE.CanvasTexture(shCanvas);

  return {
    clayBump,
    skinBump,
    skinRoughness,
    shadowMap,
    dispose: () => {
      clayBump.dispose();
      skinBump.dispose();
      skinRoughness.dispose();
      shadowMap.dispose();
    },
  };
}

/**
 * Generates an anatomically detailed eye albedo map with scleral veins,
 * crisp dark limbal ring, radial iris crypts, warm collarette halo,
 * and subtle upper-eyelid ambient shadow for lifelike depth.
 */
export function createEyeTexture(
  irisHex: string,
  maxAnisotropy: number
): THREE.CanvasTexture {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#e7e1da';
  ctx.fillRect(0, 0, size, size);

  const cx = size * 0.5;
  const cy = size * 0.5;

  // Warm off-white sclera transitioning softly pink toward corners
  const scleraGrad = ctx.createRadialGradient(cx, cy, size * 0.08, cx, cy, size * 0.45);
  scleraGrad.addColorStop(0, '#f0ece6');
  scleraGrad.addColorStop(0.32, '#e3dad2');
  scleraGrad.addColorStop(0.72, '#cfb6ad');
  scleraGrad.addColorStop(1, '#b7978e');
  ctx.fillStyle = scleraGrad;
  ctx.fillRect(0, 0, size, size);

  const rand = mulberry32(4242);
  ctx.lineCap = 'round';
  for (let i = 0; i < 42; i++) {
    const angle = rand() * Math.PI * 2;
    const startR = size * (0.14 + rand() * 0.05);
    const len = size * (0.09 + rand() * 0.14);
    ctx.strokeStyle = `rgba(176, 94, 92, ${0.09 + rand() * 0.13})`;
    ctx.lineWidth = 0.55 + rand() * 1.1;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(angle) * startR, cy + Math.sin(angle) * startR);
    const midA = angle + (rand() - 0.5) * 0.25;
    const midR = startR + len * 0.5;
    ctx.quadraticCurveTo(
      cx + Math.cos(midA) * midR,
      cy + Math.sin(midA) * midR,
      cx + Math.cos(angle + (rand() - 0.5) * 0.35) * (startR + len),
      cy + Math.sin(angle + (rand() - 0.5) * 0.35) * (startR + len)
    );
    ctx.stroke();
  }

  const irisR = size * 0.104;
  const limbalR = irisR * 1.06;

  const baseColor = new THREE.Color(irisHex);
  const darkIris = baseColor.clone().multiplyScalar(0.36);
  const lightIris = baseColor.clone().offsetHSL(0.025, 0.10, 0.22);
  const collarette = baseColor.clone().offsetHSL(0.05, 0.16, 0.12);

  const irisGrad = ctx.createRadialGradient(cx, cy, irisR * 0.18, cx, cy, limbalR);
  irisGrad.addColorStop(0, `#${lightIris.getHexString()}`);
  irisGrad.addColorStop(0.36, `#${collarette.getHexString()}`);
  irisGrad.addColorStop(0.62, irisHex);
  irisGrad.addColorStop(0.84, `#${darkIris.getHexString()}`);
  irisGrad.addColorStop(1, '#0e1014');

  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(0.68, 1.0);
  ctx.beginPath();
  ctx.arc(0, 0, limbalR, 0, Math.PI * 2);
  ctx.fillStyle = irisGrad;
  ctx.fill();

  // Deep radial iris stroma fibers & crypt highlights
  for (let i = 0; i < 200; i++) {
    const a = (i / 200) * Math.PI * 2 + (rand() - 0.5) * 0.03;
    const r0 = irisR * (0.26 + rand() * 0.12);
    const r1 = irisR * (0.74 + rand() * 0.20);
    ctx.strokeStyle =
      rand() > 0.42
        ? `rgba(255, 240, 210, ${0.14 + rand() * 0.18})`
        : `rgba(8, 10, 14, ${0.16 + rand() * 0.20})`;
    ctx.lineWidth = 0.65 + rand() * 1.0;
    ctx.beginPath();
    ctx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
    ctx.lineTo(Math.cos(a) * r1, Math.sin(a) * r1);
    ctx.stroke();
  }

  // Soft warm collarette ring around pupil
  ctx.beginPath();
  ctx.arc(0, 0, irisR * 0.52, 0, Math.PI * 2);
  ctx.strokeStyle = `rgba(255, 224, 175, 0.22)`;
  ctx.lineWidth = 2.0;
  ctx.stroke();

  // Deep crisp pupil
  const pupilR = irisR * 0.35;
  const pupilGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, pupilR * 1.18);
  pupilGrad.addColorStop(0, '#030405');
  pupilGrad.addColorStop(0.84, '#07090d');
  pupilGrad.addColorStop(1, 'rgba(7, 9, 13, 0)');
  ctx.beginPath();
  ctx.arc(0, 0, pupilR * 1.18, 0, Math.PI * 2);
  ctx.fillStyle = pupilGrad;
  ctx.fill();

  ctx.restore();

  // Subtle top eyelid cast shadow across upper eyeball arc for natural socket grounding
  const lidShadow = ctx.createLinearGradient(cx, cy - irisR * 1.15, cx, cy - irisR * 0.1);
  lidShadow.addColorStop(0, 'rgba(22, 16, 15, 0.42)');
  lidShadow.addColorStop(0.55, 'rgba(22, 16, 15, 0.14)');
  lidShadow.addColorStop(1, 'rgba(22, 16, 15, 0)');
  ctx.fillStyle = lidShadow;
  ctx.fillRect(cx - size * 0.22, cy - irisR * 1.35, size * 0.44, irisR * 1.35);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = maxAnisotropy;
  return texture;
}

export function createHeadMaterial(
  finish: MaterialFinish,
  skinToneHex: string,
  textures: ProceduralTextureSet
): THREE.Material {
  switch (finish) {
    case 'clay':
      return new THREE.MeshPhysicalMaterial({
        color: new THREE.Color('#c28969'),
        roughness: 0.72,
        metalness: 0.02,
        sheen: 0.18,
        sheenRoughness: 0.85,
        sheenColor: new THREE.Color('#f0c8b0'),
        bumpMap: textures.clayBump,
        bumpScale: 0.007,
        vertexColors: false,
      });

    case 'plaster':
      return new THREE.MeshStandardMaterial({
        color: new THREE.Color('#ddd9d1'),
        roughness: 0.80,
        metalness: 0.0,
        bumpMap: textures.clayBump,
        bumpScale: 0.0055,
        vertexColors: false,
      });

    case 'graphite':
      return new THREE.MeshStandardMaterial({
        color: new THREE.Color('#4d525c'),
        roughness: 0.54,
        metalness: 0.22,
        bumpMap: textures.clayBump,
        bumpScale: 0.005,
        vertexColors: false,
      });

    case 'bronze':
      return new THREE.MeshPhysicalMaterial({
        color: new THREE.Color('#a67f52'),
        roughness: 0.28,
        metalness: 0.88,
        clearcoat: 0.25,
        clearcoatRoughness: 0.35,
        bumpMap: textures.clayBump,
        bumpScale: 0.004,
        vertexColors: false,
      });

    case 'skin':
      return new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(skinToneHex),
        roughness: 0.92,
        roughnessMap: textures.skinRoughness,
        metalness: 0.0,
        clearcoat: 0.11,
        clearcoatRoughness: 0.56,
        sheen: 0.44,
        sheenRoughness: 0.72,
        sheenColor: new THREE.Color('#ffd8c4'),
        bumpMap: textures.skinBump,
        bumpScale: 0.005,
        vertexColors: true,
      });

    case 'normals':
      return new THREE.MeshNormalMaterial({
        flatShading: false,
      });
  }
}

export function createEyeMaterial(
  finish: MaterialFinish,
  eyeTexture: THREE.CanvasTexture
): THREE.Material {
  if (finish === 'normals') {
    return new THREE.MeshNormalMaterial({ flatShading: false });
  }
  if (finish === 'skin') {
    return new THREE.MeshPhysicalMaterial({
      map: eyeTexture,
      roughness: 0.06,
      metalness: 0.0,
      clearcoat: 1.0,
      clearcoatRoughness: 0.03,
      reflectivity: 1.0,
    });
  }
  const colorMap: Record<Exclude<MaterialFinish, 'skin' | 'normals'>, string> = {
    clay: '#c89274',
    plaster: '#e3dfd7',
    graphite: '#575d68',
    bronze: '#b48c5d',
  };
  const roughMap: Record<Exclude<MaterialFinish, 'skin' | 'normals'>, number> = {
    clay: 0.38,
    plaster: 0.44,
    graphite: 0.30,
    bronze: 0.15,
  };
  const metalMap: Record<Exclude<MaterialFinish, 'skin' | 'normals'>, number> = {
    clay: 0.04,
    plaster: 0.0,
    graphite: 0.32,
    bronze: 0.92,
  };

  return new THREE.MeshStandardMaterial({
    color: new THREE.Color(colorMap[finish]),
    roughness: roughMap[finish],
    metalness: metalMap[finish],
  });
}

export function createHairMaterial(
  finish: MaterialFinish,
  hairHex: string
): THREE.Material {
  if (finish === 'normals') {
    return new THREE.MeshNormalMaterial({ flatShading: false });
  }
  if (finish === 'skin') {
    return new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(hairHex),
      roughness: 0.56,
      metalness: 0.04,
      sheen: 0.45,
      sheenRoughness: 0.5,
      sheenColor: new THREE.Color(hairHex).offsetHSL(0, 0, 0.22),
      side: THREE.DoubleSide,
    });
  }
  const sculptTint: Record<Exclude<MaterialFinish, 'skin' | 'normals'>, string> = {
    clay: '#86563d',
    plaster: '#b5afa5',
    graphite: '#292d34',
    bronze: '#654b2e',
  };
  return new THREE.MeshStandardMaterial({
    color: new THREE.Color(sculptTint[finish]),
    roughness: finish === 'bronze' ? 0.32 : 0.68,
    metalness: finish === 'bronze' ? 0.85 : 0.06,
    side: THREE.DoubleSide,
  });
}
