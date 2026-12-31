import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ConfigurationPreviewApiError,
  type DecodedModelMesh,
  type GeometryValidationReport,
  type ModelConfigurationSchema,
  type ModelDetail,
  type ModelSummary,
} from '../../src/api/backendClient';
import DraftConfigurationEditor from '../../src/workspaces/developer/DraftConfigurationEditor';
import {
  buildProfileChangesPatch,
  buildUpdateDraftProfilesPayload,
  createConfigurationConflictState,
  extractProfileDraftValues,
  extractServerNumericValue,
  getEditableExpressionConfigurationSections,
  getEditableNumericConfigurationSections,
  getEditableProfileConfigurationSections,
  validateProfileDraft,
} from '../../src/workspaces/developer/draftConfiguration';
import {
  createConfigurationPreviewGuard,
  shouldPreserveDeveloperCamera,
} from '../../src/workspaces/developer/developerPreview';
import { createInitialDeveloperState } from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  createInitialSculptSelectionState,
  getActiveSculptCustomization,
} from '../../src/workspaces/modelSelectionState';

function makeSyntheticProfileConfigSchema(
  overrideValues: Record<string, number> = {}
): ModelConfigurationSchema {
  return {
    schemaVersion: '1.0',
    family: 'custom_biped',
    modelId: 'draft_biped',
    editable: true,
    unknownFieldsPolicy: 'read_only_preserve',
    sections: [
      {
        id: 'anatomy.shellSculpt',
        targetFile: 'anatomy.yaml',
        sectionKey: 'shellSculpt',
        kind: 'numeric',
        label: 'Shell Sculpt Coefficients',
        effect: 'geometry',
        editable: true,
        fields: [
          {
            key: 'reliefGain',
            path: 'anatomy.shellSculpt.reliefGain',
            label: 'Relief Gain',
            type: 'float',
            min: 0.0,
            max: 1.0,
            step: 0.01,
            default: 0.25,
            value: 0.25,
            effect: 'geometry',
            editable: true,
          },
        ],
      },
      {
        id: 'anatomy.derivedShellMetrics',
        targetFile: 'anatomy.yaml',
        sectionKey: 'derivedShellMetrics',
        kind: 'expressions',
        label: 'Derived Shell Metrics',
        effect: 'geometry',
        editable: true,
        allowAddRemoveKeys: false,
        allowedFunctions: ['clamp', 'min', 'max'],
        allowedInputParameters: ['span'],
        fields: [
          {
            key: 'shell_span',
            path: 'anatomy.derivedShellMetrics.shell_span',
            label: 'Shell Span',
            type: 'expression',
            default: '1.0 + span * 0.2',
            value: '1.0 + span * 0.2',
            effect: 'geometry',
            editable: true,
            requiredOutput: true,
            referencedParameters: ['span'],
            referencedMetrics: [],
          },
        ],
      },
      {
        id: 'profiles.core',
        targetFile: 'profiles.yaml',
        sectionKey: 'core',
        profilePath: 'core',
        kind: 'profile',
        label: 'Core Loft Profile',
        description: '3-station non-human loft profile.',
        effect: 'geometry',
        editable: true,
        stationCount: 3,
        stationCountLocked: true,
        allowAddRemoveKeys: false,
        stations: [
          {
            index: 0,
            s: 0.0,
            label: '#0 Apex (s=0.000 · y=apexY)',
            readOnlyIdentifiers: { s: 0.0, y: 'apexY' },
          },
          {
            index: 1,
            s: 0.5,
            label: '#1 Mid Ring (s=0.500)',
            readOnlyIdentifiers: { s: 0.5 },
          },
          {
            index: 2,
            s: 1.0,
            label: '#2 Base Ring (s=1.000 · y=baseY)',
            readOnlyIdentifiers: { s: 1.0, y: 'baseY' },
          },
        ],
        fields: [
          {
            key: 'jointStationIndex',
            path: 'profiles.core.jointStationIndex',
            stationIndex: null,
            label: 'Joint Station Index',
            type: 'integer',
            default: 2,
            value: 2,
            effect: 'structural',
            editable: false,
            readOnlyReason: 'Immutable structural attachment index.',
          },
          {
            key: 'verticalOffset',
            path: 'profiles.core.verticalOffset',
            stationIndex: null,
            label: 'Vertical Offset',
            description: 'Global vertical offset.',
            type: 'float',
            min: -1.0,
            max: 1.0,
            step: 0.01,
            unit: 'studio_m',
            default: overrideValues['profiles.core.verticalOffset'] ?? 0.2,
            value: overrideValues['profiles.core.verticalOffset'] ?? 0.2,
            effect: 'geometry',
            editable: true,
          },
          {
            key: 's',
            path: 'profiles.core.stations.0.s',
            stationIndex: 0,
            label: 'Station Position (s)',
            type: 'float',
            default: 0.0,
            value: 0.0,
            effect: 'structural',
            editable: false,
            readOnlyReason: "Station 's' positions are read-only in this release.",
          },
          {
            key: 'y',
            path: 'profiles.core.stations.0.y',
            stationIndex: 0,
            label: 'y',
            type: 'symbol',
            default: 'apexY',
            value: 'apexY',
            effect: 'structural',
            editable: false,
            readOnlyReason: "Symbolic station field 'y' is immutable.",
          },
          {
            key: 'rx',
            path: 'profiles.core.stations.0.rx',
            stationIndex: 0,
            label: 'Lateral Radius (rx)',
            description: 'Apex horizontal radius.',
            type: 'float',
            min: 0.01,
            max: 2.0,
            step: 0.01,
            strictlyPositive: true,
            unit: 'ratio',
            default: overrideValues['profiles.core.stations.0.rx'] ?? 0.12,
            value: overrideValues['profiles.core.stations.0.rx'] ?? 0.12,
            effect: 'geometry',
            editable: true,
          },
          {
            key: 'flat',
            path: 'profiles.core.stations.0.flat',
            stationIndex: 0,
            label: 'Flatness',
            type: 'float',
            min: 0.0,
            max: 0.5,
            step: 0.01,
            default: 0.1,
            value: 0.1,
            effect: 'geometry',
            editable: true,
          },
          {
            key: 's',
            path: 'profiles.core.stations.1.s',
            stationIndex: 1,
            label: 'Station Position (s)',
            type: 'float',
            default: 0.5,
            value: 0.5,
            effect: 'structural',
            editable: false,
            readOnlyReason: "Station 's' positions are read-only in this release.",
          },
          {
            key: 'rx',
            path: 'profiles.core.stations.1.rx',
            stationIndex: 1,
            label: 'Lateral Radius (rx)',
            type: 'float',
            min: 0.01,
            max: 2.0,
            step: 0.01,
            strictlyPositive: true,
            default: overrideValues['profiles.core.stations.1.rx'] ?? 0.72,
            value: overrideValues['profiles.core.stations.1.rx'] ?? 0.72,
            effect: 'geometry',
            editable: true,
          },
        ],
      },
      {
        id: 'profiles.limb.segment',
        targetFile: 'profiles.yaml',
        sectionKey: 'limb.segment',
        profilePath: 'limb.segment',
        kind: 'profile',
        label: 'Limb Segment Profile',
        effect: 'geometry',
        editable: true,
        stationCount: 2,
        stationCountLocked: true,
        monotonicSequences: [
          { keys: ['upperRatio', 'lowerRatio'], strictMin: 0.0, maxInclusive: 1.0 },
        ],
        stations: [
          { index: 0, s: 0.0, label: '#0 Root (s=0.000 · mult=upper)', readOnlyIdentifiers: { s: 0.0, mult: 'upper' } },
          { index: 1, s: 1.0, label: '#1 Tip (s=1.000 · mult=lower)', readOnlyIdentifiers: { s: 1.0, mult: 'lower' } },
        ],
        fields: [
          {
            key: 'upperRatio',
            path: 'profiles.limb.segment.upperRatio',
            stationIndex: null,
            label: 'Upper Ratio',
            type: 'float',
            min: 0.01,
            max: 1.0,
            step: 0.01,
            strictlyPositive: true,
            default: 0.3,
            value: 0.3,
            effect: 'geometry',
            editable: true,
          },
          {
            key: 'lowerRatio',
            path: 'profiles.limb.segment.lowerRatio',
            stationIndex: null,
            label: 'Lower Ratio',
            type: 'float',
            min: 0.01,
            max: 1.0,
            step: 0.01,
            strictlyPositive: true,
            default: 0.8,
            value: 0.8,
            effect: 'geometry',
            editable: true,
          },
          {
            key: 'rx',
            path: 'profiles.limb.segment.stations.0.rx',
            stationIndex: 0,
            label: 'Radius (rx)',
            type: 'float',
            min: 0.01,
            max: 2.0,
            step: 0.01,
            strictlyPositive: true,
            default: 0.4,
            value: 0.4,
            effect: 'geometry',
            editable: true,
          },
        ],
      },
    ],
  };
}

function makeModelDetail(overrides: Partial<ModelDetail> = {}): ModelDetail {
  const rev = `sha256:${'a'.repeat(64)}`;
  const geomRev = `sha256:${'b'.repeat(64)}`;
  return {
    schemaVersion: '1.0',
    modelId: 'draft_biped',
    draftId: 'draft_biped',
    modelVersion: '1.0.0',
    family: 'custom_biped',
    label: 'Custom Biped Draft',
    description: 'Synthetic draft with profile sections',
    status: 'draft',
    origin: 'user-defined',
    available: true,
    plugin: 'custom_biped',
    modelRevision: rev,
    manifestRevision: rev,
    revision: rev,
    geometryConfigRevision: geomRev,
    coordinateSystem: {
      units: 'studio_meters',
      upAxis: 'Y',
      forwardAxis: '+Z',
      rightAxis: '+X',
      handedness: 'right',
    },
    capabilities: {},
    resolutions: ['low'],
    modes: [],
    componentIds: ['core'],
    components: [],
    categories: [],
    parameters: [],
    materials: { finishes: [], skinTones: [], irisColors: [], hairColors: [], lipColors: [] },
    presets: [],
    configurationSchema: makeSyntheticProfileConfigSchema(),
    ...overrides,
  };
}

test('ANAT-224E.4B schema-driven profile extraction, monotonic/bounds validation, nested patch builder, and conflict helpers', () => {
  const schema = makeSyntheticProfileConfigSchema();

  // Numeric, expression, and profile sections stay cleanly separated without hardcoded human names
  assert.equal(getEditableNumericConfigurationSections(schema).length, 1);
  assert.equal(getEditableExpressionConfigurationSections(schema).length, 1);
  assert.equal(getEditableProfileConfigurationSections(schema).length, 2);

  // Extract baseline editable profile values only (read-only s / y / jointStationIndex excluded)
  const values = extractProfileDraftValues(schema);
  assert.equal(values['profiles.core.verticalOffset'], '0.2');
  assert.equal(values['profiles.core.stations.0.rx'], '0.12');
  assert.equal(values['profiles.core.stations.1.rx'], '0.72');
  assert.equal(values['profiles.core.jointStationIndex'], undefined);
  assert.equal(values['profiles.core.stations.0.s'], undefined);
  assert.equal(values['profiles.core.stations.0.y'], undefined);

  // Clean baseline validation has 0 changes and valid=true
  const baseVal = validateProfileDraft(schema, values);
  assert.equal(baseVal.valid, true);
  assert.equal(baseVal.changedCount, 0);

  // Out-of-bounds / negative radius / monotonic sequence violation caught client-side
  const badValues = {
    ...values,
    'profiles.core.stations.0.rx': '0',
    'profiles.core.stations.0.flat': '0.75',
    'profiles.limb.segment.upperRatio': '0.85',
  };
  const badVal = validateProfileDraft(schema, badValues);
  assert.equal(badVal.valid, false);
  assert.ok(badVal.fieldErrors['profiles.core.stations.0.rx']);
  assert.ok(badVal.fieldErrors['profiles.core.stations.0.flat']);
  assert.ok(badVal.fieldErrors['profiles.limb.segment.lowerRatio']);

  // Canonical nested patch for both top-level (`profiles.core`) and nested (`profiles.limb.segment`) paths
  const editedValues = {
    ...values,
    'profiles.core.verticalOffset': '0.25',
    'profiles.core.stations.1.rx': '0.82',
    'profiles.limb.segment.upperRatio': '0.35',
    'profiles.limb.segment.stations.0.rx': '0.48',
  };
  const patch = buildProfileChangesPatch(schema, editedValues);
  assert.deepEqual(patch, {
    profiles: {
      core: {
        verticalOffset: 0.25,
        stations: {
          '1': { rx: 0.82 },
        },
      },
      limb: {
        segment: {
          upperRatio: 0.35,
          stations: {
            '0': { rx: 0.48 },
          },
        },
      },
    },
  });

  const payload = buildUpdateDraftProfilesPayload(schema, editedValues, `sha256:${'a'.repeat(64)}`);
  assert.equal(payload.expectedModelRevision, `sha256:${'a'.repeat(64)}`);
  assert.deepEqual(payload.changes, patch);

  // Conflict state preserves currentConfigurationSchema and extracts latest server numeric value
  const newerSchema = makeSyntheticProfileConfigSchema({ 'profiles.core.stations.1.rx': 0.91 });
  const conflictErr = new ConfigurationPreviewApiError('Stale revision', 409, {
    code: 'revision_conflict',
    currentModelRevision: `sha256:${'f'.repeat(64)}`,
    currentConfigurationSchema: newerSchema,
  });
  const conflictState = createConfigurationConflictState(conflictErr);
  assert.equal(conflictState.currentModelRevision, `sha256:${'f'.repeat(64)}`);
  assert.equal(
    extractServerNumericValue(conflictState.currentConfigurationSchema, 'profiles.core.stations.1.rx'),
    '0.91'
  );
});

test('ANAT-224E.4B DraftConfigurationEditor SSR renders Profile Stations alongside numeric/expression editors, read-only fields, and warnings', () => {
  const detail = makeModelDetail();
  const summary: ModelSummary = { ...detail };
  const warningReport: GeometryValidationReport = {
    valid: true,
    errors: [],
    warnings: [
      {
        severity: 'warning',
        code: 'neck_seam_radius_drift',
        message: 'Mild collar mismatch against neck_base.',
      },
    ],
    info: [],
    summary: {
      resolution: 'low',
      componentCount: 1,
      meshCount: 1,
      vertexCount: 1200,
      triangleCount: 2200,
      errorCount: 0,
      warningCount: 1,
      infoCount: 0,
    },
  };

  // Editable draft renders all 3 sections cleanly (Numeric, Derived Metrics, Profile Stations)
  const htmlDraft = renderToStaticMarkup(
    React.createElement(DraftConfigurationEditor, {
      selectedModelId: detail.modelId,
      summary,
      detail,
      catalogError: null,
      selectionError: null,
      loading: false,
      activePreview: {
        modelId: detail.modelId,
        draftId: detail.draftId ?? null,
        expectedModelRevision: detail.modelRevision ?? '',
        candidateGeometryConfigRevision: `sha256:${'c'.repeat(64)}`,
        validation: warningReport,
      },
    })
  );

  assert.match(htmlDraft, /data-numeric-config-section="true"/);
  assert.match(htmlDraft, /data-expression-editor="true"/);
  assert.match(htmlDraft, /data-profile-editor="true"/);
  assert.match(htmlDraft, /Profile Stations/);
  assert.match(htmlDraft, /Core Loft Profile \(3 stations\)/);
  assert.match(htmlDraft, /#0 Apex \(s=0\.000 · y=apexY\)/);
  assert.match(htmlDraft, /data-profile-station-readonly="true"/);
  assert.match(htmlDraft, /data-profile-field-readonly="profiles\.core\.jointStationIndex"/);
  assert.match(htmlDraft, /data-profile-field-readonly="profiles\.core\.stations\.0\.s"/);
  assert.match(htmlDraft, /data-profile-field="profiles\.core\.stations\.0\.rx"/);
  assert.match(htmlDraft, /data-profile-preview-btn="true"/);
  assert.match(htmlDraft, /data-profile-save-btn="true"/);
  assert.match(htmlDraft, /data-profile-discard-btn="true"/);
  assert.match(htmlDraft, /Mild collar mismatch against neck_base/);

  // Packaged read-only model hides Save/Preview buttons and disables editing controls
  const pkgDetail = makeModelDetail({
    modelId: 'packaged_biped',
    draftId: null,
    origin: 'packaged',
    status: 'published',
  });
  const htmlPkg = renderToStaticMarkup(
    React.createElement(DraftConfigurationEditor, {
      selectedModelId: pkgDetail.modelId,
      summary: { ...pkgDetail },
      detail: pkgDetail,
      catalogError: null,
      selectionError: null,
      loading: false,
    })
  );
  assert.match(htmlPkg, /data-config-readonly="true"/);
  assert.match(htmlPkg, /data-profile-editor="true"/);
  assert.doesNotMatch(htmlPkg, /data-profile-save-btn="true"/);
  assert.doesNotMatch(htmlPkg, /data-profile-preview-btn="true"/);
});

test('ANAT-224E.4B stale preview cancellation/disposal, Developer camera/component preservation, and Sculpt Mode isolation', () => {
  // Stale preview response is rejected and immediately disposed via createConfigurationPreviewGuard
  const guard = createConfigurationPreviewGuard();
  const rev = `sha256:${'a'.repeat(64)}`;
  const h1 = guard.begin({ modelId: 'draft_biped', draftId: 'draft_biped', expectedModelRevision: rev });
  const h2 = guard.begin({ modelId: 'draft_biped', draftId: 'draft_biped', expectedModelRevision: rev });
  assert.equal(h1.signal.aborted, true);
  assert.equal(h2.signal.aborted, false);

  let disposed1 = false;
  let disposed2 = false;
  const fakeMesh = (onDispose: () => void): DecodedModelMesh =>
    ({
      modelId: 'draft_biped',
      modelVersion: '1.0.0',
      resolution: 'low',
      includeBody: true,
      components: {},
      parts: [],
      attachments: {},
      cacheHits: [],
      cacheMisses: [],
      vertexCount: 100,
      triangleCount: 180,
      groundY: 0,
      generationMs: 5,
      dispose: onDispose,
    }) as unknown as DecodedModelMesh;

  const emptyValidation: GeometryValidationReport = {
    valid: true,
    errors: [],
    warnings: [],
    info: [],
    summary: {
      resolution: 'low',
      componentCount: 1,
      meshCount: 1,
      vertexCount: 100,
      triangleCount: 180,
      errorCount: 0,
      warningCount: 0,
      infoCount: 0,
    },
  };

  const acceptedStale = guard.acceptOrDispose({
    readOnlyPreview: true,
    modelId: 'draft_biped',
    draftId: 'draft_biped',
    expectedModelRevision: rev,
    modelRevision: rev,
    baseGeometryConfigRevision: `sha256:${'b'.repeat(64)}`,
    candidateGeometryConfigRevision: `sha256:${'c'.repeat(64)}`,
    requestSeq: h1.requestSeq,
    valid: true,
    validation: emptyValidation,
    mesh: fakeMesh(() => {
      disposed1 = true;
    }),
  });
  assert.equal(acceptedStale, null);
  assert.equal(disposed1, true);

  const acceptedLatest = guard.acceptOrDispose({
    readOnlyPreview: true,
    modelId: 'draft_biped',
    draftId: 'draft_biped',
    expectedModelRevision: rev,
    modelRevision: rev,
    baseGeometryConfigRevision: `sha256:${'b'.repeat(64)}`,
    candidateGeometryConfigRevision: `sha256:${'d'.repeat(64)}`,
    requestSeq: h2.requestSeq,
    valid: true,
    validation: emptyValidation,
    mesh: fakeMesh(() => {
      disposed2 = true;
    }),
  });
  assert.ok(acceptedLatest);
  assert.equal(disposed2, false);

  // Developer camera preservation & Sculpt Mode isolation
  const devState = createInitialDeveloperState();
  const sculptState = createInitialSculptSelectionState();
  const baseBounds = {
    valid: true,
    min: [-0.8, -1.2, -0.8] as [number, number, number],
    max: [0.8, 1.4, 0.8] as [number, number, number],
    center: [0, 0.1, 0] as [number, number, number],
    size: [1.6, 2.6, 1.6] as [number, number, number],
    radius: 1.7,
    groundY: -1.2,
  };
  assert.equal(shouldPreserveDeveloperCamera(baseBounds, baseBounds, true), true);
  assert.equal(devState.visualizationMode, 'wireframe-vertices');
  assert.equal(sculptState.selectedModelId, 'human');
  assert.equal(getActiveSculptCustomization(sculptState).history.length, 0);
});
