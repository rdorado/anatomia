import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { RectAreaLightUniformsLib } from 'three/examples/jsm/lights/RectAreaLightUniformsLib.js';
import {
  BodyParams,
  CameraViewId,
  FaceParams,
  MaterialAppearance,
  MeshResolution,
} from '../types/faceParams';
import {
  DecodedComponentMeshPart,
  DecodedModelMesh,
  MeshTransform,
  ModelCompatibilityError,
  ModelDetail,
  ModelParameterValue,
  generateModelMesh,
} from '../api/backendClient';
import {
  ProceduralTextureSet,
  createEyeMaterial,
  createEyeTexture,
  createHairMaterial,
  createHeadMaterial,
  createProceduralTextures,
} from '../three/materials';
import { createAsyncRequestGuard } from '../workspaces/sculpt/modelParameters';
import {
  ViewportMaterialSlot,
  buildGenerationCacheKey,
  buildModelGenerationRequest,
  isHumanCompatibleModel,
  resolvePartMaterialSlot,
  validateDecodedModelCompatibility,
} from '../workspaces/sculpt/modelGeneration';
import {
  type ModelBoundsSummary,
  type ViewportClipAndLightRange,
  computeBoundsCameraPose,
  computeDecodedModelBounds,
  computeViewportClipAndLightRange,
} from '../workspaces/sculpt/cameraFraming';
import {
  type ModelSelectionError,
  createDefaultAppearance,
} from '../workspaces/modelSelectionState';
import {
  buildDeveloperPreviewCacheKey,
  buildDeveloperPreviewRequest,
  computeDeveloperCameraPose,
  computeVisibleDeveloperBounds,
  isDeveloperPartVisible,
  shouldPreserveDeveloperCamera,
  validateVisibleComponentsPresent,
} from '../workspaces/developer/developerPreview';
import { doesParameterSchemaChangeAffectPreview } from '../workspaces/developer/draftParameters';
import {
  DEFAULT_DEVELOPER_VISUALIZATION_MODE,
  buildTopologyEdgeGeometry,
  resolveVertexPointSize,
  resolveVisualizationVisibility,
  type DeveloperVisualizationMode,
} from '../workspaces/developer/developerTopology';
import {
  DEFAULT_IMPORTED_MESH_VIS_OPTIONS,
  type DecodedImportedMeshPreview,
  type DeveloperPreviewSource,
  type ImportedMeshVisualizationOptions,
} from '../workspaces/developer/importedMeshPreview';
import type { GeometrySelectionState } from '../workspaces/developer/geometrySelection';
import {
  createViewportPickPointerTracker,
  pickImportedMeshElement,
  type GeometryPickResult,
  type GeometrySelectionModifierMode,
} from '../workspaces/developer/geometryPicking';
import {
  GEOMETRY_SELECTION_OVERLAY_COLORS,
  buildGeometrySelectionOverlayBundle,
  type GeometrySelectionOverlayBundle,
} from '../workspaces/developer/geometrySelectionOverlay';

import {
  DEFAULT_SCULPT_VIEWPORT_CONFIG,
  type ViewportConfiguration,
  type WorkspaceId,
} from '../workspaces/WorkspaceTypes';

export interface MeshStats {
  vertices: number;
  triangles: number;
}

interface Viewport3DProps {
  modelId?: string;
  modelDetail?: ModelDetail | null;
  selectionError?: ModelSelectionError | null;
  previewModelId?: string | null;
  previewModelDetail?: ModelDetail | null;
  previewOverrideMesh?: DecodedModelMesh | null;
  previewSelectionError?: ModelSelectionError | null;
  previewVisibleComponentIds?: readonly string[];
  previewActiveComponentId?: string | null;
  previewComponentError?: string | null;
  previewFrameTrigger?: number;
  previewPreserveCameraModelId?: string | null;
  previewVisualizationMode?: DeveloperVisualizationMode;
  previewShowVertices?: boolean;
  previewSource?: DeveloperPreviewSource;
  importedAssetPreview?: DecodedImportedMeshPreview | null;
  importedVisualizationOptions?: ImportedMeshVisualizationOptions;
  importedFrameTrigger?: number;
  geometrySelection?: GeometrySelectionState;
  geometryPickingEnabled?: boolean;
  onGeometryPickResult?: (
    result: GeometryPickResult,
    modifierMode?: GeometrySelectionModifierMode
  ) => void;
  face: FaceParams;
  body: BodyParams;
  extraValues?: Record<string, ModelParameterValue>;
  parameterValues?: Record<string, ModelParameterValue>;
  appearance: MaterialAppearance;
  resolution: MeshResolution;
  cameraView: CameraViewId;
  cameraTrigger: number;
  dockOpen: boolean;
  viewportConfig?: ViewportConfiguration;
  onStatsChange?: (stats: MeshStats, modelId?: string) => void;
}

// Portrait 85mm-feel framing presets (distance ~4.9 units at 34 deg FOV)
const HEAD_CAMERA_PRESETS: Record<
  CameraViewId,
  { pos: [number, number, number]; targetY: number }
> = {
  threeQuarter: { pos: [2.55, 0.55, 4.15], targetY: -0.25 },
  front: { pos: [0, 0.28, 4.85], targetY: -0.25 },
  profile: { pos: [4.85, 0.25, 0.08], targetY: -0.25 },
  back: { pos: [-0.25, 0.35, -4.9], targetY: -0.22 },
  top: { pos: [0.05, 4.55, 1.85], targetY: 0.25 },
};

// Full-body studio framing presets (character spans ~15 units from soleY ≈ -13.6 to crown ≈ +1.6)
const BODY_CAMERA_PRESETS: Record<
  CameraViewId,
  { pos: [number, number, number]; targetY: number }
> = {
  threeQuarter: { pos: [14.5, -2.8, 25.5], targetY: -6.1 },
  front: { pos: [0, -4.2, 29.5], targetY: -6.1 },
  profile: { pos: [29.5, -4.2, 0.4], targetY: -6.1 },
  back: { pos: [-1.5, -3.5, -29.5], targetY: -6.1 },
  top: { pos: [0.5, 22.0, 11.5], targetY: -5.2 },
};

const _targetPos = new THREE.Vector3();
const _targetLook = new THREE.Vector3();

function detectSoftwareGL(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) || '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

export default function Viewport3D({
  modelId = 'human',
  modelDetail = null,
  selectionError = null,
  previewModelId = null,
  previewModelDetail = null,
  previewOverrideMesh = null,
  previewSelectionError = null,
  previewVisibleComponentIds = [],
  previewActiveComponentId = null,
  previewComponentError = null,
  previewFrameTrigger = 0,
  previewPreserveCameraModelId = null,
  previewVisualizationMode = DEFAULT_DEVELOPER_VISUALIZATION_MODE,
  previewShowVertices = true,
  previewSource = 'procedural',
  importedAssetPreview = null,
  importedVisualizationOptions = DEFAULT_IMPORTED_MESH_VIS_OPTIONS,
  importedFrameTrigger = 0,
  geometrySelection,
  geometryPickingEnabled = false,
  onGeometryPickResult,
  face,
  body,
  extraValues,
  parameterValues,
  appearance,
  resolution,
  cameraView,
  cameraTrigger,
  dockOpen,
  viewportConfig = DEFAULT_SCULPT_VIEWPORT_CONFIG,
  onStatsChange,
}: Viewport3DProps) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [contextLost, setContextLost] = useState(false);
  const [backendError, setBackendError] = useState<string | null>(null);
  const [developerPreviewError, setDeveloperPreviewError] = useState<string | null>(null);

  const apiRef = useRef<{
    rebuildGeometry: (immediate?: boolean) => void;
    syncDeveloperPreview: () => void;
    syncDeveloperActiveHighlight: () => void;
    syncDeveloperVisualization: () => void;
    reframeDeveloperPreview: () => void;
    syncImportedAssetPreview: () => void;
    syncImportedSelectionOverlay: () => void;
    reframeImportedAssetPreview: () => void;
    updateAppearance: (app: MaterialAppearance) => void;
    setCameraPreset: (view: CameraViewId, isDockOpen: boolean, isBody: boolean) => void;
    setDockOffset: (isDockOpen: boolean, isBody: boolean) => void;
    applyViewportConfig: (cfg: ViewportConfiguration) => void;
  } | null>(null);

  const onStatsRef = useRef(onStatsChange);
  onStatsRef.current = onStatsChange;

  const onGeometryPickResultRef = useRef(onGeometryPickResult);
  onGeometryPickResultRef.current = onGeometryPickResult;

  const latestPropsRef = useRef({
    modelId,
    modelDetail,
    selectionError,
    previewModelId,
    previewModelDetail,
    previewOverrideMesh,
    previewSelectionError,
    previewVisibleComponentIds,
    previewActiveComponentId,
    previewComponentError,
    previewPreserveCameraModelId,
    previewVisualizationMode,
    previewShowVertices,
    previewSource,
    importedAssetPreview,
    importedVisualizationOptions,
    geometrySelection,
    geometryPickingEnabled,
    face,
    body,
    extraValues,
    parameterValues,
    appearance,
    resolution,
    dockOpen,
    cameraView,
    viewportConfig,
  });
  latestPropsRef.current = {
    modelId,
    modelDetail,
    selectionError,
    previewModelId,
    previewModelDetail,
    previewOverrideMesh,
    previewSelectionError,
    previewVisibleComponentIds,
    previewActiveComponentId,
    previewComponentError,
    previewPreserveCameraModelId,
    previewVisualizationMode,
    previewShowVertices,
    previewSource,
    importedAssetPreview,
    importedVisualizationOptions,
    geometrySelection,
    geometryPickingEnabled,
    face,
    body,
    extraValues,
    parameterValues,
    appearance,
    resolution,
    dockOpen,
    cameraView,
    viewportConfig,
  };

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const isSoftwareGl = detectSoftwareGL();
    const width = container.clientWidth || window.innerWidth;
    const height = container.clientHeight || window.innerHeight;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#141518');
    const fog = new THREE.FogExp2('#141518', 0.055);
    scene.fog = fog;

    const camera = new THREE.PerspectiveCamera(34, width / height, 0.1, 160);
    const initialPreset = HEAD_CAMERA_PRESETS.threeQuarter;
    camera.position.set(...initialPreset.pos);

    const renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance',
      alpha: false,
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    const canvas = renderer.domElement;
    canvas.style.display = 'block';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.setAttribute('aria-label', 'Interactive 3D character mesh viewport');
    container.appendChild(canvas);

    // Zero-dependency procedural studio environment reflections
    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    const envTex = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;
    pmremGenerator.dispose();

    // Balanced warm/cool 3-point sculpting studio lighting rig
    const hemiLight = new THREE.HemisphereLight(0xbccae0, 0x332722, 0.58);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xffeedc, 2.35);
    keyLight.position.set(3.4, 4.2, 4.0);
    if (!isSoftwareGl) {
      keyLight.castShadow = true;
      keyLight.shadow.mapSize.set(1024, 1024);
      keyLight.shadow.camera.near = 1;
      keyLight.shadow.camera.far = 20;
      const d = 2.6;
      keyLight.shadow.camera.left = -d;
      keyLight.shadow.camera.right = d;
      keyLight.shadow.camera.top = d;
      keyLight.shadow.camera.bottom = -d;
      keyLight.shadow.bias = -0.0004;
      keyLight.shadow.normalBias = 0.025;
      keyLight.shadow.radius = 3;
    }
    scene.add(keyLight);
    scene.add(keyLight.target);

    const fillLight = new THREE.DirectionalLight(0xa6bddb, 0.85);
    fillLight.position.set(-4.2, 1.4, 2.2);
    scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight(0xe6ecf8, 1.45);
    rimLight.position.set(-1.6, 2.6, -4.4);
    scene.add(rimLight);

    const bounceLight = new THREE.DirectionalLight(0xe5bfa2, 0.42);
    bounceLight.position.set(1.2, -2.2, 2.8);
    scene.add(bounceLight);

    if (!isSoftwareGl) {
      RectAreaLightUniformsLib.init();
      const softbox = new THREE.RectAreaLight(0xfff4e8, 2.2, 3.2, 4.2);
      softbox.position.set(3.2, 1.8, 3.6);
      softbox.lookAt(0, 0.2, 0);
      scene.add(softbox);
    }

    const controls = new OrbitControls(camera, canvas);
    controls.enableDamping = !isSoftwareGl;
    controls.dampingFactor = 0.07;
    controls.enablePan = true;
    controls.minDistance = 2.0;
    controls.maxDistance = 56;
    controls.maxPolarAngle = Math.PI * 0.78;
    controls.minPolarAngle = Math.PI * 0.06;
    controls.target.set(0, latestPropsRef.current.dockOpen ? -0.34 : 0.05, 0);
    controls.update();

    const maxAniso = renderer.capabilities.getMaxAnisotropy();
    const textures: ProceduralTextureSet = createProceduralTextures(maxAniso);
    let currentIrisHex = latestPropsRef.current.appearance.irisColor;
    let currentEyeTex = createEyeTexture(currentIrisHex, maxAniso);

    // Studio floor disc & contact shadow grounding
    const floorGroup = new THREE.Group();
    const shadowGeo = new THREE.PlaneGeometry(3.8, 3.2);
    const shadowMat = new THREE.MeshBasicMaterial({
      map: textures.shadowMap,
      transparent: true,
      depthWrite: false,
      opacity: 0.72,
    });
    const shadowPlane = new THREE.Mesh(shadowGeo, shadowMat);
    shadowPlane.rotation.x = -Math.PI / 2;
    shadowPlane.position.y = -1.78;
    floorGroup.add(shadowPlane);

    const plinthGeo = new THREE.CylinderGeometry(2.6, 2.9, 0.06, 64);
    const plinthMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#191b1f'),
      roughness: 0.88,
      metalness: 0.06,
    });
    const plinthMesh = new THREE.Mesh(plinthGeo, plinthMat);
    plinthMesh.position.y = -1.82;
    plinthMesh.receiveShadow = true;
    floorGroup.add(plinthMesh);

    const ringGeo = new THREE.RingGeometry(1.52, 1.535, 96);
    const ringMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color('#ffffff'),
      transparent: true,
      opacity: 0.07,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.rotation.x = -Math.PI / 2;
    ringMesh.position.y = -1.788;
    floorGroup.add(ringMesh);
    scene.add(floorGroup);

    // Root hero group
    const characterGroup = new THREE.Group();
    scene.add(characterGroup);

    // Developer Mode reference helpers & isolated read-only preview group
    const devHelpersGroup = new THREE.Group();
    const devGrid = new THREE.GridHelper(12, 12, '#3d4452', '#242832');
    const devAxes = new THREE.AxesHelper(2.2);
    devHelpersGroup.add(devGrid, devAxes);
    devHelpersGroup.visible = false;
    scene.add(devHelpersGroup);

    const developerPreviewGroup = new THREE.Group();
    developerPreviewGroup.visible = false;
    scene.add(developerPreviewGroup);

    // Strictly isolated Developer Mode imported OBJ asset preview layer (ANAT-302C)
    const importedAssetPreviewGroup = new THREE.Group();
    importedAssetPreviewGroup.name = 'DeveloperImportedAssetPreview';
    importedAssetPreviewGroup.visible = false;
    scene.add(importedAssetPreviewGroup);

    // Separate Developer-only selection overlay group (ANAT-303C, owns its own overlay buffers/materials)
    const importedSelectionOverlayGroup = new THREE.Group();
    importedSelectionOverlayGroup.name = 'DeveloperImportedSelectionOverlay';
    importedSelectionOverlayGroup.visible = false;
    scene.add(importedSelectionOverlayGroup);

    let currentWorkspace: WorkspaceId = 'sculpt';
    const cameraStates: Record<WorkspaceId, { pos: THREE.Vector3; target: THREE.Vector3 }> = {
      sculpt: {
        pos: camera.position.clone(),
        target: controls.target.clone(),
      },
      developer: {
        pos: new THREE.Vector3(5.2, 3.6, 5.8),
        target: new THREE.Vector3(0, 0, 0),
      },
    };

    // Materials
    let headMat = createHeadMaterial(
      latestPropsRef.current.appearance.finish,
      latestPropsRef.current.appearance.skinTone,
      textures
    );
    let eyeMat = createEyeMaterial(
      latestPropsRef.current.appearance.finish,
      currentEyeTex
    );
    let hairMat = createHairMaterial(
      latestPropsRef.current.appearance.finish,
      latestPropsRef.current.appearance.hairColor
    );
    const wireMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color('#f4d2bc'),
      wireframe: true,
      transparent: true,
      opacity: 0.14,
      depthWrite: false,
    });

    const eyeBaseGeo = new THREE.SphereGeometry(1, 28, 28);
    eyeBaseGeo.rotateY(-Math.PI / 2);
    const eyeBaseTopology = buildTopologyEdgeGeometry(eyeBaseGeo);

    interface RenderedPartEntry {
      part: DecodedComponentMeshPart;
      materialSlot: ViewportMaterialSlot;
      mesh: THREE.Mesh;
      wire?: THREE.Mesh;
      ownsGeometry: boolean;
    }

    interface DevRenderedPartEntry {
      part: DecodedComponentMeshPart;
      materialSlot: ViewportMaterialSlot;
      mesh: THREE.Mesh;
      edgeLines?: THREE.LineSegments;
      vertexPoints?: THREE.Points;
      vertexCount: number;
      edgeCount: number;
      ownsGeometry: boolean;
      disposeEdgeGeometry?: () => void;
    }

    // Dedicated neutral studio materials for Developer Mode preview (isolated from Sculpt)
    const devDefaultAppearance = createDefaultAppearance();
    const devEyeTex = createEyeTexture(devDefaultAppearance.irisColor, maxAniso);
    const devPrimaryMat = createHeadMaterial(
      devDefaultAppearance.finish,
      devDefaultAppearance.skinTone,
      textures
    );
    const devActivePrimaryMat = devPrimaryMat.clone();
    if ('emissive' in devActivePrimaryMat) {
      (devActivePrimaryMat as THREE.MeshStandardMaterial).emissive.set('#d98a5c');
      (devActivePrimaryMat as THREE.MeshStandardMaterial).emissiveIntensity = 0.14;
    }
    const devEyeMat = createEyeMaterial(devDefaultAppearance.finish, devEyeTex);
    const devHairMat = createHairMaterial(
      devDefaultAppearance.finish,
      devDefaultAppearance.hairColor
    );
    const devActiveHairMat = devHairMat.clone();
    if ('emissive' in devActiveHairMat) {
      (devActiveHairMat as THREE.MeshStandardMaterial).emissive.set('#d98a5c');
      (devActiveHairMat as THREE.MeshStandardMaterial).emissiveIntensity = 0.12;
    }
    // Offset solid faces slightly behind depth buffer so Solid + Wireframe edges never z-fight
    for (const devSolidMat of [
      devPrimaryMat,
      devActivePrimaryMat,
      devEyeMat,
      devHairMat,
      devActiveHairMat,
    ]) {
      devSolidMat.polygonOffset = true;
      devSolidMat.polygonOffsetFactor = 1;
      devSolidMat.polygonOffsetUnits = 1;
    }

    // Dedicated Developer Mode topology edge & vertex materials (isolated from Sculpt)
    const devEdgeMat = new THREE.LineBasicMaterial({
      color: new THREE.Color('#9eb6d4'),
      transparent: true,
      opacity: 0.82,
      depthWrite: false,
    });
    const devSolidEdgeMat = new THREE.LineBasicMaterial({
      color: new THREE.Color('#dce6f5'),
      transparent: true,
      opacity: 0.45,
      depthWrite: false,
    });
    const devActiveEdgeMat = new THREE.LineBasicMaterial({
      color: new THREE.Color('#f0a274'),
      transparent: true,
      opacity: 0.96,
      depthWrite: false,
    });
    const devPointsMat = new THREE.PointsMaterial({
      color: new THREE.Color('#f0f4fa'),
      size: 3.1,
      sizeAttenuation: false,
      transparent: true,
      opacity: 0.92,
      depthWrite: false,
    });
    const devActivePointsMat = new THREE.PointsMaterial({
      color: new THREE.Color('#ffcca8'),
      size: 3.8,
      sizeAttenuation: false,
      transparent: true,
      opacity: 1.0,
      depthWrite: false,
    });

    // Dedicated read-only materials for Developer Mode imported OBJ visualization (ANAT-302C)
    const importedSolidMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#9aa7b8'),
      roughness: 0.72,
      metalness: 0.04,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });
    const importedPolyFaceMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#ffffff'),
      vertexColors: true,
      roughness: 0.75,
      metalness: 0.03,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });
    const importedEdgeMat = new THREE.LineBasicMaterial({
      color: new THREE.Color('#9db8d8'),
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
    });
    const importedSolidEdgeMat = new THREE.LineBasicMaterial({
      color: new THREE.Color('#1b2430'),
      transparent: true,
      opacity: 0.65,
      depthWrite: false,
    });
    const importedBoundaryEdgeMat = new THREE.LineBasicMaterial({
      color: new THREE.Color('#f59e0b'),
      transparent: true,
      opacity: 0.98,
      depthWrite: false,
    });
    const importedNonManifoldEdgeMat = new THREE.LineBasicMaterial({
      color: new THREE.Color('#f43f5e'),
      transparent: true,
      opacity: 1.0,
      depthWrite: false,
    });
    const importedPointsMat = new THREE.PointsMaterial({
      color: new THREE.Color('#eef4ff'),
      size: 3.4,
      sizeAttenuation: false,
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
    });

    // Dedicated selection overlay materials (ANAT-303C, isolated from base imported/procedural/Sculpt materials)
    const selFaceActiveMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(GEOMETRY_SELECTION_OVERLAY_COLORS.activeFace),
      transparent: true,
      opacity: 0.42,
      side: THREE.DoubleSide,
      depthTest: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const selFaceSubtleMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(GEOMETRY_SELECTION_OVERLAY_COLORS.subtleFace),
      transparent: true,
      opacity: 0.16,
      side: THREE.DoubleSide,
      depthTest: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const selEdgeActiveMat = new THREE.LineBasicMaterial({
      color: new THREE.Color(GEOMETRY_SELECTION_OVERLAY_COLORS.activeEdge),
      transparent: true,
      opacity: 1.0,
      depthTest: true,
      depthWrite: false,
    });
    const selEdgeSubtleMat = new THREE.LineBasicMaterial({
      color: new THREE.Color(GEOMETRY_SELECTION_OVERLAY_COLORS.subtleEdge),
      transparent: true,
      opacity: 0.42,
      depthTest: true,
      depthWrite: false,
    });
    const selVertexActiveMat = new THREE.PointsMaterial({
      color: new THREE.Color(GEOMETRY_SELECTION_OVERLAY_COLORS.activeVertex),
      size: 8.0,
      sizeAttenuation: false,
      transparent: true,
      opacity: 1.0,
      depthTest: true,
      depthWrite: false,
    });
    const selVertexSubtleMat = new THREE.PointsMaterial({
      color: new THREE.Color(GEOMETRY_SELECTION_OVERLAY_COLORS.subtleVertex),
      size: 5.0,
      sizeAttenuation: false,
      transparent: true,
      opacity: 0.48,
      depthTest: true,
      depthWrite: false,
    });

    let mountedImportedPreview: DecodedImportedMeshPreview | null = null;
    let importedShadedMesh: THREE.Mesh | null = null;
    let importedSourceEdges: THREE.LineSegments | null = null;
    let importedBoundaryEdges: THREE.LineSegments | null = null;
    let importedNonManifoldEdges: THREE.LineSegments | null = null;
    let importedVertexPoints: THREE.Points | null = null;

    let mountedSelectionOverlayBundle: GeometrySelectionOverlayBundle | null = null;
    let selFaceMesh: THREE.Mesh | null = null;
    let selEdgeLines: THREE.LineSegments | null = null;
    let selVertexPoints: THREE.Points | null = null;

    const clearImportedSelectionOverlay = () => {
      if (selFaceMesh) {
        importedSelectionOverlayGroup.remove(selFaceMesh);
        selFaceMesh = null;
      }
      if (selEdgeLines) {
        importedSelectionOverlayGroup.remove(selEdgeLines);
        selEdgeLines = null;
      }
      if (selVertexPoints) {
        importedSelectionOverlayGroup.remove(selVertexPoints);
        selVertexPoints = null;
      }
      if (mountedSelectionOverlayBundle) {
        mountedSelectionOverlayBundle.dispose();
        mountedSelectionOverlayBundle = null;
      }
      importedSelectionOverlayGroup.visible = false;
    };

    const pickPointerTracker = createViewportPickPointerTracker();

    const getActivePickContextKey = (): string | null => {
      const props = latestPropsRef.current;
      if (
        currentWorkspace !== 'developer' ||
        !props.geometryPickingEnabled ||
        props.previewSource !== 'imported' ||
        !mountedImportedPreview ||
        mountedImportedPreview.isDisposed() ||
        mountedImportedPreview.isPartial ||
        !props.geometrySelection?.scope ||
        props.previewModelId !== mountedImportedPreview.modelId
      ) {
        return null;
      }
      return `${mountedImportedPreview.modelId}::${mountedImportedPreview.assetId}::${mountedImportedPreview.contentSha256}::${props.geometrySelection.activeKind}::${props.previewSource}`;
    };

    const clearImportedAssetObjects = () => {
      pickPointerTracker.cancel();
      clearImportedSelectionOverlay();
      if (importedShadedMesh) {
        importedAssetPreviewGroup.remove(importedShadedMesh);
        importedShadedMesh = null;
      }
      if (importedSourceEdges) {
        importedAssetPreviewGroup.remove(importedSourceEdges);
        importedSourceEdges = null;
      }
      if (importedBoundaryEdges) {
        importedAssetPreviewGroup.remove(importedBoundaryEdges);
        importedBoundaryEdges = null;
      }
      if (importedNonManifoldEdges) {
        importedAssetPreviewGroup.remove(importedNonManifoldEdges);
        importedNonManifoldEdges = null;
      }
      if (importedVertexPoints) {
        importedAssetPreviewGroup.remove(importedVertexPoints);
        importedVertexPoints = null;
      }
      mountedImportedPreview = null;
    };

    const renderedParts = new Map<string, RenderedPartEntry>();
    const devRenderedParts = new Map<string, DevRenderedPartEntry>();

    const getMaterialForSlot = (slot: ViewportMaterialSlot): THREE.Material => {
      if (slot === 'eye') return eyeMat;
      if (slot === 'hair') return hairMat;
      return headMat;
    };

    const getDeveloperMaterialForSlot = (
      slot: ViewportMaterialSlot,
      isActive = false
    ): THREE.Material => {
      if (slot === 'eye') return devEyeMat;
      if (slot === 'hair') return isActive ? devActiveHairMat : devHairMat;
      return isActive ? devActivePrimaryMat : devPrimaryMat;
    };

    const applyTransformToObject = (
      obj: THREE.Object3D,
      transform?: MeshTransform,
      scaleMultiplier = 1
    ) => {
      if (transform?.position) {
        obj.position.set(transform.position[0], transform.position[1], transform.position[2]);
      } else {
        obj.position.set(0, 0, 0);
      }
      if (transform?.rotation) {
        obj.rotation.set(transform.rotation[0], transform.rotation[1], transform.rotation[2]);
      } else {
        obj.rotation.set(0, 0, 0);
      }
      if (typeof transform?.scale === 'number') {
        obj.scale.setScalar(transform.scale * scaleMultiplier);
      } else if (Array.isArray(transform?.scale)) {
        obj.scale.set(
          transform.scale[0] * scaleMultiplier,
          transform.scale[1] * scaleMultiplier,
          transform.scale[2] * scaleMultiplier
        );
      } else {
        obj.scale.setScalar(scaleMultiplier);
      }
    };

    const clearRenderedParts = () => {
      for (const entry of renderedParts.values()) {
        characterGroup.remove(entry.mesh);
        if (entry.wire) {
          characterGroup.remove(entry.wire);
        }
        if (entry.ownsGeometry) {
          entry.mesh.geometry.dispose();
        }
      }
      renderedParts.clear();
    };

    const clearDeveloperPreviewParts = () => {
      for (const entry of devRenderedParts.values()) {
        developerPreviewGroup.remove(entry.mesh);
        if (entry.edgeLines) {
          developerPreviewGroup.remove(entry.edgeLines);
        }
        if (entry.vertexPoints) {
          developerPreviewGroup.remove(entry.vertexPoints);
        }
        // Detach shared position attribute and dispose temporary edge index buffer only;
        // decoded mesh BufferGeometries are owned and disposed via savedDevDecoded or App.tsx.
        entry.disposeEdgeGeometry?.();
      }
      devRenderedParts.clear();
    };

    const applyDecodedModel = (
      decoded: DecodedModelMesh,
      detail: ModelDetail | null
    ): boolean => {
      const compatibility = validateDecodedModelCompatibility(decoded, detail);
      if (!compatibility.compatible) {
        decoded.dispose();
        clearRenderedParts();
        setBackendError(
          compatibility.reason ||
            `Model '${decoded.modelId}' contains unsupported geometry or materials.`
        );
        requestRender();
        return false;
      }

      clearRenderedParts();

      for (const part of decoded.parts) {
        const slot = resolvePartMaterialSlot(part, detail);
        const mat = getMaterialForSlot(slot);
        const isSpherePrimitive = !part.geometry && part.primitive?.kind === 'sphere';
        const geo = isSpherePrimitive ? eyeBaseGeo : part.geometry!;
        const mesh = new THREE.Mesh(geo, mat);
        mesh.name = part.name;
        mesh.castShadow = slot !== 'eye';
        mesh.receiveShadow = slot !== 'eye';
        applyTransformToObject(mesh, part.transform, 1);
        characterGroup.add(mesh);

        let wire: THREE.Mesh | undefined;
        if (part.wireframeOverlay && part.geometry) {
          wire = new THREE.Mesh(part.geometry, wireMat);
          wire.name = `${part.name}_Wire`;
          applyTransformToObject(wire, part.transform, 1.0015);
          characterGroup.add(wire);
        }

        renderedParts.set(part.id, {
          part,
          materialSlot: slot,
          mesh,
          wire,
          ownsGeometry: !isSpherePrimitive,
        });
      }

      return true;
    };

    let activeModelBounds: ModelBoundsSummary | null = null;
    let activeModelIsHuman = isHumanCompatibleModel(
      latestPropsRef.current.modelId,
      latestPropsRef.current.modelDetail ?? null
    );
    let activeNonHumanFogDensity: number | null = null;
    let sculptViewportRange: ViewportClipAndLightRange | null = null;
    let devViewportRange: ViewportClipAndLightRange | null = null;
    let hasFramedCurrentModel = false;
    let lastFramedModelId: string | null = latestPropsRef.current.modelId;

    const applyClipAndOrbitRange = (range: ViewportClipAndLightRange | null) => {
      const nextNear = range ? range.near : 0.1;
      const nextFar = range ? range.far : 160;
      if (camera.near !== nextNear || camera.far !== nextFar) {
        camera.near = nextNear;
        camera.far = nextFar;
        camera.updateProjectionMatrix();
      }
      controls.minDistance = range ? range.minDistance : 2.0;
      controls.maxDistance = range ? range.maxDistance : 56;
    };

    const restoreHumanCameraAndClipLimits = () => {
      sculptViewportRange = null;
      if (currentWorkspace === 'sculpt') {
        applyClipAndOrbitRange(null);
      }
    };

    const updateLightingAndFloor = (isBody: boolean, groundY: number) => {
      activeNonHumanFogDensity = null;
      restoreHumanCameraAndClipLimits();
      floorGroup.position.x = 0;
      floorGroup.position.z = 0;
      if (isBody) {
        if (currentWorkspace === 'sculpt') fog.density = 0.011;
        floorGroup.scale.set(2.3, 1, 2.3);
        floorGroup.position.y = groundY + 1.78;
        if (!isSoftwareGl && currentWorkspace === 'sculpt') {
          keyLight.position.set(12, 14, 16);
          keyLight.target.position.set(0, -6, 0);
          keyLight.shadow.camera.near = 2;
          keyLight.shadow.camera.far = 55;
          const d = 11.5;
          keyLight.shadow.camera.left = -d;
          keyLight.shadow.camera.right = d;
          keyLight.shadow.camera.top = d;
          keyLight.shadow.camera.bottom = -d;
          keyLight.shadow.camera.updateProjectionMatrix();
        }
      } else {
        if (currentWorkspace === 'sculpt') fog.density = 0.055;
        floorGroup.scale.set(1, 1, 1);
        floorGroup.position.y = groundY + 1.78;
        if (!isSoftwareGl && currentWorkspace === 'sculpt') {
          keyLight.position.set(3.4, 4.2, 4.0);
          keyLight.target.position.set(0, 0, 0);
          keyLight.shadow.camera.near = 1;
          keyLight.shadow.camera.far = 20;
          const d = 2.6;
          keyLight.shadow.camera.left = -d;
          keyLight.shadow.camera.right = d;
          keyLight.shadow.camera.top = d;
          keyLight.shadow.camera.bottom = -d;
          keyLight.shadow.camera.updateProjectionMatrix();
        }
      }
    };

    const applyNonHumanLightingAndFloor = (bounds: ModelBoundsSummary) => {
      const range = computeViewportClipAndLightRange(bounds);
      sculptViewportRange = range;
      activeNonHumanFogDensity = range.fogDensity;
      if (currentWorkspace === 'sculpt') {
        applyClipAndOrbitRange(range);
        fog.density = range.fogDensity;
      }
      floorGroup.scale.set(range.floorScale, 1, range.floorScale);
      floorGroup.position.set(
        bounds.valid ? bounds.center[0] : 0,
        bounds.groundY + 1.78,
        bounds.valid ? bounds.center[2] : 0
      );
      if (!isSoftwareGl && currentWorkspace === 'sculpt') {
        keyLight.position.set(...range.keyLightPos);
        keyLight.target.position.set(...range.keyLightTarget);
        keyLight.shadow.camera.near = range.shadowNear;
        keyLight.shadow.camera.far = range.shadowFar;
        const d = range.shadowExtent;
        keyLight.shadow.camera.left = -d;
        keyLight.shadow.camera.right = d;
        keyLight.shadow.camera.top = d;
        keyLight.shadow.camera.bottom = -d;
        keyLight.shadow.camera.updateProjectionMatrix();
      }
    };

    // Component-aware visibility sync helper
    const syncVisibility = (app: MaterialAppearance) => {
      for (const entry of renderedParts.values()) {
        const visKey = entry.part.visibilityKey;
        const partVisible = visKey ? Boolean(app[visKey]) : true;
        entry.mesh.visible = partVisible;
        if (entry.wire) {
          entry.wire.visible = Boolean(app.wireframe) && partVisible;
        }
      }
    };

    // Smooth camera transition loop
    let transitionActive = false;
    let frameId = 0;
    let renderBusy = false;
    let renderDirty = false;
    let lastTime = performance.now();

    function afterDraw(cb: () => void) {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      if (!gl || !gl.fenceSync) {
        frameId = window.setTimeout(cb, 80);
        return;
      }
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (state === gl.UNSIGNALED) {
          frameId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          frameId = window.setTimeout(cb, 80);
        }
      };
      frameId = window.setTimeout(poll, 5);
    }

    function requestRender() {
      if (renderBusy) {
        renderDirty = true;
        return;
      }
      renderBusy = true;
      frameId = requestAnimationFrame((now) => {
        renderDirty = false;
        const delta = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
        lastTime = now;

        let needsMore = false;

        if (transitionActive) {
          const lambda = 7.5;
          camera.position.x = THREE.MathUtils.damp(camera.position.x, _targetPos.x, lambda, delta);
          camera.position.y = THREE.MathUtils.damp(camera.position.y, _targetPos.y, lambda, delta);
          camera.position.z = THREE.MathUtils.damp(camera.position.z, _targetPos.z, lambda, delta);

          controls.target.x = THREE.MathUtils.damp(controls.target.x, _targetLook.x, lambda, delta);
          controls.target.y = THREE.MathUtils.damp(controls.target.y, _targetLook.y, lambda, delta);
          controls.target.z = THREE.MathUtils.damp(controls.target.z, _targetLook.z, lambda, delta);

          const distPos = camera.position.distanceTo(_targetPos);
          const distLook = controls.target.distanceTo(_targetLook);
          if (distPos < 0.015 && distLook < 0.01) {
            camera.position.copy(_targetPos);
            controls.target.copy(_targetLook);
            transitionActive = false;
          } else {
            needsMore = true;
          }
        }

        const dampingChanged = controls.update();
        if (dampingChanged && !isSoftwareGl) {
          needsMore = true;
        }

        renderer.render(scene, camera);

        const done = () => {
          renderBusy = false;
          if (renderDirty || needsMore) {
            requestRender();
          }
        };
        if (isSoftwareGl) {
          afterDraw(done);
        } else {
          done();
        }
      });
    }

    const onControlStart = () => {
      transitionActive = false;
    };
    const onControlChange = () => {
      requestRender();
    };
    controls.addEventListener('start', onControlStart);
    controls.addEventListener('change', onControlChange);

    let activeAbort: AbortController | null = null;
    let rebuildTimer: number | null = null;
    let isDisposed = false;
    let hasBuiltOnce = false;
    let activeModelIdInScene = latestPropsRef.current.modelId;
    let lastCompletedRequestKey: string | null = null;
    let pendingRequestKey: string | null = null;
    const generationGuard = createAsyncRequestGuard();

    const rebuildGeometry = (immediate = false) => {
      const props = latestPropsRef.current;
      const modelSwitched = props.modelId !== activeModelIdInScene;

      if (modelSwitched) {
        activeModelIdInScene = props.modelId;
        hasFramedCurrentModel = false;
        activeModelBounds = null;
        activeModelIsHuman = isHumanCompatibleModel(props.modelId, props.modelDetail ?? null);
        if (rebuildTimer !== null) {
          window.clearTimeout(rebuildTimer);
          rebuildTimer = null;
        }
        if (activeAbort) {
          activeAbort.abort();
          activeAbort = null;
        }
        // Invalidate stale geometry from the previous model immediately
        generationGuard.begin(props.modelId);
        clearRenderedParts();
        lastCompletedRequestKey = null;
        pendingRequestKey = null;
        setBackendError(null);
        requestRender();
        immediate = true;
      }

      // If the currently active model itself is unavailable/removed in the catalog,
      // clear stale geometry and display a clear error rather than issuing doomed requests.
      const activeSelectionErr =
        props.selectionError && props.selectionError.modelId === props.modelId
          ? props.selectionError
          : null;
      if (activeSelectionErr) {
        if (rebuildTimer !== null) {
          window.clearTimeout(rebuildTimer);
          rebuildTimer = null;
        }
        if (activeAbort) {
          activeAbort.abort();
          activeAbort = null;
        }
        generationGuard.begin(props.modelId);
        clearRenderedParts();
        lastCompletedRequestKey = null;
        pendingRequestKey = null;
        setBackendError(activeSelectionErr.message);
        requestRender();
        return;
      }

      const request = buildModelGenerationRequest({
        modelId: props.modelId,
        modelDetail: props.modelDetail,
        parameterValues: props.parameterValues,
        face: props.face,
        body: props.body,
        extraValues: props.extraValues || {},
        appearance: props.appearance,
        resolution: props.resolution,
      });

      if (!request) {
        return;
      }

      const requestKey = buildGenerationCacheKey(request);
      if (requestKey === lastCompletedRequestKey || requestKey === pendingRequestKey) {
        return;
      }

      if (rebuildTimer !== null) {
        window.clearTimeout(rebuildTimer);
        rebuildTimer = null;
      }

      const execute = async () => {
        if (isDisposed) return;
        if (activeAbort) {
          activeAbort.abort();
        }
        const controller = new AbortController();
        activeAbort = controller;
        const token = generationGuard.begin(request.modelId);
        pendingRequestKey = requestKey;

        try {
          const decoded = await generateModelMesh(request, controller.signal);

          if (
            isDisposed ||
            controller.signal.aborted ||
            !generationGuard.isCurrent(token, request.modelId)
          ) {
            decoded.dispose();
            return;
          }

          const latestDetail = latestPropsRef.current.modelDetail ?? null;
          const matchingDetail =
            latestDetail && latestDetail.modelId === request.modelId ? latestDetail : null;
          const applied = applyDecodedModel(decoded, matchingDetail);
          if (!applied) {
            lastCompletedRequestKey = null;
            return;
          }

          lastCompletedRequestKey = requestKey;
          const latestProps = latestPropsRef.current;
          const latestApp = latestProps.appearance;
          const isHuman = isHumanCompatibleModel(decoded.modelId, matchingDetail);
          const hasBody = decoded.includeBody && Boolean(decoded.components.body);
          const bounds = computeDecodedModelBounds(decoded);
          activeModelIsHuman = isHuman;
          activeModelBounds = bounds;

          if (isHuman) {
            updateLightingAndFloor(hasBody, decoded.groundY);
            // Only re-frame human camera when returning from a different model so
            // existing initial human framing and parameter scrubbing stay untouched.
            if (!hasFramedCurrentModel && lastFramedModelId !== decoded.modelId) {
              if (currentWorkspace === 'sculpt') {
                setCameraPreset(latestProps.cameraView, latestProps.dockOpen, hasBody);
              } else {
                const table = hasBody ? BODY_CAMERA_PRESETS : HEAD_CAMERA_PRESETS;
                const preset = table[latestProps.cameraView];
                const dockShift = hasBody
                  ? latestProps.dockOpen
                    ? -2.2
                    : 0.2
                  : latestProps.dockOpen
                    ? -0.34
                    : 0.04;
                const posYShift = hasBody
                  ? latestProps.dockOpen
                    ? 0.4
                    : 0.0
                  : latestProps.dockOpen
                    ? 0.05
                    : 0.12;
                cameraStates.sculpt.pos.set(
                  preset.pos[0],
                  preset.pos[1] + posYShift,
                  preset.pos[2]
                );
                cameraStates.sculpt.target.set(0, preset.targetY + dockShift, 0);
              }
            }
          } else {
            applyNonHumanLightingAndFloor(bounds);
            // Auto-frame non-human models strictly once on model switch — never on slider edits
            if (!hasFramedCurrentModel) {
              if (currentWorkspace === 'sculpt') {
                setCameraPreset(latestProps.cameraView, latestProps.dockOpen, false);
              } else {
                const pose = computeBoundsCameraPose(
                  bounds,
                  latestProps.cameraView,
                  camera.fov,
                  camera.aspect,
                  latestProps.dockOpen
                );
                cameraStates.sculpt.pos.set(...pose.pos);
                cameraStates.sculpt.target.set(...pose.target);
              }
            }
          }

          hasFramedCurrentModel = true;
          lastFramedModelId = decoded.modelId;

          syncVisibility(latestApp);
          setBackendError(null);
          hasBuiltOnce = true;

          onStatsRef.current?.(
            {
              vertices: decoded.vertexCount,
              triangles: decoded.triangleCount,
            },
            decoded.modelId
          );

          requestRender();
        } catch (err) {
          if (
            controller.signal.aborted ||
            isDisposed ||
            !generationGuard.isCurrent(token, request.modelId)
          ) {
            return;
          }
          lastCompletedRequestKey = null;
          if (err instanceof ModelCompatibilityError) {
            clearRenderedParts();
            requestRender();
          }
          setBackendError(
            err instanceof Error ? err.message : 'Unable to reach Python backend.'
          );
        } finally {
          if (activeAbort === controller) {
            activeAbort = null;
          }
          if (pendingRequestKey === requestKey) {
            pendingRequestKey = null;
          }
        }
      };

      if (immediate || !hasBuiltOnce || renderedParts.size === 0) {
        void execute();
      } else {
        rebuildTimer = window.setTimeout(() => {
          rebuildTimer = null;
          void execute();
        }, 65);
      }
    };

    let devAbort: AbortController | null = null;
    let activeDevModelIdInScene: string | null = latestPropsRef.current.previewModelId ?? null;
    let lastDevRequestKey: string | null = null;
    let lastDevVisibleKey: string | null = null;
    let lastDevDetail: ModelDetail | null = null;
    let pendingDevRequestKey: string | null = null;
    let savedDevDecoded: DecodedModelMesh | null = null;
    let mountedDevDecoded: DecodedModelMesh | null = null;
    let currentDevDecoded: DecodedModelMesh | null = null;
    let lastDevFramedBounds: ModelBoundsSummary | null = null;
    let pendingPreserveCameraModelId: string | null = null;
    const devGenerationGuard = createAsyncRequestGuard();

    const disposeSavedDevDecoded = () => {
      if (savedDevDecoded) {
        savedDevDecoded.dispose();
        savedDevDecoded = null;
      }
    };

    const resetDeveloperPreviewHelpers = () => {
      devViewportRange = null;
      devGrid.position.set(0, 0, 0);
      devGrid.scale.set(1, 1, 1);
      devAxes.position.set(0, 0, 0);
    };

    const updateDeveloperVisiblePresentation = (reframeCamera: boolean) => {
      const props = latestPropsRef.current;
      const visibleIds = props.previewVisibleComponentIds ?? [];
      const activeId = props.previewActiveComponentId ?? null;
      const visibleSet = new Set(visibleIds);
      const vis = resolveVisualizationVisibility(
        props.previewVisualizationMode,
        props.previewShowVertices
      );

      let totalVisibleVertices = 0;
      for (const entry of devRenderedParts.values()) {
        if (isDeveloperPartVisible(entry.part, visibleSet)) {
          totalVisibleVertices += entry.vertexCount;
        }
      }
      devPointsMat.size = resolveVertexPointSize(totalVisibleVertices, false);
      devActivePointsMat.size = resolveVertexPointSize(totalVisibleVertices, true);

      const inactiveEdgeMat = vis.showSolid ? devSolidEdgeMat : devEdgeMat;

      for (const entry of devRenderedParts.values()) {
        const partVisible = isDeveloperPartVisible(entry.part, visibleSet);
        const isActivePart = Boolean(activeId && entry.part.componentId === activeId);

        entry.mesh.visible = partVisible && vis.showSolid;
        entry.mesh.material = getDeveloperMaterialForSlot(
          entry.materialSlot,
          isActivePart
        );

        if (entry.edgeLines) {
          entry.edgeLines.visible = partVisible && vis.showEdges;
          entry.edgeLines.material = isActivePart ? devActiveEdgeMat : inactiveEdgeMat;
        }
        if (entry.vertexPoints) {
          entry.vertexPoints.visible = partVisible && vis.showVertices;
          entry.vertexPoints.material = isActivePart ? devActivePointsMat : devPointsMat;
        }
      }

      if (reframeCamera) {
        if (!currentDevDecoded || visibleSet.size === 0) {
          lastDevFramedBounds = null;
          resetDeveloperPreviewHelpers();
          if (currentWorkspace === 'developer') {
            applyClipAndOrbitRange(null);
            fog.density = 0.025;
          }
        } else {
          const bounds = computeVisibleDeveloperBounds(currentDevDecoded, visibleIds);
          lastDevFramedBounds = bounds.valid ? bounds : null;
          if (bounds.valid) {
            const cx = bounds.center[0];
            const cz = bounds.center[2];
            devGrid.position.set(cx, bounds.groundY, cz);
            devAxes.position.set(cx, bounds.groundY, cz);
            const gridScale = Math.min(
              8,
              Math.max(
                0.25,
                Math.max(bounds.size[0], bounds.size[2], bounds.radius) / 2.5
              )
            );
            devGrid.scale.set(gridScale, 1, gridScale);
            devViewportRange = computeViewportClipAndLightRange(bounds);
          } else {
            resetDeveloperPreviewHelpers();
          }

          const pose = computeDeveloperCameraPose(bounds, camera.fov, camera.aspect);
          cameraStates.developer.pos.set(...pose.pos);
          cameraStates.developer.target.set(...pose.target);

          if (currentWorkspace === 'developer') {
            applyClipAndOrbitRange(devViewportRange);
            fog.density = devViewportRange ? devViewportRange.fogDensity : 0.025;
            _targetPos.set(...pose.pos);
            _targetLook.set(...pose.target);
            if (isSoftwareGl) {
              camera.position.copy(_targetPos);
              controls.target.copy(_targetLook);
              transitionActive = false;
            } else {
              transitionActive = true;
            }
          }
        }
      }

      requestRender();
    };

    const mountDeveloperDecodedMesh = (
      decoded: DecodedModelMesh,
      detail: ModelDetail | null,
      visibleComponentIds: readonly string[],
      ownsDecoded: boolean
    ): boolean => {
      const compatibility = validateDecodedModelCompatibility(decoded, detail);
      if (!compatibility.compatible) {
        if (ownsDecoded) decoded.dispose();
        clearDeveloperPreviewParts();
        if (ownsDecoded) disposeSavedDevDecoded();
        mountedDevDecoded = null;
        currentDevDecoded = null;
        setDeveloperPreviewError(
          compatibility.reason ||
            `Model '${decoded.modelId}' contains unsupported geometry or materials.`
        );
        requestRender();
        return false;
      }

      const presence = validateVisibleComponentsPresent(
        decoded,
        visibleComponentIds,
        detail
      );
      if (!presence.ok) {
        if (ownsDecoded) decoded.dispose();
        clearDeveloperPreviewParts();
        if (ownsDecoded) disposeSavedDevDecoded();
        mountedDevDecoded = null;
        currentDevDecoded = null;
        setDeveloperPreviewError(
          presence.message ||
            `Preview geometry is missing for the selected components of '${decoded.modelId}'.`
        );
        requestRender();
        return false;
      }

      clearDeveloperPreviewParts();
      if (ownsDecoded && savedDevDecoded !== decoded) {
        disposeSavedDevDecoded();
        savedDevDecoded = decoded;
      }
      mountedDevDecoded = decoded;
      currentDevDecoded = decoded;

      for (const part of decoded.parts) {
        const slot = resolvePartMaterialSlot(part, detail);
        const mat = getDeveloperMaterialForSlot(slot, false);
        const isSpherePrimitive = !part.geometry && part.primitive?.kind === 'sphere';
        const geo = isSpherePrimitive ? eyeBaseGeo : part.geometry;
        if (!geo) {
          continue;
        }

        const posAttr = geo.getAttribute('position');
        const vertexCount = posAttr ? posAttr.count : 0;

        const mesh = new THREE.Mesh(geo, mat);
        mesh.name = `DevPreview_${part.name}`;
        mesh.castShadow = slot !== 'eye';
        mesh.receiveShadow = slot !== 'eye';
        applyTransformToObject(mesh, part.transform, 1);
        developerPreviewGroup.add(mesh);

        const topology = isSpherePrimitive
          ? eyeBaseTopology
          : buildTopologyEdgeGeometry(geo);
        let edgeLines: THREE.LineSegments | undefined;
        if (topology.edgeGeometry) {
          edgeLines = new THREE.LineSegments(topology.edgeGeometry, devEdgeMat);
          edgeLines.name = `DevPreview_${part.name}_Edges`;
          edgeLines.renderOrder = 1;
          applyTransformToObject(edgeLines, part.transform, 1);
          developerPreviewGroup.add(edgeLines);
        }

        let vertexPoints: THREE.Points | undefined;
        if (vertexCount > 0) {
          // Reuse the existing BufferGeometry directly (zero vertex position copying)
          vertexPoints = new THREE.Points(geo, devPointsMat);
          vertexPoints.name = `DevPreview_${part.name}_Vertices`;
          vertexPoints.renderOrder = 2;
          applyTransformToObject(vertexPoints, part.transform, 1);
          developerPreviewGroup.add(vertexPoints);
        }

        devRenderedParts.set(part.id, {
          part,
          materialSlot: slot,
          mesh,
          edgeLines,
          vertexPoints,
          vertexCount,
          edgeCount: topology.edgeCount,
          ownsGeometry: ownsDecoded && !isSpherePrimitive,
          disposeEdgeGeometry: isSpherePrimitive ? undefined : topology.dispose,
        });
      }

      return true;
    };

    const syncDeveloperActiveHighlight = () => {
      if (devRenderedParts.size === 0) return;
      updateDeveloperVisiblePresentation(false);
    };

    const syncDeveloperVisualization = () => {
      if (devRenderedParts.size > 0) {
        updateDeveloperVisiblePresentation(false);
      }
      syncImportedAssetVisibility();
    };

    const reframeDeveloperPreview = () => {
      updateDeveloperVisiblePresentation(true);
    };

    const syncImportedAssetVisibility = () => {
      const props = latestPropsRef.current;
      const isDev = currentWorkspace === 'developer';
      const showImported =
        isDev &&
        props.previewSource === 'imported' &&
        Boolean(mountedImportedPreview && !mountedImportedPreview.isDisposed());

      developerPreviewGroup.visible = isDev && !showImported;
      importedAssetPreviewGroup.visible = showImported;
      importedSelectionOverlayGroup.visible =
        showImported &&
        Boolean(
          mountedImportedPreview &&
            !mountedImportedPreview.isPartial &&
            mountedSelectionOverlayBundle &&
            mountedSelectionOverlayBundle.status === 'ready'
        );

      if (showImported && mountedImportedPreview) {
        const vis = resolveVisualizationVisibility(
          props.previewVisualizationMode,
          props.previewShowVertices
        );
        const opts = props.importedVisualizationOptions ?? DEFAULT_IMPORTED_MESH_VIS_OPTIONS;

        if (importedShadedMesh) {
          importedShadedMesh.visible = vis.showSolid;
          importedShadedMesh.material = opts.showSourcePolygons
            ? importedPolyFaceMat
            : importedSolidMat;
        }
        if (importedSourceEdges) {
          importedSourceEdges.visible = vis.showEdges;
          importedSourceEdges.material = vis.showSolid
            ? importedSolidEdgeMat
            : importedEdgeMat;
        }
        if (importedBoundaryEdges) {
          importedBoundaryEdges.visible =
            opts.highlightBoundaryEdges && (vis.showEdges || vis.showSolid);
        }
        if (importedNonManifoldEdges) {
          importedNonManifoldEdges.visible =
            opts.highlightNonManifoldEdges && (vis.showEdges || vis.showSolid);
        }
        if (importedVertexPoints) {
          importedPointsMat.size = resolveVertexPointSize(
            mountedImportedPreview.renderedCounts.vertices,
            false
          );
          importedVertexPoints.visible = vis.showVertices;
        }
      }

      requestRender();
    };

    const syncImportedAssetPreview = () => {
      const props = latestPropsRef.current;
      const nextPreview =
        props.importedAssetPreview && !props.importedAssetPreview.isDisposed()
          ? props.importedAssetPreview
          : null;

      if (nextPreview !== mountedImportedPreview) {
        clearImportedAssetObjects();
        if (nextPreview) {
          mountedImportedPreview = nextPreview;
          const {
            shadedGeometry,
            sourceVerticesGeometry,
            sourceEdgesGeometry,
            boundaryEdgesGeometry,
            nonManifoldEdgesGeometry,
          } = nextPreview.geometries;

          importedShadedMesh = new THREE.Mesh(shadedGeometry, importedPolyFaceMat);
          importedShadedMesh.name = `ImportedAsset_${nextPreview.assetId}_Surface`;
          importedShadedMesh.castShadow = true;
          importedShadedMesh.receiveShadow = true;
          importedAssetPreviewGroup.add(importedShadedMesh);

          if (sourceEdgesGeometry) {
            importedSourceEdges = new THREE.LineSegments(
              sourceEdgesGeometry,
              importedEdgeMat
            );
            importedSourceEdges.name = `ImportedAsset_${nextPreview.assetId}_SourceEdges`;
            importedSourceEdges.renderOrder = 1;
            importedAssetPreviewGroup.add(importedSourceEdges);
          }

          if (boundaryEdgesGeometry) {
            importedBoundaryEdges = new THREE.LineSegments(
              boundaryEdgesGeometry,
              importedBoundaryEdgeMat
            );
            importedBoundaryEdges.name = `ImportedAsset_${nextPreview.assetId}_BoundaryEdges`;
            importedBoundaryEdges.renderOrder = 2;
            importedAssetPreviewGroup.add(importedBoundaryEdges);
          }

          if (nonManifoldEdgesGeometry) {
            importedNonManifoldEdges = new THREE.LineSegments(
              nonManifoldEdgesGeometry,
              importedNonManifoldEdgeMat
            );
            importedNonManifoldEdges.name = `ImportedAsset_${nextPreview.assetId}_NonManifoldEdges`;
            importedNonManifoldEdges.renderOrder = 3;
            importedAssetPreviewGroup.add(importedNonManifoldEdges);
          }

          importedVertexPoints = new THREE.Points(
            sourceVerticesGeometry,
            importedPointsMat
          );
          importedVertexPoints.name = `ImportedAsset_${nextPreview.assetId}_SourceVertices`;
          importedVertexPoints.renderOrder = 4;
          importedAssetPreviewGroup.add(importedVertexPoints);
        }
      }

      // Preserve camera pose and orbit target on preview mount or procedural/imported toggle
      syncImportedAssetVisibility();
      syncImportedSelectionOverlay();
    };

    const syncImportedSelectionOverlay = () => {
      const props = latestPropsRef.current;
      const isDev = currentWorkspace === 'developer';
      const preview =
        mountedImportedPreview && !mountedImportedPreview.isDisposed()
          ? mountedImportedPreview
          : null;
      const selection = props.geometrySelection;

      // Always dispose previous overlay-owned BufferGeometries cleanly before rebuilding
      clearImportedSelectionOverlay();

      if (
        !isDev ||
        !preview ||
        preview.isPartial ||
        !selection ||
        !selection.scope ||
        props.previewModelId !== preview.modelId
      ) {
        requestRender();
        return;
      }

      // Returning to procedural preview hides imported highlights without mutating selection
      if (props.previewSource !== 'imported') {
        requestRender();
        return;
      }

      const bundle = buildGeometrySelectionOverlayBundle(preview, selection);
      mountedSelectionOverlayBundle = bundle;

      if (bundle.status !== 'ready') {
        requestRender();
        return;
      }

      const activeKind = selection.activeKind;
      if (bundle.geometries.faces) {
        selFaceMesh = new THREE.Mesh(
          bundle.geometries.faces,
          activeKind === 'face' ? selFaceActiveMat : selFaceSubtleMat
        );
        selFaceMesh.name = `ImportedSelection_${preview.assetId}_Faces`;
        selFaceMesh.renderOrder = 5;
        importedSelectionOverlayGroup.add(selFaceMesh);
      }

      if (bundle.geometries.edges) {
        selEdgeLines = new THREE.LineSegments(
          bundle.geometries.edges,
          activeKind === 'edge' ? selEdgeActiveMat : selEdgeSubtleMat
        );
        selEdgeLines.name = `ImportedSelection_${preview.assetId}_Edges`;
        selEdgeLines.renderOrder = 6;
        importedSelectionOverlayGroup.add(selEdgeLines);
      }

      if (bundle.geometries.vertices) {
        selVertexPoints = new THREE.Points(
          bundle.geometries.vertices,
          activeKind === 'vertex' ? selVertexActiveMat : selVertexSubtleMat
        );
        selVertexPoints.name = `ImportedSelection_${preview.assetId}_Vertices`;
        selVertexPoints.renderOrder = 7;
        importedSelectionOverlayGroup.add(selVertexPoints);
      }

      importedSelectionOverlayGroup.visible = true;
      requestRender();
    };

    const reframeImportedAssetPreview = () => {
      if (!mountedImportedPreview || mountedImportedPreview.isDisposed()) {
        return;
      }
      const bounds = mountedImportedPreview.bounds;
      if (bounds.valid) {
        const cx = bounds.center[0];
        const cz = bounds.center[2];
        devGrid.position.set(cx, bounds.groundY, cz);
        devAxes.position.set(cx, bounds.groundY, cz);
        const gridScale = Math.min(
          8,
          Math.max(
            0.25,
            Math.max(bounds.size[0], bounds.size[2], bounds.radius) / 2.5
          )
        );
        devGrid.scale.set(gridScale, 1, gridScale);
        devViewportRange = computeViewportClipAndLightRange(bounds);
      }
      const pose = computeDeveloperCameraPose(bounds, camera.fov, camera.aspect);
      cameraStates.developer.pos.set(...pose.pos);
      cameraStates.developer.target.set(...pose.target);

      if (currentWorkspace === 'developer') {
        applyClipAndOrbitRange(devViewportRange);
        fog.density = devViewportRange ? devViewportRange.fogDensity : 0.025;
        _targetPos.set(...pose.pos);
        _targetLook.set(...pose.target);
        if (isSoftwareGl) {
          camera.position.copy(_targetPos);
          controls.target.copy(_targetLook);
          transitionActive = false;
        } else {
          transitionActive = true;
        }
      }
      requestRender();
    };

    const syncDeveloperPreview = () => {
      const props = latestPropsRef.current;
      const targetModelId = props.previewModelId ?? null;
      const visibleIds = props.previewVisibleComponentIds ?? [];
      const visibleKey = visibleIds.join('|');
      const devModelSwitched = targetModelId !== activeDevModelIdInScene;

      if (devModelSwitched) {
        const shouldPreserveForSwitch = Boolean(
          targetModelId &&
            targetModelId === props.previewPreserveCameraModelId &&
            lastDevFramedBounds?.valid
        );
        pendingPreserveCameraModelId = shouldPreserveForSwitch ? targetModelId : null;
        if (!shouldPreserveForSwitch) {
          lastDevFramedBounds = null;
          resetDeveloperPreviewHelpers();
        }
        activeDevModelIdInScene = targetModelId;
        if (devAbort) {
          devAbort.abort();
          devAbort = null;
        }
        devGenerationGuard.begin(targetModelId ?? '');
        clearDeveloperPreviewParts();
        disposeSavedDevDecoded();
        mountedDevDecoded = null;
        currentDevDecoded = null;
        lastDevRequestKey = null;
        lastDevVisibleKey = null;
        lastDevDetail = null;
        pendingDevRequestKey = null;
        setDeveloperPreviewError(null);
        requestRender();
      }

      if (!targetModelId) {
        return;
      }

      const activeDevErr =
        props.previewSelectionError && props.previewSelectionError.modelId === targetModelId
          ? props.previewSelectionError
          : null;
      if (activeDevErr) {
        if (devAbort) {
          devAbort.abort();
          devAbort = null;
        }
        devGenerationGuard.begin(targetModelId);
        clearDeveloperPreviewParts();
        disposeSavedDevDecoded();
        mountedDevDecoded = null;
        currentDevDecoded = null;
        lastDevRequestKey = null;
        lastDevVisibleKey = null;
        pendingDevRequestKey = null;
        resetDeveloperPreviewHelpers();
        setDeveloperPreviewError(activeDevErr.message);
        requestRender();
        return;
      }

      if (props.previewComponentError) {
        if (devAbort) {
          devAbort.abort();
          devAbort = null;
        }
        setDeveloperPreviewError(props.previewComponentError);
        if (visibleIds.length === 0) {
          clearDeveloperPreviewParts();
          disposeSavedDevDecoded();
          mountedDevDecoded = null;
          currentDevDecoded = null;
          lastDevRequestKey = null;
          lastDevVisibleKey = null;
          pendingDevRequestKey = null;
          resetDeveloperPreviewHelpers();
          requestRender();
        }
        return;
      }

      if (props.viewportConfig.workspace !== 'developer') {
        return;
      }

      const matchingDetail =
        props.previewModelDetail && props.previewModelDetail.modelId === targetModelId
          ? props.previewModelDetail
          : null;
      if (!matchingDetail) {
        return;
      }

      // Mount active non-destructive candidate configuration preview while keeping savedDevDecoded intact
      const overrideMesh =
        props.previewOverrideMesh && props.previewOverrideMesh.modelId === targetModelId
          ? props.previewOverrideMesh
          : null;
      if (overrideMesh) {
        if (visibleIds.length === 0) {
          if (lastDevVisibleKey !== '') {
            lastDevVisibleKey = '';
            updateDeveloperVisiblePresentation(false);
          }
          return;
        }
        if (mountedDevDecoded !== overrideMesh) {
          const mounted = mountDeveloperDecodedMesh(
            overrideMesh,
            matchingDetail,
            visibleIds,
            false
          );
          if (mounted) {
            setDeveloperPreviewError(null);
            lastDevVisibleKey = visibleKey;
            const hasCameraFrame = Boolean(lastDevFramedBounds?.valid);
            updateDeveloperVisiblePresentation(!hasCameraFrame);
          }
        } else if (visibleKey !== lastDevVisibleKey) {
          lastDevVisibleKey = visibleKey;
          updateDeveloperVisiblePresentation(false);
        } else {
          updateDeveloperVisiblePresentation(false);
        }
        return;
      }

      if (visibleIds.length === 0) {
        if (devAbort) {
          devAbort.abort();
          devAbort = null;
        }
        pendingDevRequestKey = null;
        setDeveloperPreviewError(null);
        if (lastDevVisibleKey !== '') {
          lastDevVisibleKey = '';
          updateDeveloperVisiblePresentation(true);
        }
        return;
      }

      const request = buildDeveloperPreviewRequest(
        targetModelId,
        matchingDetail,
        visibleIds
      );
      if (!request) {
        return;
      }

      const requestKey = buildDeveloperPreviewCacheKey(request);
      if (requestKey === lastDevRequestKey && savedDevDecoded) {
        lastDevDetail = matchingDetail;
        if (mountedDevDecoded !== savedDevDecoded) {
          // Instant restore of saved geometry after Discarding candidate preview (zero network call, camera preserved)
          const restored = mountDeveloperDecodedMesh(
            savedDevDecoded,
            matchingDetail,
            visibleIds,
            true
          );
          if (restored) {
            setDeveloperPreviewError(null);
            lastDevVisibleKey = visibleKey;
            updateDeveloperVisiblePresentation(false);
          }
          return;
        }
        const presence = validateVisibleComponentsPresent(
          savedDevDecoded,
          visibleIds,
          matchingDetail
        );
        if (!presence.ok) {
          setDeveloperPreviewError(presence.message);
          return;
        }
        setDeveloperPreviewError(null);
        if (visibleKey !== lastDevVisibleKey) {
          lastDevVisibleKey = visibleKey;
          updateDeveloperVisiblePresentation(true);
        } else {
          updateDeveloperVisiblePresentation(false);
        }
        return;
      }

      // Skip Developer 3D mesh regeneration when an edited draft parameter definition
      // did not change any output-affecting default value or geometryConfigRevision.
      if (
        !devModelSwitched &&
        savedDevDecoded &&
        visibleKey === lastDevVisibleKey &&
        lastDevDetail &&
        lastDevDetail.modelId === targetModelId &&
        !doesParameterSchemaChangeAffectPreview(
          lastDevDetail,
          matchingDetail,
          request.components ?? []
        )
      ) {
        lastDevDetail = matchingDetail;
        lastDevRequestKey = requestKey;
        if (mountedDevDecoded !== savedDevDecoded) {
          const restored = mountDeveloperDecodedMesh(
            savedDevDecoded,
            matchingDetail,
            visibleIds,
            true
          );
          if (restored) {
            updateDeveloperVisiblePresentation(false);
          }
        }
        return;
      }

      if (requestKey === pendingDevRequestKey) {
        return;
      }

      // Preserve the Developer camera pose when regenerating the same model with the
      // same visible components after an output-affecting parameter or coefficient edit.
      if (
        !devModelSwitched &&
        savedDevDecoded &&
        visibleKey === lastDevVisibleKey &&
        lastDevFramedBounds?.valid
      ) {
        pendingPreserveCameraModelId = targetModelId;
      }

      const executeDevPreview = async () => {
        if (isDisposed) return;
        if (devAbort) {
          devAbort.abort();
        }
        const controller = new AbortController();
        devAbort = controller;
        const token = devGenerationGuard.begin(request.modelId);
        pendingDevRequestKey = requestKey;

        try {
          const decoded = await generateModelMesh(request, controller.signal);

          if (
            isDisposed ||
            controller.signal.aborted ||
            !devGenerationGuard.isCurrent(token, request.modelId)
          ) {
            decoded.dispose();
            return;
          }

          const latestProps = latestPropsRef.current;
          const latestDetail = latestProps.previewModelDetail ?? null;
          const latestMatchingDetail =
            latestDetail && latestDetail.modelId === request.modelId
              ? latestDetail
              : null;
          const latestVisibleIds = latestProps.previewVisibleComponentIds ?? [];

          const applied = mountDeveloperDecodedMesh(
            decoded,
            latestMatchingDetail,
            latestVisibleIds,
            true
          );
          if (!applied) {
            lastDevRequestKey = null;
            lastDevVisibleKey = null;
            return;
          }

          lastDevRequestKey = requestKey;
          lastDevVisibleKey = latestVisibleIds.join('|');
          lastDevDetail = latestMatchingDetail ?? matchingDetail;
          setDeveloperPreviewError(null);

          const nextBounds = computeVisibleDeveloperBounds(decoded, latestVisibleIds);
          const preserveCamera = shouldPreserveDeveloperCamera(
            lastDevFramedBounds,
            nextBounds,
            pendingPreserveCameraModelId === request.modelId
          );
          pendingPreserveCameraModelId = null;
          if (preserveCamera && nextBounds.valid) {
            lastDevFramedBounds = nextBounds;
          }
          updateDeveloperVisiblePresentation(!preserveCamera);
        } catch (err) {
          if (
            controller.signal.aborted ||
            isDisposed ||
            !devGenerationGuard.isCurrent(token, request.modelId)
          ) {
            return;
          }
          lastDevRequestKey = null;
          lastDevVisibleKey = null;
          if (err instanceof ModelCompatibilityError) {
            clearDeveloperPreviewParts();
            disposeSavedDevDecoded();
            mountedDevDecoded = null;
            currentDevDecoded = null;
            requestRender();
          }
          setDeveloperPreviewError(
            err instanceof Error
              ? err.message
              : `Unable to preview model '${request.modelId}'.`
          );
        } finally {
          if (devAbort === controller) {
            devAbort = null;
          }
          if (pendingDevRequestKey === requestKey) {
            pendingDevRequestKey = null;
          }
        }
      };

      void executeDevPreview();
    };

    const updateAppearance = (app: MaterialAppearance) => {
      if (app.irisColor !== currentIrisHex) {
        currentIrisHex = app.irisColor;
        currentEyeTex.dispose();
        currentEyeTex = createEyeTexture(currentIrisHex, maxAniso);
      }

      const prevHeadMat = headMat;
      const prevEyeMat = eyeMat;
      const prevHairMat = hairMat;

      headMat = createHeadMaterial(app.finish, app.skinTone, textures);
      eyeMat = createEyeMaterial(app.finish, currentEyeTex);
      hairMat = createHairMaterial(app.finish, app.hairColor);

      for (const entry of renderedParts.values()) {
        entry.mesh.material = getMaterialForSlot(entry.materialSlot);
      }

      prevHeadMat.dispose();
      prevEyeMat.dispose();
      prevHairMat.dispose();

      wireMat.color.set(
        app.finish === 'plaster' ? '#1c1e22' : app.finish === 'normals' ? '#111214' : '#f7decb'
      );
      wireMat.opacity = app.finish === 'plaster' ? 0.16 : 0.14;

      syncVisibility(app);
      requestRender();
    };

    const setCameraPreset = (view: CameraViewId, isDockOpen: boolean, isBody: boolean) => {
      if (!activeModelIsHuman && activeModelBounds) {
        const pose = computeBoundsCameraPose(
          activeModelBounds,
          view,
          camera.fov,
          camera.aspect,
          isDockOpen
        );
        _targetPos.set(...pose.pos);
        _targetLook.set(...pose.target);
      } else {
        const table = isBody ? BODY_CAMERA_PRESETS : HEAD_CAMERA_PRESETS;
        const preset = table[view];
        const dockShift = isBody ? (isDockOpen ? -2.2 : 0.2) : isDockOpen ? -0.34 : 0.04;
        const posYShift = isBody ? (isDockOpen ? 0.4 : 0.0) : isDockOpen ? 0.05 : 0.12;
        _targetPos.set(preset.pos[0], preset.pos[1] + posYShift, preset.pos[2]);
        _targetLook.set(0, preset.targetY + dockShift, 0);
      }
      if (isSoftwareGl) {
        camera.position.copy(_targetPos);
        controls.target.copy(_targetLook);
        transitionActive = false;
      } else {
        transitionActive = true;
      }
      requestRender();
    };

    const setDockOffset = (isDockOpen: boolean, isBody: boolean) => {
      let targetY: number;
      if (!activeModelIsHuman && activeModelBounds && activeModelBounds.valid) {
        const pose = computeBoundsCameraPose(
          activeModelBounds,
          latestPropsRef.current.cameraView,
          camera.fov,
          camera.aspect,
          isDockOpen
        );
        targetY = pose.target[1];
      } else {
        targetY = isBody
          ? isDockOpen
            ? -8.3
            : -5.9
          : isDockOpen
            ? -0.34
            : 0.05;
      }
      _targetPos.copy(camera.position);
      _targetLook.set(controls.target.x, targetY, controls.target.z);
      if (isSoftwareGl) {
        controls.target.y = targetY;
      } else {
        transitionActive = true;
      }
      requestRender();
    };

    const applyViewportConfig = (cfg: ViewportConfiguration) => {
      const nextWorkspace = cfg.workspace;
      if (nextWorkspace !== currentWorkspace) {
        pickPointerTracker.cancel();
        cameraStates[currentWorkspace].pos.copy(camera.position);
        cameraStates[currentWorkspace].target.copy(controls.target);
        currentWorkspace = nextWorkspace;
        camera.position.copy(cameraStates[nextWorkspace].pos);
        controls.target.copy(cameraStates[nextWorkspace].target);
        transitionActive = false;
        controls.update();
      }
      const isDev = nextWorkspace === 'developer';
      const showImported =
        isDev &&
        latestPropsRef.current.previewSource === 'imported' &&
        Boolean(mountedImportedPreview && !mountedImportedPreview.isDisposed());
      characterGroup.visible = !isDev;
      floorGroup.visible = !isDev;
      devHelpersGroup.visible = isDev;
      developerPreviewGroup.visible = isDev && !showImported;
      importedAssetPreviewGroup.visible = showImported;
      importedSelectionOverlayGroup.visible =
        showImported &&
        Boolean(
          mountedImportedPreview &&
            !mountedImportedPreview.isPartial &&
            mountedSelectionOverlayBundle &&
            mountedSelectionOverlayBundle.status === 'ready'
        );
      devGrid.visible = isDev && Boolean(cfg.showGrid);
      devAxes.visible = isDev && Boolean(cfg.showAxes);
      applyClipAndOrbitRange(isDev ? devViewportRange : sculptViewportRange);
      fog.density = isDev
        ? devViewportRange?.fogDensity ?? 0.025
        : activeNonHumanFogDensity ??
          (latestPropsRef.current.appearance.showBody ? 0.011 : 0.055);
      requestRender();
    };

    apiRef.current = {
      rebuildGeometry,
      syncDeveloperPreview,
      syncDeveloperActiveHighlight,
      syncDeveloperVisualization,
      reframeDeveloperPreview,
      syncImportedAssetPreview,
      syncImportedSelectionOverlay,
      reframeImportedAssetPreview,
      updateAppearance,
      setCameraPreset,
      setDockOffset,
      applyViewportConfig,
    };

    rebuildGeometry(true);

    if (!isSoftwareGl) {
      renderer.compile(scene, camera);
    }

    const handleResize = () => {
      if (!container) return;
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w === 0 || h === 0) return;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2));
      requestRender();
    };
    const ro = new ResizeObserver(handleResize);
    ro.observe(container);

    const onContextLost = (e: Event) => {
      e.preventDefault();
      pickPointerTracker.cancel();
      clearImportedSelectionOverlay();
      setContextLost(true);
    };
    const onContextRestored = () => {
      setContextLost(false);
      requestRender();
    };
    canvas.addEventListener('webglcontextlost', onContextLost);
    canvas.addEventListener('webglcontextrestored', onContextRestored);

    // Non-blocking primary-click interactive picking for Developer Mode imported OBJ previews (ANAT-303B).
    // Never calls preventDefault/stopPropagation so OrbitControls camera navigation stays unaffected.
    const onCanvasPointerDown = (e: PointerEvent) => {
      const ctxKey = getActivePickContextKey();
      pickPointerTracker.handlePointerDown(e, canvas, canvas.getBoundingClientRect(), ctxKey);
    };
    const onCanvasPointerMove = (e: PointerEvent) => {
      pickPointerTracker.handlePointerMove(e);
    };
    const onCanvasPointerUp = (e: PointerEvent) => {
      const ctxKey = getActivePickContextKey();
      const gesture = pickPointerTracker.handlePointerUp(
        e,
        canvas,
        canvas.getBoundingClientRect(),
        ctxKey
      );
      if (!gesture || isDisposed) return;

      const props = latestPropsRef.current;
      const preview = mountedImportedPreview;
      const selection = props.geometrySelection;
      if (!preview || preview.isDisposed() || !selection?.scope) {
        return;
      }

      const vis = resolveVisualizationVisibility(
        props.previewVisualizationMode,
        props.previewShowVertices
      );
      const result = pickImportedMeshElement({
        workspace: currentWorkspace,
        previewSource: props.previewSource,
        selectedModelId: props.previewModelId ?? null,
        preview,
        scope: selection.scope,
        kind: selection.activeKind,
        camera,
        viewport: gesture.viewport,
        options: {
          occlusionMode: vis.showSolid ? 'surface' : 'through',
          surfaceMesh: importedShadedMesh,
        },
      });
      onGeometryPickResultRef.current?.(result, gesture.modifierMode);
    };
    const onCanvasPointerCancel = (e: PointerEvent) => {
      pickPointerTracker.handlePointerCancel(e.pointerId);
    };
    const onCanvasWheel = () => {
      pickPointerTracker.markOrbitInteraction();
    };
    const onWindowBlur = () => {
      pickPointerTracker.cancel();
    };

    canvas.addEventListener('pointerdown', onCanvasPointerDown);
    canvas.addEventListener('pointermove', onCanvasPointerMove);
    canvas.addEventListener('pointerup', onCanvasPointerUp);
    canvas.addEventListener('pointercancel', onCanvasPointerCancel);
    canvas.addEventListener('wheel', onCanvasWheel, { passive: true });
    window.addEventListener('blur', onWindowBlur);

    return () => {
      isDisposed = true;
      pickPointerTracker.cancel();
      if (rebuildTimer !== null) {
        window.clearTimeout(rebuildTimer);
      }
      if (activeAbort) {
        activeAbort.abort();
      }
      if (devAbort) {
        devAbort.abort();
      }
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      ro.disconnect();
      controls.removeEventListener('start', onControlStart);
      controls.removeEventListener('change', onControlChange);
      controls.dispose();
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      canvas.removeEventListener('pointerdown', onCanvasPointerDown);
      canvas.removeEventListener('pointermove', onCanvasPointerMove);
      canvas.removeEventListener('pointerup', onCanvasPointerUp);
      canvas.removeEventListener('pointercancel', onCanvasPointerCancel);
      canvas.removeEventListener('wheel', onCanvasWheel);
      window.removeEventListener('blur', onWindowBlur);

      clearRenderedParts();
      clearDeveloperPreviewParts();
      clearImportedAssetObjects();
      disposeSavedDevDecoded();
      mountedDevDecoded = null;
      currentDevDecoded = null;
      eyeBaseTopology.dispose();
      eyeBaseGeo.dispose();

      shadowGeo.dispose();
      shadowMat.dispose();
      plinthGeo.dispose();
      plinthMat.dispose();
      ringGeo.dispose();
      ringMat.dispose();
      devGrid.geometry.dispose();
      if (Array.isArray(devGrid.material)) {
        devGrid.material.forEach((m) => m.dispose());
      } else {
        devGrid.material.dispose();
      }
      devAxes.geometry.dispose();
      if (Array.isArray(devAxes.material)) {
        devAxes.material.forEach((m) => m.dispose());
      } else {
        devAxes.material.dispose();
      }
      headMat.dispose();
      eyeMat.dispose();
      hairMat.dispose();
      devPrimaryMat.dispose();
      devActivePrimaryMat.dispose();
      devEyeMat.dispose();
      devHairMat.dispose();
      devActiveHairMat.dispose();
      devEdgeMat.dispose();
      devSolidEdgeMat.dispose();
      devActiveEdgeMat.dispose();
      devPointsMat.dispose();
      devActivePointsMat.dispose();
      importedSolidMat.dispose();
      importedPolyFaceMat.dispose();
      importedEdgeMat.dispose();
      importedSolidEdgeMat.dispose();
      importedBoundaryEdgeMat.dispose();
      importedNonManifoldEdgeMat.dispose();
      importedPointsMat.dispose();
      selFaceActiveMat.dispose();
      selFaceSubtleMat.dispose();
      selEdgeActiveMat.dispose();
      selEdgeSubtleMat.dispose();
      selVertexActiveMat.dispose();
      selVertexSubtleMat.dispose();
      devEyeTex.dispose();
      wireMat.dispose();
      currentEyeTex.dispose();
      textures.dispose();
      envTex.dispose();
      renderer.dispose();

      if (container.contains(canvas)) {
        container.removeChild(canvas);
      }
      apiRef.current = null;
    };
  }, []);

  // Reactive model-aware geometry rebuilds
  useEffect(() => {
    apiRef.current?.rebuildGeometry(false);
  }, [
    modelId,
    modelDetail,
    selectionError,
    face,
    body,
    extraValues,
    parameterValues,
    resolution,
    appearance.showBody,
    appearance.lipColor,
    appearance.lipIntensity,
    appearance.skinTone,
  ]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reactive appearance updates
  useEffect(() => {
    apiRef.current?.updateAppearance(appearance);
  }, [appearance]);

  // Smooth camera view switches
  useEffect(() => {
    if (cameraTrigger === 0) return;
    apiRef.current?.setCameraPreset(cameraView, dockOpen, appearance.showBody);
  }, [cameraView, cameraTrigger]); // eslint-disable-line react-hooks/exhaustive-deps

  // Automatically frame full body vs head bust when toggled on human-compatible models
  const prevShowBodyRef = useRef(appearance.showBody);
  useEffect(() => {
    if (prevShowBodyRef.current === appearance.showBody) return;
    prevShowBodyRef.current = appearance.showBody;
    if (!isHumanCompatibleModel(modelId, modelDetail)) return;
    apiRef.current?.setCameraPreset(cameraView, dockOpen, appearance.showBody);
  }, [appearance.showBody]); // eslint-disable-line react-hooks/exhaustive-deps

  // Gently re-frame target vertically when bottom dock expands/collapses
  const mountedDockRef = useRef(false);
  useEffect(() => {
    if (!mountedDockRef.current) {
      mountedDockRef.current = true;
      return;
    }
    apiRef.current?.setDockOffset(dockOpen, appearance.showBody);
  }, [dockOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  // Switch shared viewport configuration without regenerating Sculpt geometry
  const mountedViewportRef = useRef(false);
  useEffect(() => {
    if (!mountedViewportRef.current) {
      mountedViewportRef.current = true;
      if (viewportConfig.workspace === 'sculpt') return;
    }
    apiRef.current?.applyViewportConfig(viewportConfig);
  }, [viewportConfig.workspace, viewportConfig.showGrid, viewportConfig.showAxes]); // eslint-disable-line react-hooks/exhaustive-deps

  // Synchronize Developer Mode's isolated read-only 3D model preview
  const previewVisibleKey = previewVisibleComponentIds.join('|');
  useEffect(() => {
    apiRef.current?.syncDeveloperPreview();
  }, [
    viewportConfig.workspace,
    previewModelId,
    previewModelDetail,
    previewOverrideMesh,
    previewSelectionError,
    previewComponentError,
    previewVisibleKey,
  ]); // eslint-disable-line react-hooks/exhaustive-deps

  // Update active component highlight without hiding other components or moving camera
  useEffect(() => {
    apiRef.current?.syncDeveloperActiveHighlight();
  }, [previewActiveComponentId]);

  // Update Developer Mode topology visualization without rebuilding geometry or moving camera
  useEffect(() => {
    apiRef.current?.syncDeveloperVisualization();
  }, [previewVisualizationMode, previewShowVertices]);

  // Explicit Developer Mode camera re-frame on visible components
  useEffect(() => {
    if (previewFrameTrigger === 0) return;
    apiRef.current?.reframeDeveloperPreview();
  }, [previewFrameTrigger]);

  // Synchronize Developer Mode's isolated read-only imported OBJ asset preview
  useEffect(() => {
    apiRef.current?.syncImportedAssetPreview();
  }, [
    viewportConfig.workspace,
    previewSource,
    importedAssetPreview,
    importedVisualizationOptions.showSourcePolygons,
    importedVisualizationOptions.highlightBoundaryEdges,
    importedVisualizationOptions.highlightNonManifoldEdges,
    previewVisualizationMode,
    previewShowVertices,
  ]);

  // Deliberate Fit Imported Mesh camera framing (never triggered automatically)
  useEffect(() => {
    if (importedFrameTrigger === 0) return;
    apiRef.current?.reframeImportedAssetPreview();
  }, [importedFrameTrigger]);

  // Update Developer Mode selection-owned overlay geometries without rebuilding base mesh
  useEffect(() => {
    apiRef.current?.syncImportedSelectionOverlay();
  }, [
    viewportConfig.workspace,
    previewSource,
    importedAssetPreview,
    geometrySelection?.selectionRevision,
    geometrySelection?.activeKind,
    geometrySelection?.scope,
  ]);

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#141518]">
      <div ref={mountRef} className="h-full w-full" />

      {backendError && !contextLost && viewportConfig.workspace === 'sculpt' && (
        <div
          role="alert"
          className="pointer-events-auto fixed left-1/2 top-16 z-30 -translate-x-1/2 rounded-lg border border-red-400/30 bg-[#221618]/95 px-4 py-2 text-xs text-red-200 shadow-lg"
        >
          {backendError}
        </div>
      )}

      {developerPreviewError && !contextLost && viewportConfig.workspace === 'developer' && (
        <div
          role="alert"
          className="pointer-events-auto fixed left-1/2 top-28 z-30 -translate-x-1/2 rounded-lg border border-red-400/30 bg-[#221618]/95 px-4 py-2 text-xs text-red-200 shadow-lg"
        >
          {developerPreviewError}
        </div>
      )}

      {contextLost && (
        <div className="pointer-events-auto fixed inset-0 z-30 flex flex-col items-center justify-center bg-[#141518]/95 text-center px-6">
          <p className="font-display text-lg font-medium text-[#eceef2]">
            Graphics context paused
          </p>
          <p className="mt-2 max-w-sm text-sm text-[#949aa6]">
            The 3D renderer was interrupted by the browser. Reload the page to resume sculpting.
          </p>
        </div>
      )}
    </div>
  );
}
