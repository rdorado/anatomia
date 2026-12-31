/**
 * ANAT-303D: Phase 2.4 Geometry Selection — Connected 30-Step Closure E2E.
 *
 * Exercises the complete connected Phase 2.4 workflow against a live pure-Python
 * backend subprocess with an isolated temporary ANATOMIA_DATA_DIR using the real
 * ANAT-301/302 backend HTTP APIs and ANAT-303A/303B/303C frontend state, picking,
 * modifier, and overlay modules:
 *   1-7.  Discover human -> create draft -> import OBJ (1 quad + 1 triangle + shared
 *         source vertices + canonical perimeter edges) -> verify immutable asset identity
 *         -> fetch topology summary -> load imported preview -> establish GeometrySelectionScope
 *   8-21. Vertex tool pick v:0 -> Edge tool pick canonical perimeter edge (rejecting
 *         quad fan diagonal) -> Face tool pick both derived triangles of quad (both -> f:0)
 *         -> Shift+add f:1 -> Ctrl/Cmd+toggle -> Alt+remove -> Clear active kind -> Clear All
 *         + verify orbit drag suppression & solid vs wireframe occlusion
 *   22-26. Verify overlay geometry matches canonical source IDs (quad=2 tris, pent/tri exact,
 *         independent buffers, idempotent disposal, budget non-truncation) -> switch procedural
 *         vs imported preview -> verify duplicate identical re-import preserves scope/selection
 *         -> import second modified OBJ & switch asset -> verify stale selection clears
 *   27-30. Close & reopen draft across cold backend restart -> verify selection resets to empty,
 *         asset identity & canonical v:/e:/f: topology stay identical, zero modelRevision /
 *         geometryConfigRevision / procedural cache / dirty-state mutation from selection,
 *         cross-draft isolation, and bit-for-bit packaged human invariance.
 *
 * Disclosure: Executes pure Three.js projection/raycasting and BufferGeometry overlay
 * construction in Node against live backend HTTP APIs; does not claim real browser
 * WebGL canvas rendering or native OS pointer delivery.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import {
  MeshAssetApiError,
  createModelDraft,
  fetchDraftMeshAssetTopologyPage,
  fetchDraftMeshAssetTopologySummary,
  fetchModelCatalog,
  fetchModelDetail,
  importDraftMeshAsset,
  listDraftMeshAssets,
} from '../../src/api/backendClient';
import {
  applyDeveloperGeometryPick,
  clearDeveloperGeometrySelection,
  clearDeveloperGeometrySelectionKind,
  createInitialDeveloperState,
  getDeveloperGeometrySelection,
  setDeveloperGeometryElementKind,
  setDeveloperGeometrySelectionScope,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  closeDeveloperDraft,
  reopenDeveloperDraft,
} from '../../src/workspaces/developer/draftLifecycle';
import {
  createViewportPickPointerTracker,
  pickImportedMeshElement,
  resolveGeometryPickingEligibility,
  type GeometryPickViewport,
} from '../../src/workspaces/developer/geometryPicking';
import {
  createGeometrySelectionScopeFromTopologySummary,
  getGeometrySelectionCounts,
  reconcileGeometrySelectionWithTopologySummary,
} from '../../src/workspaces/developer/geometrySelection';
import {
  buildGeometrySelectionOverlayBundle,
  evaluateGeometrySelectionOverlayBudget,
} from '../../src/workspaces/developer/geometrySelectionOverlay';
import {
  loadImportedMeshPreview,
  type DeveloperPreviewSource,
} from '../../src/workspaces/developer/importedMeshPreview';
import {
  createInitialCatalogState,
  createInitialSculptSelectionState,
  selectDeveloperModel,
  selectSculptModel,
  type ModelCatalogState,
} from '../../src/workspaces/modelSelectionState';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const SERVER_SCRIPT = path.join(REPO_ROOT, 'python_backend', 'server.py');
const PACKAGED_HUMAN_DIR = path.join(REPO_ROOT, 'data', 'models', 'human');

/**
 * Quad f:0 (v:0..v:3 -> 2 fan triangles: (0,1,2) & (0,2,3), internal diagonal (0,2))
 * + adjacent Triangle f:1 sharing source vertices v:1 & v:2 with v:4 (2, 0.5, 0)
 * + occluded back triangle f:2 behind quad f:0 at z = -1 (v:5, v:6, v:7) to test solid vs wireframe occlusion!
 *
 * Source vertices (8):
 *   v:0 (0, 0, 0), v:1 (1, 0, 0), v:2 (1, 1, 0), v:3 (0, 1, 0), v:4 (2, 0.5, 0),
 *   v:5 (0.2, 0.2, -1), v:6 (0.8, 0.2, -1), v:7 (0.5, 0.8, -1)
 * Canonical perimeter edges (9):
 *   e:0=(0,1), e:1=(0,3), e:2=(1,2), e:3=(1,4), e:4=(2,3), e:5=(2,4), e:6=(5,6), e:7=(5,7), e:8=(6,7)
 */
const OBJ_ASSET_A = [
  '# ANAT-303D Phase 2.4 Closure Fixture A (Quad + Shared-Vertex Triangle + Occluded Back Triangle)',
  'o SelectionClosureMeshA',
  'v 0.0 0.0 0.0',
  'v 1.0 0.0 0.0',
  'v 1.0 1.0 0.0',
  'v 0.0 1.0 0.0',
  'v 2.0 0.5 0.0',
  'v 0.2 0.2 -1.0',
  'v 0.8 0.2 -1.0',
  'v 0.5 0.8 -1.0',
  'f 1 2 3 4',
  'f 2 5 3',
  'f 6 7 8',
  '',
].join('\n');

// Second distinct OBJ asset (changed source bytes -> distinct assetId & contentSha256)
const OBJ_ASSET_B = [
  '# ANAT-303D Phase 2.4 Closure Fixture B',
  'o SelectionClosureMeshB',
  'v 0.0 0.0 0.0',
  'v 1.5 0.0 0.0',
  'v 0.75 1.2 0.0',
  'f 1 2 3',
  '',
].join('\n');

interface StartedBackend {
  proc: ChildProcess;
  baseUrl: string;
  stop: () => Promise<void>;
}

async function startBackend(dataDir: string): Promise<StartedBackend> {
  const pythonCmd = process.platform === 'win32' ? 'python' : 'python3';
  const proc = spawn(
    pythonCmd,
    [SERVER_SCRIPT, '--host', '127.0.0.1', '--port', '0', '--data-dir', dataDir],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, ANATOMIA_DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  const baseUrl = await new Promise<string>((resolve, reject) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for backend startup. stderr=${stderrBuf}`));
    }, 20000);

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const match = stdoutBuf.match(/ANATOMIA_SERVER_READY\s+port=(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${match[1]}`);
      }
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Backend exited prematurely with code ${code}. stderr=${stderrBuf}`));
    });
  });

  const stop = async () => {
    if (proc.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      proc.once('exit', () => resolve());
      proc.kill();
      setTimeout(() => {
        if (proc.exitCode === null) {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
        resolve();
      }, 4000);
    });
  };

  return { proc, baseUrl, stop };
}

function hashDirectoryBitForBit(dirPath: string): string {
  const hash = crypto.createHash('sha256');
  const walk = (cur: string) => {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      const rel = path.relative(dirPath, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        hash.update(`D:${rel}\n`);
        walk(full);
      } else if (entry.isFile()) {
        hash.update(`F:${rel}\n`);
        hash.update(fs.readFileSync(full));
        hash.update('\n');
      }
    }
  };
  walk(dirPath);
  return hash.digest('hex');
}

function hashGeneratedResponse(raw: any): string {
  const h = crypto.createHash('sha256');
  const comps = raw?.components ?? {};
  for (const cid of Object.keys(comps).sort()) {
    const meshes = comps[cid]?.meshes ?? {};
    for (const mname of Object.keys(meshes).sort()) {
      h.update(`${cid}:${mname}`);
      h.update(meshes[mname]?.positions ?? '');
      h.update(meshes[mname]?.normals ?? '');
      h.update(meshes[mname]?.uvs ?? '');
      h.update(meshes[mname]?.colors ?? '');
      h.update(meshes[mname]?.indices ?? '');
    }
  }
  h.update(String(raw?.groundY ?? ''));
  return h.digest('hex');
}

function projectWorld(
  pt: THREE.Vector3,
  camera: THREE.Camera,
  width = 800,
  height = 600
): GeometryPickViewport {
  camera.updateMatrixWorld(true);
  const ndc = pt.clone().project(camera);
  return {
    pointerX: (ndc.x + 1) * 0.5 * width,
    pointerY: (1 - ndc.y) * 0.5 * height,
    width,
    height,
  };
}

test('ANAT-303D Phase 2.4 Closure E2E: Connected 30-Step Geometry Selection, Picking, Modifiers, Overlays, Lifecycle & Invariance Workflow', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-anat303d-e2e-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const packagedShaBefore = hashDirectoryBitForBit(PACKAGED_HUMAN_DIR);
  const originalFetch = globalThis.fetch;
  let backend: StartedBackend | null = null;
  let networkCallCount = 0;

  const installFetchProxy = (baseUrl: string) => {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      networkCallCount += 1;
      if (typeof input === 'string' && input.startsWith('/')) {
        return originalFetch(`${baseUrl}${input}`, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;
  };

  try {
    backend = await startBackend(dataDir);
    installFetchProxy(backend.baseUrl);

    // 1. Discover packaged human model & capture packaged procedural geometry baseline
    const initialCatalogRes = await fetchModelCatalog();
    const humanSummary = initialCatalogRes.models.find((m) => m.modelId === 'human');
    assert.ok(humanSummary, 'Packaged human model must be present in catalog');
    assert.equal(humanSummary.origin, 'packaged');

    const humanGenBeforeRes = await originalFetch(`${backend.baseUrl}/api/models/human/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'low', components: ['head'] }),
    });
    assert.equal(humanGenBeforeRes.status, 200);
    const humanMeshHashBefore = hashGeneratedResponse(await humanGenBeforeRes.json());

    // 2. Create editable draft from packaged human
    const created = await createModelDraft('human', 'Phase 2.4 Selection Closure Draft');
    const draftId = created.modelId;
    const draftDetailBefore = await fetchModelDetail(draftId);
    const initialGeomRev = draftDetailBefore.geometryConfigRevision;
    assert.ok(draftDetailBefore.modelRevision);
    assert.ok(initialGeomRev);

    // Warm procedural cache for the draft
    const warmRes = await originalFetch(`${backend.baseUrl}/api/models/${draftId}/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'low', components: ['head'] }),
    });
    assert.equal(warmRes.status, 200);
    const draftMeshHashBefore = hashGeneratedResponse(await warmRes.json());

    // 3. Import OBJ Fixture A (1 quad + 1 shared-vertex triangle + 1 occluded back triangle)
    const objABytes = new TextEncoder().encode(OBJ_ASSET_A);
    const expectedShaA = crypto.createHash('sha256').update(objABytes).digest('hex');
    const importA = await importDraftMeshAsset(draftId, {
      file: new Blob([objABytes], { type: 'text/plain' }),
      filename: 'selection_patch_a.obj',
      format: 'obj',
      expectedModelRevision: draftDetailBefore.modelRevision,
    });
    assert.equal(importA.imported, true);
    assert.equal(importA.noOp, false);

    // 4. Verify immutable asset identity, modelRevision advance, and invariant geometryConfigRevision
    const assetA = importA.asset;
    assert.ok(importA.modelRevision, 'Expected non-null modelRevision after import A');
    const revAfterImportA = importA.modelRevision;
    assert.equal(assetA.contentSha256, expectedShaA);
    assert.equal(assetA.assetId, `asset_sha256_${expectedShaA.slice(0, 24)}`);
    assert.equal(assetA.bindingStatus, 'unbound');
    assert.notEqual(importA.modelRevision, draftDetailBefore.modelRevision);
    assert.equal(importA.geometryConfigRevision, initialGeomRev);

    // 5. Fetch authoritative topology summary & verify canonical edge/provenance parity with backend
    const summaryA = await fetchDraftMeshAssetTopologySummary(draftId, assetA.assetId);
    assert.equal(summaryA.integrityVerified, true);
    assert.equal(summaryA.topologySchemaVersion, '1.0');
    assert.equal(summaryA.identityScope, 'immutable_asset_content');
    assert.equal(summaryA.counts.vertices, 8);
    assert.equal(summaryA.counts.faces, 3);
    assert.equal(summaryA.counts.edges, 9);
    assert.equal(summaryA.counts.triangles, 4); // quad (2) + tri (1) + back tri (1)

    const edgePage = await fetchDraftMeshAssetTopologyPage(draftId, assetA.assetId, {
      elementKind: 'edges',
      offset: 0,
      limit: 100,
    });
    const triPage = await fetchDraftMeshAssetTopologyPage(draftId, assetA.assetId, {
      elementKind: 'triangles',
      includeTriangles: true,
      offset: 0,
      limit: 100,
    });
    assert.equal(edgePage.elements?.edges?.length, 9);
    assert.deepEqual(
      triPage.triangulation.triangles.map((t) => t.sourceFaceId),
      ['f:0', 'f:0', 'f:1', 'f:2']
    );

    // 6. Load imported mesh preview (verified content cross-checked against summary)
    const previewA = await loadImportedMeshPreview(draftId, assetA.assetId, {
      originalFilename: assetA.originalFilename,
      existingSummary: summaryA,
    });

    // Verify client canonical edges match backend e:0..e:8 exactly
    const backendEdgePairs = (edgePage.elements?.edges ?? []).map((e) => e.vertexIndices);
    for (let i = 0; i < 9; i += 1) {
      assert.deepEqual(
        [
          previewA.canonicalTopology.edgeEndpoints[i * 2],
          previewA.canonicalTopology.edgeEndpoints[i * 2 + 1],
        ],
        backendEdgePairs[i]
      );
    }

    // 7. Establish DeveloperWorkspaceState & GeometrySelectionScope (and track zero per-click fetches!)
    const updatedCatalogRes = await fetchModelCatalog();
    const catalogState: ModelCatalogState = {
      ...createInitialCatalogState(),
      loaded: true,
      models: updatedCatalogRes.models,
      errors: updatedCatalogRes.errors,
    };
    const sculptInitial = createInitialSculptSelectionState('human');

    let devState = selectDeveloperModel(createInitialDeveloperState(), draftId, catalogState);
    const scopeA = createGeometrySelectionScopeFromTopologySummary(summaryA, {
      modelId: draftId,
      assetId: assetA.assetId,
      contentSha256: assetA.contentSha256,
    });
    assert.ok(scopeA);
    devState = setDeveloperGeometrySelectionScope(devState, scopeA);

    let previewSource: DeveloperPreviewSource = 'imported';
    const elig = resolveGeometryPickingEligibility({
      workspace: 'developer',
      previewSource,
      selectedModelId: draftId,
      importedAssetPreview: previewA,
      selectionScope: getDeveloperGeometrySelection(devState).scope,
    });
    assert.equal(elig.enabled, true);

    const netCallsBeforeSelection = networkCallCount;
    const camera = new THREE.PerspectiveCamera(45, 800 / 600, 0.1, 100);
    camera.position.set(0.8, 0.5, 5);
    camera.lookAt(0.8, 0.5, 0);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();

    // 8-10. Activate Vertex tool, pick source vertex v:0, verify count = 1
    devState = setDeveloperGeometryElementKind(devState, 'vertex');
    const v0Pick = pickImportedMeshElement({
      workspace: 'developer',
      previewSource,
      selectedModelId: draftId,
      preview: previewA,
      scope: getDeveloperGeometrySelection(devState).scope,
      kind: 'vertex',
      camera,
      viewport: projectWorld(new THREE.Vector3(0, 0, 0), camera),
      options: { occlusionMode: 'surface' },
    });
    assert.equal(v0Pick.status, 'hit');
    assert.equal(v0Pick.hit?.reference.elementId, 'v:0');
    devState = applyDeveloperGeometryPick(devState, v0Pick, 'replace');
    assert.equal(getGeometrySelectionCounts(getDeveloperGeometrySelection(devState)).vertices, 1);
    assert.deepEqual(getDeveloperGeometrySelection(devState).selectedVertexIds, ['v:0']);

    // Solid vs wireframe occlusion audit: v:5 (0.2, 0.2, -1) is occluded behind quad f:0 in surface mode, pickable in through mode
    const vpOccludedV5 = projectWorld(new THREE.Vector3(0.2, 0.2, -1), camera);
    const occSolid = pickImportedMeshElement({
      workspace: 'developer',
      previewSource,
      selectedModelId: draftId,
      preview: previewA,
      scope: scopeA,
      kind: 'vertex',
      camera,
      viewport: vpOccludedV5,
      options: { occlusionMode: 'surface' },
    });
    assert.equal(occSolid.status, 'miss', 'Solid surface occlusion must reject back vertex behind quad');
    const occWire = pickImportedMeshElement({
      workspace: 'developer',
      previewSource,
      selectedModelId: draftId,
      preview: previewA,
      scope: scopeA,
      kind: 'vertex',
      camera,
      viewport: vpOccludedV5,
      options: { occlusionMode: 'through' },
    });
    assert.equal(occWire.status, 'hit');
    assert.equal(occWire.hit?.reference.elementId, 'v:5');

    // 11-13. Activate Edge tool, verify internal quad fan diagonal (0,2) misses, pick canonical perimeter edge e:0=(0,1)
    devState = setDeveloperGeometryElementKind(devState, 'edge');
    const diagPick = pickImportedMeshElement({
      workspace: 'developer',
      previewSource,
      selectedModelId: draftId,
      preview: previewA,
      scope: scopeA,
      kind: 'edge',
      camera,
      viewport: projectWorld(new THREE.Vector3(0.5, 0.5, 0), camera),
      options: { occlusionMode: 'surface' },
    });
    assert.equal(diagPick.status, 'miss', 'Internal quad fan diagonal must never be pickable');

    const e0Pick = pickImportedMeshElement({
      workspace: 'developer',
      previewSource,
      selectedModelId: draftId,
      preview: previewA,
      scope: scopeA,
      kind: 'edge',
      camera,
      viewport: projectWorld(new THREE.Vector3(0.5, 0, 0), camera),
      options: { occlusionMode: 'surface' },
    });
    assert.equal(e0Pick.status, 'hit');
    assert.equal(e0Pick.hit?.reference.elementId, 'e:0');
    devState = applyDeveloperGeometryPick(devState, e0Pick, 'replace');
    assert.equal(getGeometrySelectionCounts(getDeveloperGeometrySelection(devState)).edges, 1);
    assert.deepEqual(getDeveloperGeometrySelection(devState).selectedEdgeIds, ['e:0']);
    // Switching to Edge preserved Vertex selection v:0
    assert.deepEqual(getDeveloperGeometrySelection(devState).selectedVertexIds, ['v:0']);

    // 14-16. Activate Face tool, pick BOTH derived triangles of quad f:0 -> both map to f:0
    devState = setDeveloperGeometryElementKind(devState, 'face');
    const f0Tri0 = pickImportedMeshElement({
      workspace: 'developer',
      previewSource,
      selectedModelId: draftId,
      preview: previewA,
      scope: scopeA,
      kind: 'face',
      camera,
      viewport: projectWorld(new THREE.Vector3(0.75, 0.25, 0), camera),
    });
    const f0Tri1 = pickImportedMeshElement({
      workspace: 'developer',
      previewSource,
      selectedModelId: draftId,
      preview: previewA,
      scope: scopeA,
      kind: 'face',
      camera,
      viewport: projectWorld(new THREE.Vector3(0.25, 0.75, 0), camera),
    });
    assert.equal(f0Tri0.status, 'hit');
    assert.equal(f0Tri1.status, 'hit');
    assert.equal(f0Tri0.hit?.reference.elementId, 'f:0');
    assert.equal(f0Tri1.hit?.reference.elementId, 'f:0');
    devState = applyDeveloperGeometryPick(devState, f0Tri0, 'replace');
    assert.deepEqual(getDeveloperGeometrySelection(devState).selectedFaceIds, ['f:0']);

    // 17. Add adjacent triangle face f:1 with Shift+click ('add')
    const f1Pick = pickImportedMeshElement({
      workspace: 'developer',
      previewSource,
      selectedModelId: draftId,
      preview: previewA,
      scope: scopeA,
      kind: 'face',
      camera,
      viewport: projectWorld(new THREE.Vector3(1.4, 0.5, 0), camera),
    });
    assert.equal(f1Pick.status, 'hit');
    assert.equal(f1Pick.hit?.reference.elementId, 'f:1');
    devState = applyDeveloperGeometryPick(devState, f1Pick, 'add');
    assert.deepEqual(getDeveloperGeometrySelection(devState).selectedFaceIds, ['f:0', 'f:1']);

    // 18. Toggle selection with Ctrl/Cmd ('toggle')
    devState = applyDeveloperGeometryPick(devState, f0Tri1, 'toggle');
    assert.deepEqual(getDeveloperGeometrySelection(devState).selectedFaceIds, ['f:1']);
    devState = applyDeveloperGeometryPick(devState, f0Tri0, 'toggle');
    assert.deepEqual(getDeveloperGeometrySelection(devState).selectedFaceIds, ['f:0', 'f:1']);

    // 19. Remove selection with Alt ('remove')
    devState = applyDeveloperGeometryPick(devState, f1Pick, 'remove');
    assert.deepEqual(getDeveloperGeometrySelection(devState).selectedFaceIds, ['f:0']);

    // Verify orbit drag (> 4px) is suppressed and does not alter selection
    const tracker = createViewportPickPointerTracker(4);
    const fakeCanvas = { id: 'canvas' };
    const rect = { left: 0, top: 0, width: 800, height: 600 };
    const ctxKey = `${draftId}::${assetA.assetId}::${assetA.contentSha256}::face::imported`;
    tracker.handlePointerDown(
      { pointerId: 1, button: 0, isPrimary: true, clientX: 400, clientY: 300, target: fakeCanvas },
      fakeCanvas,
      rect,
      ctxKey
    );
    tracker.handlePointerMove({
      pointerId: 1,
      button: 0,
      isPrimary: true,
      clientX: 425,
      clientY: 305,
      target: fakeCanvas,
    });
    assert.equal(
      tracker.handlePointerUp(
        { pointerId: 1, button: 0, isPrimary: true, clientX: 425, clientY: 305, target: fakeCanvas },
        fakeCanvas,
        rect,
        ctxKey
      ),
      null
    );

    // 22. Verify selection overlay geometry matches canonical source IDs (v:0, e:0, quad f:0 -> 2 triangles!)
    const overlayBundle = buildGeometrySelectionOverlayBundle(
      previewA,
      getDeveloperGeometrySelection(devState)
    );
    assert.equal(overlayBundle.status, 'ready');
    assert.equal(overlayBundle.truncated, false);
    assert.equal(overlayBundle.counts.vertices, 1);
    assert.equal(overlayBundle.counts.edges, 1);
    assert.equal(overlayBundle.counts.faces, 1);
    assert.equal(overlayBundle.counts.faceTriangles, 2); // quad f:0 expands to both derived triangles
    assert.equal(overlayBundle.geometries.vertices?.getAttribute('position').count, 1);
    assert.equal(overlayBundle.geometries.edges?.getAttribute('position').count, 2);
    assert.equal(overlayBundle.geometries.faces?.getAttribute('position').count, 6);
    assert.notEqual(
      overlayBundle.geometries.faces?.getAttribute('position'),
      previewA.geometries.shadedGeometry.getAttribute('position')
    );

    // Verify budget limit refuses oversized overlay without silent truncation
    const overBudget = evaluateGeometrySelectionOverlayBudget(
      previewA,
      getDeveloperGeometrySelection(devState),
      { maxOverlayFaceTriangles: 1 }
    );
    assert.equal(overBudget.status, 'budget_exceeded');
    assert.equal(overBudget.truncated, false);
    assert.ok(overBudget.limitNotice);

    // Dispose overlay idempotently without harming base preview
    overlayBundle.dispose();
    overlayBundle.dispose();
    assert.equal(overlayBundle.isDisposed(), true);
    assert.equal(previewA.isDisposed(), false);

    // 20-21. Verify active-kind Clear preserves other kinds, then Clear All clears all kinds
    const afterClearFaces = clearDeveloperGeometrySelectionKind(devState);
    assert.deepEqual(getDeveloperGeometrySelection(afterClearFaces).selectedFaceIds, []);
    assert.deepEqual(getDeveloperGeometrySelection(afterClearFaces).selectedVertexIds, ['v:0']);
    assert.deepEqual(getDeveloperGeometrySelection(afterClearFaces).selectedEdgeIds, ['e:0']);

    const afterClearAll = clearDeveloperGeometrySelection(devState);
    assert.equal(getGeometrySelectionCounts(getDeveloperGeometrySelection(afterClearAll)).total, 0);
    assert.equal(getDeveloperGeometrySelection(afterClearAll).scope?.assetId, assetA.assetId);

    // Zero network calls occurred during all picking, modifier, overlay, and clear operations!
    assert.equal(networkCallCount, netCallsBeforeSelection);
    assert.equal(devState.isDirty, false);

    // 23-24. Switch procedural <-> imported preview: picking disables & overlays hide in procedural without mutating selection
    previewSource = 'procedural';
    const procElig = resolveGeometryPickingEligibility({
      workspace: 'developer',
      previewSource,
      selectedModelId: draftId,
      importedAssetPreview: previewA,
      selectionScope: getDeveloperGeometrySelection(devState).scope,
    });
    assert.equal(procElig.enabled, false);
    assert.deepEqual(getDeveloperGeometrySelection(devState).selectedFaceIds, ['f:0']);
    previewSource = 'imported';

    // Duplicate identical re-import returns noOp and preserves existing selection scope & selections!
    const dupImport = await importDraftMeshAsset(draftId, {
      file: new Blob([objABytes], { type: 'text/plain' }),
      filename: 'selection_patch_a_copy.obj',
      format: 'obj',
      expectedModelRevision: revAfterImportA,
    });
    assert.equal(dupImport.noOp, true);
    assert.equal(dupImport.asset.assetId, assetA.assetId);
    const dupSummary = await fetchDraftMeshAssetTopologySummary(draftId, assetA.assetId);
    devState = {
      ...devState,
      geometrySelection: reconcileGeometrySelectionWithTopologySummary(
        getDeveloperGeometrySelection(devState),
        dupSummary,
        draftId,
        assetA.assetId
      ),
    };
    assert.deepEqual(getDeveloperGeometrySelection(devState).selectedFaceIds, ['f:0']);

    // 25-26. Import second distinct OBJ Asset B, switch imported asset -> stale selections clear!
    const objBBytes = new TextEncoder().encode(OBJ_ASSET_B);
    const importB = await importDraftMeshAsset(draftId, {
      file: new Blob([objBBytes], { type: 'text/plain' }),
      filename: 'selection_patch_b.obj',
      format: 'obj',
      expectedModelRevision: revAfterImportA,
    });
    assert.equal(importB.imported, true);
    assert.notEqual(importB.asset.assetId, assetA.assetId);
    assert.equal(importB.geometryConfigRevision, initialGeomRev);

    const summaryB = await fetchDraftMeshAssetTopologySummary(draftId, importB.asset.assetId);
    const scopeB = createGeometrySelectionScopeFromTopologySummary(summaryB, {
      modelId: draftId,
      assetId: importB.asset.assetId,
      contentSha256: importB.asset.contentSha256,
    });
    assert.ok(scopeB);

    // Stale topology summary for Asset A cannot resurrect Asset A selection after switching to Asset B
    devState = setDeveloperGeometrySelectionScope(devState, scopeB);
    assert.equal(getGeometrySelectionCounts(getDeveloperGeometrySelection(devState)).total, 0);
    assert.equal(getDeveloperGeometrySelection(devState).scope?.assetId, importB.asset.assetId);
    const afterStaleSummaryA = reconcileGeometrySelectionWithTopologySummary(
      getDeveloperGeometrySelection(devState),
      summaryA,
      draftId,
      importB.asset.assetId
    );
    assert.equal(afterStaleSummaryA.scope?.assetId, importB.asset.assetId);
    assert.equal(getGeometrySelectionCounts(afterStaleSummaryA).total, 0);

    // Cross-draft asset isolation check
    const siblingDraft = await createModelDraft('human', 'Phase 2.4 Sibling Draft');
    await assert.rejects(
      () => fetchDraftMeshAssetTopologySummary(siblingDraft.modelId, assetA.assetId),
      (err: unknown) => err instanceof MeshAssetApiError && err.status === 404
    );

    // Verify warm procedural cache was never invalidated and procedural mesh is bit-for-bit identical
    const warmAfterRes = await originalFetch(`${backend.baseUrl}/api/models/${draftId}/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'low', components: ['head'] }),
    });
    assert.equal(warmAfterRes.status, 200);
    const warmAfterJson = await warmAfterRes.json();
    assert.deepEqual(warmAfterJson.cacheMisses ?? [], []);
    assert.equal(hashGeneratedResponse(warmAfterJson), draftMeshHashBefore);

    // Dispose preview A cleanly before close/restart
    previewA.dispose();
    assert.equal(previewA.isDisposed(), true);

    // 27-29. Close draft, cold backend restart, reopen draft -> selection resets empty & asset identity unchanged
    const closedState = closeDeveloperDraft(devState);
    assert.equal(closedState.selectedModelId, null);
    assert.equal(getDeveloperGeometrySelection(closedState).scope, null);
    assert.equal(getGeometrySelectionCounts(getDeveloperGeometrySelection(closedState)).total, 0);

    await backend.stop();
    backend = await startBackend(dataDir);
    installFetchProxy(backend.baseUrl);

    const postRestartCatalogRes = await fetchModelCatalog();
    const postRestartCatalog: ModelCatalogState = {
      ...createInitialCatalogState(),
      loaded: true,
      models: postRestartCatalogRes.models,
      errors: postRestartCatalogRes.errors,
    };
    const reopenedState = reopenDeveloperDraft(closedState, draftId, postRestartCatalog);
    assert.equal(reopenedState.selectedModelId, draftId);
    assert.equal(getDeveloperGeometrySelection(reopenedState).scope, null);
    assert.equal(getGeometrySelectionCounts(getDeveloperGeometrySelection(reopenedState)).total, 0);

    const assetsAfterRestart = await listDraftMeshAssets(draftId);
    const persistedA = assetsAfterRestart.assets.find((a) => a.assetId === assetA.assetId);
    assert.ok(persistedA, 'Asset A must persist across cold restart');
    assert.equal(persistedA.contentSha256, expectedShaA);

    const summaryAfterRestart = await fetchDraftMeshAssetTopologySummary(draftId, assetA.assetId);
    assert.equal(summaryAfterRestart.contentSha256, expectedShaA);
    assert.equal(summaryAfterRestart.topologySchemaVersion, '1.0');
    assert.equal(summaryAfterRestart.counts.vertices, 8);
    assert.equal(summaryAfterRestart.counts.edges, 9);
    assert.equal(summaryAfterRestart.counts.faces, 3);

    // Verify no selection files were ever written to disk in the draft directory
    const draftRoot = path.join(dataDir, 'models', 'drafts', created.draftId);
    assert.equal(fs.existsSync(draftRoot), true, 'Expected draft directory on disk');
    const foundSelectionFiles: string[] = [];
    const walkDraft = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkDraft(full);
        else if (/selection/i.test(entry.name)) foundSelectionFiles.push(full);
      }
    };
    walkDraft(draftRoot);
    assert.deepEqual(foundSelectionFiles, []);

    // 30. Verify packaged human files, procedural geometry, and Sculpt Mode state remain unchanged
    const humanGenAfterRes = await originalFetch(`${backend.baseUrl}/api/models/human/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'low', components: ['head'] }),
    });
    assert.equal(humanGenAfterRes.status, 200);
    assert.equal(hashGeneratedResponse(await humanGenAfterRes.json()), humanMeshHashBefore);
    assert.equal(hashDirectoryBitForBit(PACKAGED_HUMAN_DIR), packagedShaBefore);
    assert.deepEqual(selectSculptModel(sculptInitial, 'human', postRestartCatalog), sculptInitial);
  } finally {
    globalThis.fetch = originalFetch;
    if (backend) {
      await backend.stop();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
