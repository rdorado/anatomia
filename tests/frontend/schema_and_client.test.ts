import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createCustomPreset,
  exportObjOnBackend,
  fetchCustomPresets,
  fetchModelCatalog,
  fetchModelDetail,
  fetchModels,
  generateCharacterMesh,
  removeCustomPreset,
  type ParameterSchema,
} from '../../src/api/backendClient';
import SchemaParameterControl, { isParameterVisible } from '../../src/components/SchemaParameterControl';
import { DEFAULT_BODY_PARAMS, DEFAULT_FACE_PARAMS, getGenderLabel } from '../../src/types/faceParams';

function encodeFloat32(values: number[]): string {
  const arr = new Float32Array(values);
  return Buffer.from(arr.buffer).toString('base64');
}

function encodeUint32(values: number[]): string {
  const arr = new Uint32Array(values);
  return Buffer.from(arr.buffer).toString('base64');
}

function makeMockMeshPayload() {
  return {
    vertexCount: 3,
    triangleCount: 1,
    positions: encodeFloat32([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    uvs: encodeFloat32([0, 0, 1, 0, 0, 1]),
    normals: encodeFloat32([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    colors: encodeFloat32([1, 0.8, 0.7, 1, 0.8, 0.7, 1, 0.8, 0.7]),
    indices: encodeUint32([0, 1, 2]),
    bboxMin: [0, 0, 0] as [number, number, number],
    bboxMax: [1, 1, 0] as [number, number, number],
  };
}

describe('SchemaParameterControl visibility and rendering', () => {
  it('evaluates visibleWhen scalar, array, missing, and multi-key conditions', () => {
    const base: ParameterSchema = {
      id: 'x',
      type: 'float',
      scope: 'component',
      group: 'face',
      component: 'head',
      affectsComponents: ['head'],
      category: 'identity',
      order: 0,
      label: 'X',
      default: 0,
    };
    assert.equal(isParameterVisible(base, {}), true);
    assert.equal(isParameterVisible({ ...base, visibleWhen: { enabled: true } }, { enabled: true }), true);
    assert.equal(isParameterVisible({ ...base, visibleWhen: { enabled: true } }, { enabled: false }), false);
    assert.equal(isParameterVisible({ ...base, visibleWhen: { mode: ['a', 'b'] } }, { mode: 'b' }), true);
    assert.equal(isParameterVisible({ ...base, visibleWhen: { mode: ['a', 'b'] } }, { mode: 'c' }), false);
    assert.equal(
      isParameterVisible({ ...base, visibleWhen: { a: true, b: 'ok' } }, { a: true, b: 'no' }),
      false
    );
    assert.equal(
      isParameterVisible({ ...base, visibleWhen: { a: true, b: 'ok' } }, { a: true, b: 'ok' }),
      true
    );
  });

  it('renders dynamic controls for float, integer, boolean, enum, color, vector, and string', () => {
    const noop = () => {};
    const common = {
      scope: 'component' as const,
      group: 'face',
      component: 'head',
      affectsComponents: ['head'],
      category: 'identity',
      order: 0,
    };

    const floatHtml = renderToStaticMarkup(
      React.createElement(SchemaParameterControl, {
        def: { ...common, id: 'jaw', type: 'float', label: 'Jaw Width', default: 0, min: -1, max: 1, step: 0.01, leftLabel: 'Narrow', rightLabel: 'Wide' },
        value: 0.25,
        onChange: noop,
        onReset: noop,
      })
    );
    assert.match(floatHtml, /Jaw Width/);
    assert.match(floatHtml, /\+25/);
    assert.match(floatHtml, /type="range"/);
    assert.match(floatHtml, /Narrow/);

    const intHtml = renderToStaticMarkup(
      React.createElement(SchemaParameterControl, {
        def: { ...common, id: 'count', type: 'integer', label: 'Count', default: 2, min: 0, max: 5, step: 1, unit: 'pts' },
        value: 3,
        onChange: noop,
        onReset: noop,
      })
    );
    assert.match(intHtml, /3 pts/);

    const boolHtml = renderToStaticMarkup(
      React.createElement(SchemaParameterControl, {
        def: { ...common, id: 'flag', type: 'boolean', label: 'Stylized', default: false },
        value: true,
        onChange: noop,
        onReset: noop,
      })
    );
    assert.match(boolHtml, /role="switch"/);
    assert.match(boolHtml, /aria-checked="true"/);
    assert.match(boolHtml, />On</);

    const enumSegHtml = renderToStaticMarkup(
      React.createElement(SchemaParameterControl, {
        def: {
          ...common,
          id: 'style',
          type: 'enum',
          label: 'Style',
          default: 'soft',
          options: [
            { value: 'soft', label: 'Soft Edge' },
            { value: 'sharp', label: 'Sharp Edge' },
          ],
        },
        value: 'sharp',
        onChange: noop,
        onReset: noop,
      })
    );
    assert.match(enumSegHtml, />Soft Edge</);
    assert.match(enumSegHtml, />Sharp Edge</);

    const enumSelectHtml = renderToStaticMarkup(
      React.createElement(SchemaParameterControl, {
        def: {
          ...common,
          id: 'preset',
          type: 'enum',
          label: 'Finish',
          default: 'a',
          options: [
            { value: 'a', label: 'Matte A' },
            { value: 'b', label: 'Satin B' },
            { value: 'c', label: 'Gloss C' },
            { value: 'd', label: 'Clay D' },
          ],
        },
        value: 'c',
        onChange: noop,
        onReset: noop,
      })
    );
    assert.match(enumSelectHtml, /<select/);
    assert.match(enumSelectHtml, /value="c"/);
    assert.match(enumSelectHtml, />Gloss C</);

    const colorHtml = renderToStaticMarkup(
      React.createElement(SchemaParameterControl, {
        def: { ...common, id: 'tint', type: 'color', label: 'Tint', default: '#ffffff' },
        value: '#d98a5c',
        onChange: noop,
        onReset: noop,
      })
    );
    assert.match(colorHtml, /type="color"/);
    assert.match(colorHtml, /#d98a5c/);

    const vecHtml = renderToStaticMarkup(
      React.createElement(SchemaParameterControl, {
        def: { ...common, id: 'offset', type: 'vector', label: 'Offset', default: [0, 0, 0], vectorSize: 3 },
        value: [1, 2, 3],
        onChange: noop,
        onReset: noop,
      })
    );
    assert.match(vecHtml, />X</);
    assert.match(vecHtml, />Y</);
    assert.match(vecHtml, />Z</);

    const strHtml = renderToStaticMarkup(
      React.createElement(SchemaParameterControl, {
        def: { ...common, id: 'tag', type: 'string', label: 'Tag', default: '' },
        value: 'hero',
        onChange: noop,
        onReset: noop,
      })
    );
    assert.match(strHtml, /type="text"/);
    assert.match(strHtml, /value="hero"/);
  });

  it('classifies gender labels consistently', () => {
    assert.equal(getGenderLabel(-0.5), 'feminine');
    assert.equal(getGenderLabel(0), 'androgynous');
    assert.equal(getGenderLabel(0.5), 'masculine');
  });
});

describe('backendClient API transport and mesh decoding', () => {
  it('decodes base64 mesh buffers into THREE.BufferGeometry and propagates errors', async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string }> = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method || 'GET';
      calls.push({ url, method });

      if (url === '/api/models') {
        return new Response(
          JSON.stringify({
            models: [
              { modelId: 'human', name: 'Human', label: 'Human', status: 'published', available: true, components: [] },
              { modelId: 'draft-1', name: 'Draft', label: 'Draft', status: 'draft', available: true, components: [] },
            ],
            errors: [{ modelId: 'bad', code: 'invalid_model', error: 'Broken manifest' }],
          }),
          { status: 200 }
        );
      }
      if (url === '/api/models?publishedOnly=true') {
        return new Response(
          JSON.stringify({
            models: [{ modelId: 'human', name: 'Human', label: 'Human', status: 'published', available: true, components: [] }],
            errors: [],
          }),
          { status: 200 }
        );
      }
      if (url === '/api/models?status=draft') {
        return new Response(
          JSON.stringify({
            models: [{ modelId: 'draft-1', name: 'Draft', label: 'Draft', status: 'draft', available: true, components: [] }],
            errors: [],
          }),
          { status: 200 }
        );
      }
      if (url === '/api/models/human') {
        return new Response(JSON.stringify({ modelId: 'human', parameters: [], presets: [] }), { status: 200 });
      }
      if (url === '/api/models/human/generate') {
        const mesh = makeMockMeshPayload();
        return new Response(
          JSON.stringify({
            resolution: 'low',
            includeBody: true,
            vertexCount: 24,
            triangleCount: 8,
            groundY: -1.5,
            generationMs: 4.2,
            head: {
              bust: mesh,
              leftEar: mesh,
              rightEar: mesh,
              leftBrow: mesh,
              rightBrow: mesh,
              leftLash: mesh,
              rightLash: mesh,
              leftEye: { position: [-0.2, 0.2, 0.5], radius: 0.08 },
              rightEye: { position: [0.2, 0.2, 0.5], radius: 0.08 },
              bustBottomY: -1.0,
            },
            body: {
              torso: mesh,
              leftArm: mesh,
              rightArm: mesh,
              leftLeg: mesh,
              rightLeg: mesh,
              soleY: -1.5,
              topY: 0.5,
            },
          }),
          { status: 200 }
        );
      }
      if (url === '/api/models/human/presets' && method === 'GET') {
        return new Response(
          JSON.stringify({
            presets: [
              { id: 'builtin', name: 'BuiltIn', subtitle: '', custom: false, face: DEFAULT_FACE_PARAMS, body: DEFAULT_BODY_PARAMS },
              { id: 'custom-1', name: 'Saved', subtitle: 'Custom', custom: true, face: DEFAULT_FACE_PARAMS, body: DEFAULT_BODY_PARAMS },
            ],
          }),
          { status: 200 }
        );
      }
      if (url === '/api/models/human/presets' && method === 'POST') {
        return new Response(
          JSON.stringify({
            preset: { id: 'custom-2', name: 'New', subtitle: 'Custom', custom: true, face: DEFAULT_FACE_PARAMS, body: DEFAULT_BODY_PARAMS },
          }),
          { status: 201 }
        );
      }
      if (url === '/api/models/human/presets/custom-2' && method === 'DELETE') {
        return new Response(JSON.stringify({ deleted: true }), { status: 200 });
      }
      if (url === '/api/models/human/export/obj') {
        return new Response(
          JSON.stringify({ filename: 'test.obj', mtlFilename: null, objContent: 'o Head_Bust\n', mtlContent: null, vertexCount: 3, triangleCount: 1, byteSize: 12 }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ error: 'Boom from backend' }), { status: 400 });
    }) as typeof fetch;

    try {
      const catalog = await fetchModelCatalog();
      assert.equal(catalog.models.length, 2);
      assert.equal(catalog.errors.length, 1);
      assert.equal(catalog.errors[0].code, 'invalid_model');

      const published = await fetchModels({ publishedOnly: true });
      assert.equal(published.length, 1);
      assert.equal(published[0].modelId, 'human');
      assert.equal(published[0].status, 'published');

      const drafts = await fetchModels({ status: 'draft' });
      assert.equal(drafts.length, 1);
      assert.equal(drafts[0].modelId, 'draft-1');

      const models = await fetchModels();
      assert.equal(models[0].modelId, 'human');

      const detail = await fetchModelDetail('human');
      assert.equal(detail.modelId, 'human');

      const decoded = await generateCharacterMesh({
        modelId: 'human',
        face: DEFAULT_FACE_PARAMS,
        body: DEFAULT_BODY_PARAMS,
        resolution: 'low',
        includeBody: true,
        lipColor: '#b66c65',
        lipIntensity: 0.72,
        skinTone: '#dfae8e',
      });
      assert.equal(decoded.vertexCount, 24);
      assert.equal(decoded.head.bust.getAttribute('position').count, 3);
      assert.equal(decoded.head.bust.getAttribute('normal').count, 3);
      assert.equal(decoded.head.bust.getAttribute('color').count, 3);
      assert.equal(decoded.head.bust.getIndex()?.count, 3);
      assert.ok(decoded.body);
      assert.equal(decoded.head.leftEye.radius, 0.08);

      const customOnly = await fetchCustomPresets('human');
      assert.equal(customOnly.length, 1);
      assert.equal(customOnly[0].id, 'custom-1');

      const created = await createCustomPreset('New', DEFAULT_FACE_PARAMS, DEFAULT_BODY_PARAMS);
      assert.equal(created.id, 'custom-2');

      await removeCustomPreset('custom-2', 'human');

      const exported = await exportObjOnBackend({
        face: DEFAULT_FACE_PARAMS,
        body: DEFAULT_BODY_PARAMS,
        resolution: 'low',
        includeBody: false,
        includeEars: true,
        includeEyes: true,
        includeBrows: true,
        includeLashes: true,
        includeMtl: false,
        filename: 'test.obj',
      });
      assert.equal(exported.filename, 'test.obj');

      await assert.rejects(() => fetchModelDetail('broken'), /Boom from backend/);
      assert.ok(calls.length >= 7);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
