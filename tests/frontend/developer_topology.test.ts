import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as THREE from 'three';
import {
  DEFAULT_DEVELOPER_VISUALIZATION_MODE,
  DEVELOPER_VISUALIZATION_MODES,
  buildTopologyEdgeGeometry,
  getVisualizationModeLabel,
  isHighResolutionTopology,
  normalizeDeveloperVisualizationMode,
  resolveVertexPointSize,
  resolveVisualizationVisibility,
  summarizeTopologyParts,
} from '../../src/workspaces/developer/developerTopology';
import {
  createInitialDeveloperState,
  setDeveloperShowVertices,
  setDeveloperVisualizationMode,
  toggleDeveloperShowVertices,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import DeveloperToolbar from '../../src/workspaces/developer/DeveloperToolbar';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import WorkspaceManager from '../../src/workspaces/WorkspaceManager';
import {
  createInitialSculptSelectionState,
  getActiveSculptCustomization,
} from '../../src/workspaces/modelSelectionState';

function createIndexedQuad(): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  const positions = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    1, 1, 0,
    0, 1, 0,
  ]);
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1));
  return geo;
}

function createIndexedCube(): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  const positions = new Float32Array([
    -1, -1, -1,
     1, -1, -1,
     1,  1, -1,
    -1,  1, -1,
    -1, -1,  1,
     1, -1,  1,
     1,  1,  1,
    -1,  1,  1,
  ]);
  const indices = new Uint16Array([
    // back
    0, 2, 1, 0, 3, 2,
    // front
    4, 5, 6, 4, 6, 7,
    // left
    0, 4, 7, 0, 7, 3,
    // right
    1, 2, 6, 1, 6, 5,
    // bottom
    0, 1, 5, 0, 5, 4,
    // top
    3, 7, 6, 3, 6, 2,
  ]);
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  return geo;
}

describe('Developer Mode topology visualization state & modes', () => {
  it('defaults Developer Mode to Wireframe + Vertices with vertices visible', () => {
    assert.equal(DEFAULT_DEVELOPER_VISUALIZATION_MODE, 'wireframe-vertices');
    const state = createInitialDeveloperState();
    assert.equal(state.visualizationMode, 'wireframe-vertices');
    assert.equal(state.showVertices, true);

    assert.deepEqual(
      DEVELOPER_VISUALIZATION_MODES.map((m) => m.id),
      ['solid', 'wireframe', 'wireframe-vertices', 'solid-wireframe']
    );
    assert.equal(
      normalizeDeveloperVisualizationMode('unknown-mode'),
      'wireframe-vertices'
    );
  });

  it('resolves solid, edge, and vertex visibility accurately across all modes and vertex toggle', () => {
    assert.deepEqual(resolveVisualizationVisibility('solid', true), {
      showSolid: true,
      showEdges: false,
      showVertices: false,
    });
    assert.deepEqual(resolveVisualizationVisibility('wireframe', true), {
      showSolid: false,
      showEdges: true,
      showVertices: false,
    });
    assert.deepEqual(resolveVisualizationVisibility('wireframe-vertices', true), {
      showSolid: false,
      showEdges: true,
      showVertices: true,
    });
    assert.deepEqual(resolveVisualizationVisibility('wireframe-vertices', false), {
      showSolid: false,
      showEdges: true,
      showVertices: false,
    });
    assert.deepEqual(resolveVisualizationVisibility('solid-wireframe', true), {
      showSolid: true,
      showEdges: true,
      showVertices: false,
    });
  });

  it('keeps visualization mode independent from active component and component visibility', () => {
    const initial = {
      ...createInitialDeveloperState(),
      selectedModelId: 'human',
      visibleComponentIds: ['head', 'body'],
      activeComponentId: 'body',
      componentsByModelId: {
        human: {
          visibleComponentIds: ['head', 'body'],
          activeComponentId: 'body',
          componentError: null,
        },
      },
    };

    const solid = setDeveloperVisualizationMode(initial, 'solid');
    assert.equal(solid.visualizationMode, 'solid');
    assert.deepEqual(solid.visibleComponentIds, ['head', 'body']);
    assert.equal(solid.activeComponentId, 'body');
    assert.equal(solid.activeTool, 'none');

    const solidWire = setDeveloperVisualizationMode(solid, 'solid-wireframe');
    assert.equal(solidWire.visualizationMode, 'solid-wireframe');
    assert.deepEqual(solidWire.visibleComponentIds, ['head', 'body']);
    assert.equal(solidWire.activeComponentId, 'body');

    const hiddenVerts = toggleDeveloperShowVertices(solidWire);
    assert.equal(hiddenVerts.showVertices, false);
    assert.equal(hiddenVerts.visualizationMode, 'solid-wireframe');

    const restoredVerts = setDeveloperShowVertices(hiddenVerts, true);
    assert.equal(restoredVerts.showVertices, true);
    assert.equal(restoredVerts.activeComponentId, 'body');
  });
});

describe('Topology edge & vertex extraction for Three.js BufferGeometry', () => {
  it('computes exact vertex and edge counts on indexed geometry including internal triangulation edges', () => {
    const quad = createIndexedQuad();
    const quadTopo = buildTopologyEdgeGeometry(quad);
    assert.equal(quadTopo.indexed, true);
    assert.equal(quadTopo.vertexCount, 4);
    assert.equal(quadTopo.triangleCount, 2);
    // 4 outer perimeter edges + 1 internal diagonal = 5 unique edges
    assert.equal(quadTopo.edgeCount, 5);
    assert.ok(quadTopo.edgeGeometry);
    assert.equal(quadTopo.edgeGeometry.getIndex()?.count, 10);
    // Zero-copy position buffer reuse
    assert.equal(
      quadTopo.edgeGeometry.getAttribute('position'),
      quad.getAttribute('position')
    );

    const cube = createIndexedCube();
    const cubeTopo = buildTopologyEdgeGeometry(cube);
    assert.equal(cubeTopo.vertexCount, 8);
    assert.equal(cubeTopo.triangleCount, 12);
    // 12 cube edges + 6 face diagonals = 18 unique edges
    assert.equal(cubeTopo.edgeCount, 18);
    assert.ok(cubeTopo.edgeGeometry);
    assert.equal(cubeTopo.edgeGeometry.getIndex()?.count, 36);

    quadTopo.dispose();
    cubeTopo.dispose();
    quad.dispose();
    cube.dispose();
  });

  it('computes exact vertex and deduplicated edge counts on non-indexed geometry', () => {
    const indexedQuad = createIndexedQuad();
    const nonIndexedQuad = indexedQuad.toNonIndexed();
    const quadTopo = buildTopologyEdgeGeometry(nonIndexedQuad);

    assert.equal(quadTopo.indexed, false);
    assert.equal(quadTopo.vertexCount, 6);
    assert.equal(quadTopo.triangleCount, 2);
    // Shared diagonal is deduplicated so exactly 5 unique topology edges are emitted
    assert.equal(quadTopo.edgeCount, 5);
    assert.ok(quadTopo.edgeGeometry);
    assert.equal(
      quadTopo.edgeGeometry.getAttribute('position'),
      nonIndexedQuad.getAttribute('position')
    );

    const nonIndexedBox = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
    const boxTopo = buildTopologyEdgeGeometry(nonIndexedBox);
    assert.equal(boxTopo.indexed, false);
    assert.equal(boxTopo.vertexCount, 36);
    assert.equal(boxTopo.triangleCount, 12);
    assert.equal(boxTopo.edgeCount, 18);

    quadTopo.dispose();
    boxTopo.dispose();
    indexedQuad.dispose();
    nonIndexedQuad.dispose();
    nonIndexedBox.dispose();
  });

  it('handles empty, degenerate, and sphere primitive geometries cleanly', () => {
    const emptyGeo = new THREE.BufferGeometry();
    const emptyTopo = buildTopologyEdgeGeometry(emptyGeo);
    assert.equal(emptyTopo.edgeGeometry, null);
    assert.equal(emptyTopo.edgeCount, 0);
    assert.equal(emptyTopo.vertexCount, 0);
    assert.equal(emptyTopo.triangleCount, 0);
    assert.doesNotThrow(() => emptyTopo.dispose());

    const zeroPosGeo = new THREE.BufferGeometry();
    zeroPosGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
    const zeroPosTopo = buildTopologyEdgeGeometry(zeroPosGeo);
    assert.equal(zeroPosTopo.edgeGeometry, null);
    assert.equal(zeroPosTopo.vertexCount, 0);

    const degenerateGeo = new THREE.BufferGeometry();
    degenerateGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3)
    );
    degenerateGeo.setIndex([0, 0, 0]);
    const degenerateTopo = buildTopologyEdgeGeometry(degenerateGeo);
    assert.equal(degenerateTopo.edgeGeometry, null);
    assert.equal(degenerateTopo.edgeCount, 0);

    // Sphere primitive matching Viewport3D's shared eyeBaseGeo
    const sphereGeo = new THREE.SphereGeometry(1, 28, 28);
    const sphereTopo = buildTopologyEdgeGeometry(sphereGeo);
    assert.ok(sphereTopo.edgeGeometry);
    assert.equal(sphereTopo.vertexCount, sphereGeo.getAttribute('position').count);
    assert.ok(sphereTopo.edgeCount > 0);
    assert.equal(
      sphereTopo.edgeGeometry.getAttribute('position'),
      sphereGeo.getAttribute('position')
    );

    sphereTopo.dispose();
    // Disposing sphereTopo must never remove or corrupt sphereGeo's position buffer
    assert.ok(sphereGeo.getAttribute('position'));
    assert.equal(sphereGeo.getAttribute('position').count, sphereTopo.vertexCount);

    emptyGeo.dispose();
    zeroPosGeo.dispose();
    degenerateGeo.dispose();
    sphereGeo.dispose();
  });

  it('safely detaches shared position buffer on dispose without corrupting source BufferGeometry', () => {
    const source = createIndexedCube();
    const originalPos = source.getAttribute('position');
    const topo = buildTopologyEdgeGeometry(source);
    assert.ok(topo.edgeGeometry);
    assert.equal(topo.edgeGeometry.getAttribute('position'), originalPos);

    let disposeEvents = 0;
    topo.edgeGeometry.addEventListener('dispose', () => {
      disposeEvents += 1;
      // At the moment edgeGeometry disposes, shared position attribute must already be detached!
      assert.equal(topo.edgeGeometry!.getAttribute('position'), undefined);
    });

    topo.dispose();
    assert.equal(disposeEvents, 1);
    // Idempotent second dispose
    topo.dispose();
    assert.equal(disposeEvents, 1);
    // Source geometry retains its exact original position attribute
    assert.equal(source.getAttribute('position'), originalPos);
    assert.equal(source.getAttribute('position').count, 8);

    source.dispose();
  });

  it('aggregates multiple components and handles high-resolution meshes efficiently', () => {
    // 160x160 grid => 161*161 = 25,921 vertices, 51,200 triangles
    // Exact unique edges: 160*161 horizontal + 161*160 vertical + 160*160 diagonals = 77,120
    const highResGrid = new THREE.PlaneGeometry(10, 10, 160, 160);
    const highResTopo = buildTopologyEdgeGeometry(highResGrid);
    assert.equal(highResTopo.vertexCount, 25921);
    assert.equal(highResTopo.triangleCount, 51200);
    assert.equal(highResTopo.edgeCount, 77120);
    assert.equal(highResTopo.isHighResolution, true);
    assert.equal(isHighResolutionTopology(highResTopo.vertexCount), true);
    assert.ok(highResTopo.edgeGeometry);
    assert.ok(highResTopo.edgeGeometry.getIndex()!.array instanceof Uint16Array);
    assert.equal(
      highResTopo.edgeGeometry.getAttribute('position'),
      highResGrid.getAttribute('position')
    );

    // > 65,535 vertices (260x260 grid => 68,121 vertices) automatically uses Uint32Array index buffer
    const ultraGrid = new THREE.PlaneGeometry(10, 10, 260, 260);
    const ultraTopo = buildTopologyEdgeGeometry(ultraGrid);
    assert.equal(ultraTopo.vertexCount, 68121);
    assert.ok(ultraTopo.edgeGeometry);
    assert.ok(ultraTopo.edgeGeometry.getIndex()!.array instanceof Uint32Array);

    // Point size scales down cleanly for high-resolution meshes
    assert.ok(resolveVertexPointSize(1000, false) > resolveVertexPointSize(20000, false));
    assert.ok(resolveVertexPointSize(20000, false) > resolveVertexPointSize(40000, false));

    // Multi-component summary skips hidden components
    const summary = summarizeTopologyParts([
      {
        vertexCount: highResTopo.vertexCount,
        edgeCount: highResTopo.edgeCount,
        triangleCount: highResTopo.triangleCount,
        visible: true,
      },
      {
        vertexCount: 1200,
        edgeCount: 3500,
        triangleCount: 2300,
        visible: true,
      },
      {
        vertexCount: 5000,
        edgeCount: 14000,
        triangleCount: 9000,
        visible: false,
      },
    ]);
    assert.equal(summary.totalVertices, 25921 + 1200);
    assert.equal(summary.totalEdges, 77120 + 3500);
    assert.equal(summary.totalTriangles, 51200 + 2300);
    assert.equal(summary.isHighResolution, true);

    highResTopo.dispose();
    ultraTopo.dispose();
    highResGrid.dispose();
    ultraGrid.dispose();
  });
});

describe('DeveloperToolbar UI, workspace isolation, and Viewport3D topology invariants', () => {
  it('renders visualization mode selector and vertex toggle in DeveloperToolbar while planned tools remain disabled', () => {
    const html = renderToStaticMarkup(
      React.createElement(DeveloperToolbar, {
        visualizationMode: 'wireframe-vertices',
        showVertices: true,
      })
    );

    assert.match(html, /id="developer-visualization-mode"/);
    assert.match(html, /Solid/);
    assert.match(html, /Wireframe/);
    assert.match(html, /Wireframe \+ Vertices/);
    assert.match(html, /Solid \+ Wireframe/);
    assert.match(html, /option value="wireframe-vertices"[^>]*selected=""/);
    assert.match(html, /Hide Vertices/);
    assert.match(html, /aria-pressed="true"/);

    // Every remaining planned tool button stays disabled (Regions, Parameters, Deformers)
    const plannedButtons = html.match(/<button\b[^>]*data-planned-tool="true"[^>]*>/g) ?? [];
    assert.equal(plannedButtons.length, 3);
    for (const btn of plannedButtons) {
      assert.match(btn, /\bdisabled=""/);
      assert.match(btn, /aria-disabled="true"/);
    }
    // Vertices/Edges/Faces selection tools stay disabled by default without an active imported preview
    const selectionButtons =
      html.match(/<button\b[^>]*data-selection-tool="(?:vertex|edge|face)"[^>]*>/g) ?? [];
    assert.equal(selectionButtons.length, 3);
    for (const btn of selectionButtons) {
      assert.match(btn, /\bdisabled=""/);
      assert.match(btn, /aria-disabled="true"/);
    }

    const hiddenVertsHtml = renderToStaticMarkup(
      React.createElement(DeveloperToolbar, {
        visualizationMode: 'wireframe-vertices',
        showVertices: false,
      })
    );
    assert.match(hiddenVertsHtml, /Show Vertices/);
    assert.match(hiddenVertsHtml, /aria-pressed="false"/);
  });

  it('preserves selected Developer visualization mode across Sculpt <-> Developer workspace switching without affecting Sculpt state', () => {
    let devState = createInitialDeveloperState();
    devState = setDeveloperVisualizationMode(devState, 'solid-wireframe');
    devState = setDeveloperShowVertices(devState, false);

    const sculptState = createInitialSculptSelectionState('human');
    const sculptCustom = getActiveSculptCustomization(sculptState);
    assert.equal(sculptCustom.appearance.wireframe, false);

    const devEl = React.createElement(DeveloperWorkspace, { state: devState });
    const sculptEl = React.createElement('div', { 'data-sculpt-wireframe': String(sculptCustom.appearance.wireframe) });

    // Developer -> Sculpt -> Developer
    const htmlDev1 = renderToStaticMarkup(
      React.createElement(WorkspaceManager, {
        activeWorkspace: 'developer',
        sculptWorkspace: sculptEl,
        developerWorkspace: devEl,
      })
    );
    assert.match(htmlDev1, /option value="solid-wireframe"[^>]*selected=""/);
    assert.match(htmlDev1, new RegExp(getVisualizationModeLabel('solid-wireframe').replace('+', '\\+')));

    const htmlSculpt = renderToStaticMarkup(
      React.createElement(WorkspaceManager, {
        activeWorkspace: 'sculpt',
        sculptWorkspace: sculptEl,
        developerWorkspace: devEl,
      })
    );
    assert.match(htmlSculpt, /data-sculpt-wireframe="false"/);

    const htmlDev2 = renderToStaticMarkup(
      React.createElement(WorkspaceManager, {
        activeWorkspace: 'developer',
        sculptWorkspace: sculptEl,
        developerWorkspace: devEl,
      })
    );
    assert.match(htmlDev2, /option value="solid-wireframe"[^>]*selected=""/);
    assert.equal(devState.visualizationMode, 'solid-wireframe');
    assert.equal(devState.showVertices, false);
  });

  it('verifies Viewport3D keeps topology isolated to Developer Mode, applies transforms, cleans up resources, and never rebuilds on camera movement', () => {
    const viewportSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/Viewport3D.tsx'),
      'utf8'
    );

    // Sculpt rendering uses characterGroup & renderedParts; topology LineSegments/Points belong only to developerPreviewGroup
    assert.match(viewportSrc, /developerPreviewGroup\.add\(edgeLines\)/);
    assert.match(viewportSrc, /developerPreviewGroup\.add\(vertexPoints\)/);
    assert.doesNotMatch(viewportSrc, /characterGroup\.add\(edgeLines\)/);
    assert.doesNotMatch(viewportSrc, /characterGroup\.add\(vertexPoints\)/);

    // Component transforms are applied identically to solid mesh, edge lines, and vertex points
    assert.match(viewportSrc, /applyTransformToObject\(mesh,\s*part\.transform,\s*1\)/);
    assert.match(viewportSrc, /applyTransformToObject\(edgeLines,\s*part\.transform,\s*1\)/);
    assert.match(viewportSrc, /applyTransformToObject\(vertexPoints,\s*part\.transform,\s*1\)/);

    // Visualization changes do not reframe camera or rebuild geometry
    const syncVisStart = viewportSrc.indexOf('const syncDeveloperVisualization');
    const syncVisEnd = viewportSrc.indexOf('const reframeDeveloperPreview', syncVisStart);
    assert.ok(syncVisStart > 0 && syncVisEnd > syncVisStart);
    const syncVisBody = viewportSrc.slice(syncVisStart, syncVisEnd);
    assert.match(syncVisBody, /updateDeveloperVisiblePresentation\(false\)/);
    assert.doesNotMatch(syncVisBody, /buildTopologyEdgeGeometry/);

    // Camera OrbitControls change handler does not rebuild topology
    const controlChangeStart = viewportSrc.indexOf('const onControlChange');
    const controlChangeEnd = viewportSrc.indexOf('controls.addEventListener', controlChangeStart);
    const controlChangeBody = viewportSrc.slice(controlChangeStart, controlChangeEnd);
    assert.doesNotMatch(controlChangeBody, /buildTopologyEdgeGeometry/);
    assert.doesNotMatch(controlChangeBody, /applyDecodedDeveloperPreview/);

    // Cleanup disposes topology geometry and materials cleanly
    assert.match(viewportSrc, /entry\.disposeEdgeGeometry\?\.\(\)/);
    assert.match(viewportSrc, /eyeBaseTopology\.dispose\(\)/);
    assert.match(viewportSrc, /devEdgeMat\.dispose\(\)/);
    assert.match(viewportSrc, /devSolidEdgeMat\.dispose\(\)/);
    assert.match(viewportSrc, /devActiveEdgeMat\.dispose\(\)/);
    assert.match(viewportSrc, /devPointsMat\.dispose\(\)/);
    assert.match(viewportSrc, /devActivePointsMat\.dispose\(\)/);
  });
});
