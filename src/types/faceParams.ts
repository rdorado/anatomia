export type GenderPresentation = 'feminine' | 'androgynous' | 'masculine';

export type HumanSculptMode = 'face' | 'body' | 'surface';

export type SculptMode = HumanSculptMode | (string & {});

export type MaterialFinish =
  | 'clay'
  | 'plaster'
  | 'graphite'
  | 'skin'
  | 'bronze'
  | 'normals';

export type MeshResolution = 'low' | 'medium' | 'high';

export type CameraViewId =
  | 'threeQuarter'
  | 'front'
  | 'profile'
  | 'back'
  | 'top';

export type FaceCategory =
  | 'identity'
  | 'cranium'
  | 'eyes'
  | 'brows'
  | 'nose'
  | 'mouth'
  | 'ears'
  | 'neck';

export type BodyCategory = 'build' | 'torso' | 'arms' | 'legs';

export type ControlCategory = FaceCategory | BodyCategory | 'surface' | (string & {});

export interface FaceParams {
  // Identity
  gender: number; // -1 feminine .. 0 androgynous .. +1 masculine
  age: number; // 0 young .. 1 mature
  headScaleX: number;
  headScaleY: number;
  headScaleZ: number;

  // Cranium, Cheekbones, Jaw & Chin
  foreheadHeight: number;
  foreheadSlope: number;
  cheekboneHeight: number;
  cheekboneWidth: number;
  cheekFullness: number;
  jawWidth: number;
  jawAngle: number;
  chinWidth: number;
  chinHeight: number;
  chinProjection: number;

  // Eyes & Eyelashes
  eyeSize: number;
  eyeSpacing: number;
  eyeHeight: number;
  eyeDepth: number;
  eyeTilt: number;
  eyelidOpenness: number;
  lashLength: number; // 0..1
  lashDensity: number; // 0..1
  lashCurl: number; // 0..1

  // Eyebrows
  browHeight: number;
  browRidge: number;
  browThickness: number; // 0..1
  browArch: number; // -1 flat .. +1 high arch
  browLength: number; // -1 short .. +1 long
  browAngle: number; // -1 concerned/upturned .. +1 fierce/angled

  // Nose
  noseLength: number;
  noseWidth: number;
  noseBridge: number;
  noseBump: number;
  noseTipSize: number;
  noseTipAngle: number;
  nostrilFlare: number;
  nostrilSize: number;

  // Mouth & Lips
  mouthWidth: number;
  mouthHeight: number;
  lipFullness: number;
  upperLipFullness: number; // -1..1 independent upper lip thickness
  upperLipShape: number;
  lowerLipFullness: number;
  mouthCurve: number;
  mouthProtrusion: number;
  philtrumDepth: number;

  // Ears
  earSize: number;
  earHeight: number;
  earAngle: number;
  earLobeSize: number;
  earPoint: number;

  // Neck & Bust
  neckLength: number;
  neckWidth: number;
  neckDepth: number;
  adamsApple: number;
  shoulderWidth: number;
  collarbone: number;
}

export interface BodyParams {
  // Build
  height: number; // -1 short .. +1 tall
  muscleTone: number; // 0 soft .. 1 athletic/defined
  bodyWeight: number; // -1 slender .. +1 fuller

  // Torso
  torsoLength: number; // -1..1
  chestSize: number; // -1..1 (ribcage & pectoral volume)
  bustSize: number; // 0..1 (feminine/sculpted chest fullness)
  waistWidth: number; // -1..1
  hipWidth: number; // -1..1
  abdomenDepth: number; // -1..1
  gluteVolume: number; // -1..1

  // Arms & Hands
  armLength: number; // -1..1
  armThickness: number; // -1..1
  bicepSize: number; // -1..1
  forearmSize: number; // -1..1
  handSize: number; // -1..1

  // Legs & Feet
  legLength: number; // -1..1
  thighThickness: number; // -1..1
  calfSize: number; // -1..1
  stanceWidth: number; // -1..1
  footSize: number; // -1..1
}

export interface CharacterParams {
  face: FaceParams;
  body: BodyParams;
}

export interface SliderDefinition<T = FaceParams> {
  key: keyof T;
  label: string;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  leftLabel?: string;
  rightLabel?: string;
}

export interface CharacterPreset {
  id: string;
  name: string;
  subtitle: string;
  face: FaceParams;
  body: BodyParams;
  custom?: boolean;
}

export interface MaterialAppearance {
  finish: MaterialFinish;
  skinTone: string;
  irisColor: string;
  hairColor: string;
  lipColor: string;
  lipIntensity: number; // 0..1 tint opacity on lips
  wireframe: boolean;
  showEyes: boolean;
  showEars: boolean;
  showBrows: boolean;
  showLashes: boolean;
  showBody: boolean;
}

export const DEFAULT_FACE_PARAMS: FaceParams = {
  gender: 0,
  age: 0.14,
  headScaleX: 0,
  headScaleY: 0,
  headScaleZ: 0,

  foreheadHeight: 0,
  foreheadSlope: 0,
  cheekboneHeight: 0.08,
  cheekboneWidth: 0,
  cheekFullness: 0,
  jawWidth: 0,
  jawAngle: 0,
  chinWidth: 0,
  chinHeight: 0,
  chinProjection: 0,

  eyeSize: 0.04,
  eyeSpacing: 0,
  eyeHeight: 0,
  eyeDepth: 0,
  eyeTilt: 0.05,
  eyelidOpenness: 0.05,
  lashLength: 0.42,
  lashDensity: 0.55,
  lashCurl: 0.5,

  browHeight: 0,
  browRidge: 0,
  browThickness: 0.48,
  browArch: 0.18,
  browLength: 0.05,
  browAngle: 0.05,

  noseLength: 0,
  noseWidth: 0,
  noseBridge: 0,
  noseBump: 0,
  noseTipSize: 0,
  noseTipAngle: 0,
  nostrilFlare: 0,
  nostrilSize: 0,

  mouthWidth: 0,
  mouthHeight: 0,
  lipFullness: 0.08,
  upperLipFullness: 0.06,
  upperLipShape: 0.15,
  lowerLipFullness: 0.1,
  mouthCurve: 0.1,
  mouthProtrusion: 0,
  philtrumDepth: 0.15,

  earSize: 0,
  earHeight: 0,
  earAngle: 0,
  earLobeSize: 0,
  earPoint: 0,

  neckLength: 0,
  neckWidth: 0,
  neckDepth: 0,
  adamsApple: 0,
  shoulderWidth: 0,
  collarbone: 0.18,
};

export const DEFAULT_BODY_PARAMS: BodyParams = {
  height: 0,
  muscleTone: 0.35,
  bodyWeight: 0,

  torsoLength: 0,
  chestSize: 0,
  bustSize: 0.18,
  waistWidth: 0,
  hipWidth: 0,
  abdomenDepth: 0,
  gluteVolume: 0.1,

  armLength: 0,
  armThickness: 0,
  bicepSize: 0,
  forearmSize: 0,
  handSize: 0,

  legLength: 0,
  thighThickness: 0,
  calfSize: 0,
  stanceWidth: 0,
  footSize: 0,
};

export const FACE_SLIDERS: Record<FaceCategory, SliderDefinition<FaceParams>[]> = {
  identity: [
    { key: 'gender', label: 'Gender Expression', min: -1, max: 1, step: 0.01, defaultValue: 0, leftLabel: 'Feminine', rightLabel: 'Masculine' },
    { key: 'age', label: 'Maturity', min: 0, max: 1, step: 0.01, defaultValue: 0.14, leftLabel: 'Youthful', rightLabel: 'Mature' },
    { key: 'headScaleX', label: 'Face Width', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'headScaleY', label: 'Face Length', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'headScaleZ', label: 'Skull Depth', min: -1, max: 1, step: 0.01, defaultValue: 0 },
  ],
  cranium: [
    { key: 'foreheadHeight', label: 'Forehead Height', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'foreheadSlope', label: 'Forehead Slope', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'cheekboneHeight', label: 'Cheekbone Height', min: -1, max: 1, step: 0.01, defaultValue: 0.08 },
    { key: 'cheekboneWidth', label: 'Cheekbone Width', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'cheekFullness', label: 'Cheek Fullness', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'jawWidth', label: 'Jaw Width', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'jawAngle', label: 'Jaw Angle', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'chinWidth', label: 'Chin Width', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'chinHeight', label: 'Chin Height', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'chinProjection', label: 'Chin Projection', min: -1, max: 1, step: 0.01, defaultValue: 0 },
  ],
  eyes: [
    { key: 'eyeSize', label: 'Eye Size', min: -1, max: 1, step: 0.01, defaultValue: 0.04 },
    { key: 'eyeSpacing', label: 'Eye Spacing', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'eyeHeight', label: 'Eye Height', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'eyeDepth', label: 'Socket Depth', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'eyeTilt', label: 'Canthal Tilt', min: -1, max: 1, step: 0.01, defaultValue: 0.05 },
    { key: 'eyelidOpenness', label: 'Lid Openness', min: -1, max: 1, step: 0.01, defaultValue: 0.05 },
    { key: 'lashLength', label: 'Lash Length', min: 0, max: 1, step: 0.01, defaultValue: 0.42 },
    { key: 'lashDensity', label: 'Lash Volume', min: 0, max: 1, step: 0.01, defaultValue: 0.55 },
    { key: 'lashCurl', label: 'Lash Curl', min: 0, max: 1, step: 0.01, defaultValue: 0.5 },
  ],
  brows: [
    { key: 'browHeight', label: 'Brow Height', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'browRidge', label: 'Brow Bone', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'browThickness', label: 'Thickness', min: 0, max: 1, step: 0.01, defaultValue: 0.48 },
    { key: 'browArch', label: 'Arch', min: -1, max: 1, step: 0.01, defaultValue: 0.18 },
    { key: 'browLength', label: 'Length', min: -1, max: 1, step: 0.01, defaultValue: 0.05 },
    { key: 'browAngle', label: 'Slope Angle', min: -1, max: 1, step: 0.01, defaultValue: 0.05 },
  ],
  nose: [
    { key: 'noseLength', label: 'Nose Length', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'noseWidth', label: 'Bridge Width', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'noseBridge', label: 'Bridge Height', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'noseBump', label: 'Dorsal Curve', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'noseTipSize', label: 'Tip Volume', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'noseTipAngle', label: 'Tip Upturn', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'nostrilFlare', label: 'Nostril Flare', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'nostrilSize', label: 'Nostril Depth', min: -1, max: 1, step: 0.01, defaultValue: 0 },
  ],
  mouth: [
    { key: 'mouthWidth', label: 'Mouth Width', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'mouthHeight', label: 'Mouth Height', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'lipFullness', label: 'Lip Fullness', min: -1, max: 1, step: 0.01, defaultValue: 0.08 },
    { key: 'upperLipFullness', label: 'Upper Lip', min: -1, max: 1, step: 0.01, defaultValue: 0.06 },
    { key: 'lowerLipFullness', label: 'Lower Lip', min: -1, max: 1, step: 0.01, defaultValue: 0.1 },
    { key: 'upperLipShape', label: "Cupid's Bow", min: -1, max: 1, step: 0.01, defaultValue: 0.15 },
    { key: 'mouthCurve', label: 'Corner Curve', min: -1, max: 1, step: 0.01, defaultValue: 0.1 },
    { key: 'mouthProtrusion', label: 'Projection', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'philtrumDepth', label: 'Philtrum', min: -1, max: 1, step: 0.01, defaultValue: 0.15 },
  ],
  ears: [
    { key: 'earSize', label: 'Ear Size', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'earHeight', label: 'Ear Position', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'earAngle', label: 'Ear Flare', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'earLobeSize', label: 'Earlobe Size', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'earPoint', label: 'Helix Point', min: 0, max: 1, step: 0.01, defaultValue: 0 },
  ],
  neck: [
    { key: 'neckLength', label: 'Neck Length', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'neckWidth', label: 'Neck Width', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'neckDepth', label: 'Neck Depth', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'adamsApple', label: "Adam's Apple", min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'shoulderWidth', label: 'Shoulder Width', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'collarbone', label: 'Collarbone', min: -1, max: 1, step: 0.01, defaultValue: 0.18 },
  ],
};

export const BODY_SLIDERS: Record<BodyCategory, SliderDefinition<BodyParams>[]> = {
  build: [
    { key: 'height', label: 'Height', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'muscleTone', label: 'Muscle Tone', min: 0, max: 1, step: 0.01, defaultValue: 0.35 },
    { key: 'bodyWeight', label: 'Body Mass', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'stanceWidth', label: 'Stance Width', min: -1, max: 1, step: 0.01, defaultValue: 0 },
  ],
  torso: [
    { key: 'torsoLength', label: 'Torso Length', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'chestSize', label: 'Chest Volume', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'bustSize', label: 'Bust Fullness', min: 0, max: 1, step: 0.01, defaultValue: 0.18 },
    { key: 'waistWidth', label: 'Waist Width', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'hipWidth', label: 'Hip Width', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'abdomenDepth', label: 'Abdomen Depth', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'gluteVolume', label: 'Glute Volume', min: -1, max: 1, step: 0.01, defaultValue: 0.1 },
  ],
  arms: [
    { key: 'armLength', label: 'Arm Length', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'armThickness', label: 'Arm Thickness', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'bicepSize', label: 'Upper Arm', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'forearmSize', label: 'Forearm', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'handSize', label: 'Hand Size', min: -1, max: 1, step: 0.01, defaultValue: 0 },
  ],
  legs: [
    { key: 'legLength', label: 'Leg Length', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'thighThickness', label: 'Thigh Width', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'calfSize', label: 'Calf Volume', min: -1, max: 1, step: 0.01, defaultValue: 0 },
    { key: 'footSize', label: 'Foot Size', min: -1, max: 1, step: 0.01, defaultValue: 0 },
  ],
};

export const BUILT_IN_PRESETS: CharacterPreset[] = [
  {
    id: 'balanced',
    name: 'Androgynous',
    subtitle: 'Neutral baseline',
    face: { ...DEFAULT_FACE_PARAMS },
    body: { ...DEFAULT_BODY_PARAMS },
  },
  {
    id: 'feminine',
    name: 'Feminine',
    subtitle: 'Soft high cheeks & hourglass',
    face: {
      ...DEFAULT_FACE_PARAMS,
      gender: -0.92,
      age: 0.1,
      headScaleX: -0.08,
      cheekboneHeight: 0.32,
      cheekboneWidth: 0.12,
      cheekFullness: 0.14,
      jawWidth: -0.22,
      jawAngle: -0.32,
      chinWidth: -0.22,
      chinProjection: 0.0,
      eyeSize: 0.22,
      eyeTilt: 0.28,
      eyelidOpenness: 0.18,
      lashLength: 0.72,
      lashDensity: 0.78,
      lashCurl: 0.75,
      browHeight: 0.24,
      browRidge: -0.32,
      browThickness: 0.38,
      browArch: 0.52,
      browLength: 0.12,
      noseWidth: -0.25,
      noseBridge: -0.1,
      noseTipSize: -0.16,
      noseTipAngle: 0.28,
      noseBump: -0.18,
      lipFullness: 0.35,
      upperLipShape: 0.42,
      lowerLipFullness: 0.28,
      mouthCurve: 0.16,
      neckWidth: -0.2,
      adamsApple: -0.5,
      shoulderWidth: -0.28,
      collarbone: 0.35,
    },
    body: {
      ...DEFAULT_BODY_PARAMS,
      height: -0.18,
      muscleTone: 0.28,
      bodyWeight: -0.05,
      chestSize: -0.18,
      bustSize: 0.68,
      waistWidth: -0.38,
      hipWidth: 0.42,
      gluteVolume: 0.45,
      armThickness: -0.25,
      bicepSize: -0.22,
      forearmSize: -0.22,
      handSize: -0.22,
      thighThickness: 0.18,
      calfSize: -0.06,
      footSize: -0.24,
    },
  },
  {
    id: 'masculine',
    name: 'Masculine',
    subtitle: 'Broad shoulders & strong jaw',
    face: {
      ...DEFAULT_FACE_PARAMS,
      gender: 0.92,
      age: 0.26,
      headScaleX: 0.1,
      foreheadSlope: 0.22,
      cheekboneWidth: 0.12,
      cheekFullness: -0.14,
      jawWidth: 0.36,
      jawAngle: 0.48,
      chinWidth: 0.32,
      chinHeight: 0.16,
      chinProjection: 0.18,
      eyeDepth: 0.26,
      eyelidOpenness: -0.1,
      lashLength: 0.24,
      lashDensity: 0.35,
      lashCurl: 0.22,
      browHeight: -0.2,
      browRidge: 0.48,
      browThickness: 0.72,
      browArch: -0.15,
      browAngle: 0.32,
      noseLength: 0.16,
      noseWidth: 0.2,
      noseBridge: 0.32,
      noseBump: 0.2,
      nostrilFlare: 0.14,
      lipFullness: -0.14,
      mouthWidth: 0.14,
      neckWidth: 0.34,
      neckDepth: 0.22,
      adamsApple: 0.65,
      shoulderWidth: 0.38,
    },
    body: {
      ...DEFAULT_BODY_PARAMS,
      height: 0.28,
      muscleTone: 0.68,
      bodyWeight: 0.12,
      chestSize: 0.42,
      bustSize: 0.0,
      waistWidth: 0.12,
      hipWidth: -0.22,
      gluteVolume: 0.05,
      armThickness: 0.36,
      bicepSize: 0.45,
      forearmSize: 0.32,
      handSize: 0.22,
      thighThickness: 0.22,
      calfSize: 0.24,
      footSize: 0.22,
    },
  },
  {
    id: 'athletic',
    name: 'Athletic',
    subtitle: 'Lean sculpted physique',
    face: {
      ...DEFAULT_FACE_PARAMS,
      gender: 0.32,
      age: 0.18,
      cheekboneHeight: 0.38,
      cheekFullness: -0.25,
      jawWidth: 0.22,
      jawAngle: 0.34,
      chinProjection: 0.16,
      browThickness: 0.56,
      browArch: 0.1,
      browAngle: 0.22,
      lashLength: 0.36,
      noseBridge: 0.28,
      lipFullness: 0.06,
      neckWidth: 0.18,
      shoulderWidth: 0.28,
      collarbone: 0.4,
    },
    body: {
      ...DEFAULT_BODY_PARAMS,
      height: 0.22,
      muscleTone: 0.92,
      bodyWeight: -0.22,
      chestSize: 0.28,
      bustSize: 0.12,
      waistWidth: -0.26,
      hipWidth: -0.08,
      abdomenDepth: -0.25,
      gluteVolume: 0.32,
      armThickness: 0.24,
      bicepSize: 0.36,
      forearmSize: 0.26,
      legLength: 0.16,
      thighThickness: 0.18,
      calfSize: 0.34,
    },
  },
  {
    id: 'editorial',
    name: 'Editorial',
    subtitle: 'Tall slender silhouette',
    face: {
      ...DEFAULT_FACE_PARAMS,
      gender: -0.45,
      age: 0.16,
      headScaleX: -0.14,
      headScaleY: 0.14,
      cheekboneHeight: 0.56,
      cheekboneWidth: 0.34,
      cheekFullness: -0.38,
      jawWidth: -0.08,
      jawAngle: 0.3,
      chinWidth: -0.26,
      eyeTilt: 0.42,
      lashLength: 0.85,
      lashDensity: 0.85,
      lashCurl: 0.82,
      browHeight: 0.24,
      browArch: 0.65,
      browThickness: 0.44,
      noseWidth: -0.22,
      noseBridge: 0.25,
      lipFullness: 0.42,
      upperLipShape: 0.48,
      neckLength: 0.26,
      collarbone: 0.52,
    },
    body: {
      ...DEFAULT_BODY_PARAMS,
      height: 0.48,
      muscleTone: 0.24,
      bodyWeight: -0.45,
      torsoLength: 0.12,
      chestSize: -0.28,
      bustSize: 0.35,
      waistWidth: -0.45,
      hipWidth: 0.14,
      armLength: 0.18,
      armThickness: -0.36,
      legLength: 0.36,
      thighThickness: -0.26,
      calfSize: -0.22,
    },
  },
  {
    id: 'sylvan',
    name: 'Pointed',
    subtitle: 'Stylized fantasy profile',
    face: {
      ...DEFAULT_FACE_PARAMS,
      gender: -0.55,
      age: 0.05,
      headScaleX: -0.1,
      headScaleY: 0.12,
      cheekboneHeight: 0.45,
      cheekFullness: -0.24,
      jawWidth: -0.28,
      chinWidth: -0.32,
      eyeSize: 0.34,
      eyeSpacing: 0.14,
      eyeTilt: 0.42,
      lashLength: 0.78,
      lashDensity: 0.7,
      lashCurl: 0.72,
      browHeight: 0.28,
      browArch: 0.42,
      browThickness: 0.32,
      noseWidth: -0.28,
      noseBridge: 0.2,
      noseTipAngle: 0.2,
      lipFullness: 0.2,
      earSize: 0.36,
      earAngle: 0.3,
      earPoint: 0.96,
      neckLength: 0.24,
      neckWidth: -0.16,
    },
    body: {
      ...DEFAULT_BODY_PARAMS,
      height: 0.32,
      muscleTone: 0.32,
      bodyWeight: -0.36,
      bustSize: 0.42,
      waistWidth: -0.38,
      hipWidth: 0.18,
      armLength: 0.16,
      armThickness: -0.32,
      legLength: 0.28,
      thighThickness: -0.18,
    },
  },
];

export const MATERIAL_OPTIONS: {
  id: MaterialFinish;
  label: string;
  swatch: string;
}[] = [
  { id: 'clay', label: 'Terracotta', swatch: '#b98263' },
  { id: 'plaster', label: 'Plaster', swatch: '#dcd8d0' },
  { id: 'skin', label: 'Skin', swatch: '#d7a98b' },
  { id: 'graphite', label: 'Graphite', swatch: '#4a4f59' },
  { id: 'bronze', label: 'Bronze', swatch: '#9c784d' },
  { id: 'normals', label: 'Normals', swatch: 'linear-gradient(135deg, #7c8cff 0%, #5ce0a8 50%, #ff8296 100%)' },
];

export const SKIN_TONES: { id: string; label: string; hex: string }[] = [
  { id: 'porcelain', label: 'Porcelain', hex: '#e9c8b4' },
  { id: 'warm-fair', label: 'Warm Fair', hex: '#dfae8e' },
  { id: 'olive', label: 'Olive', hex: '#c8926d' },
  { id: 'bronze', label: 'Golden', hex: '#a86e48' },
  { id: 'umber', label: 'Deep Umber', hex: '#734730' },
  { id: 'espresso', label: 'Espresso', hex: '#4f3021' },
];

export const IRIS_COLORS: { id: string; label: string; hex: string }[] = [
  { id: 'hazel', label: 'Hazel', hex: '#6e5b36' },
  { id: 'amber', label: 'Amber', hex: '#945b2b' },
  { id: 'brown', label: 'Brown', hex: '#3d281a' },
  { id: 'slate', label: 'Slate Blue', hex: '#4d6f89' },
  { id: 'green', label: 'Sage Green', hex: '#4b6d55' },
  { id: 'grey', label: 'Steel Grey', hex: '#6d7780' },
];

export const HAIR_COLORS: { id: string; label: string; hex: string }[] = [
  { id: 'black', label: 'Obsidian', hex: '#1e1a18' },
  { id: 'espresso', label: 'Espresso', hex: '#38271f' },
  { id: 'chestnut', label: 'Chestnut', hex: '#5c3825' },
  { id: 'auburn', label: 'Auburn', hex: '#7a3e28' },
  { id: 'blonde', label: 'Ash Blonde', hex: '#9e8462' },
  { id: 'silver', label: 'Silver', hex: '#9ca1a8' },
];

export const LIP_COLORS: { id: string; label: string; hex: string }[] = [
  { id: 'natural', label: 'Natural Rose', hex: '#b66c65' },
  { id: 'peach', label: 'Soft Peach', hex: '#c8806d' },
  { id: 'mauve', label: 'Dusty Mauve', hex: '#9a5b64' },
  { id: 'terracotta', label: 'Terracotta', hex: '#a44d3e' },
  { id: 'coral', label: 'Coral', hex: '#c65a52' },
  { id: 'berry', label: 'Berry', hex: '#7d3042' },
  { id: 'crimson', label: 'Classic Red', hex: '#912328' },
  { id: 'plum', label: 'Deep Plum', hex: '#5a2434' },
];

export function getGenderLabel(gender: number): GenderPresentation {
  if (gender <= -0.25) return 'feminine';
  if (gender >= 0.25) return 'masculine';
  return 'androgynous';
}
