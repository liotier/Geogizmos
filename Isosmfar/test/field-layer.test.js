/**
 * Regression tests for the part of field-layer.js that runs on the CPU. It is a
 * classic script, loaded with node:vm like app.js in app.test.js.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, Script } from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as turf from '@turf/turf';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.join(__dirname, '../field-layer.js'), 'utf8');

const sandbox = { turf };
new Script(source + '\nglobalThis.FieldLayer = FieldLayer;', { filename: 'field-layer.js' })
    .runInContext(createContext(sandbox));
const { FieldLayer } = sandbox;

const square = (west, south, size) => [
    [west, south], [west + size, south], [west + size, south + size], [west, south + size], [west, south]
];

const near = (actual, expected, tolerance, message) => assert.ok(
    Math.abs(actual - expected) <= tolerance, `${message ?? ''} ${actual} instead of ${expected}`
);

// Is a location covered by the triangles of the layer ?
function covers(layer, lon, lat) {
    const [x, y] = FieldLayer.toMercator(lon, lat).map((value, i) => value - layer.origin[i]);
    const m = layer.mesh;
    for (let i = 0; i < m.length; i += 6) {
        const side = (a, b) => (m[i + b] - m[i + a]) * (y - m[i + a + 1]) - (m[i + b + 1] - m[i + a + 1]) * (x - m[i + a]);
        const sides = [side(0, 2), side(2, 4), side(4, 0)];
        if (sides.every(s => s >= 0) || sides.every(s => s <= 0)) return true;
    }
    return false;
}

test('toMercator matches the Web Mercator tile grid', () => {
    const assertAt = (lon, lat, x, y) => {
        const [actualX, actualY] = FieldLayer.toMercator(lon, lat);
        near(actualX, x, 1e-7);
        near(actualY, y, 1e-7);
    };
    assertAt(0, 0, 0.5, 0.5);
    assertAt(-180, 85.051129, 0, 0);
    assertAt(180, -85.051129, 1, 1);
    assertAt(180, -90, 1, 1); // Clamped rather than infinite
    assertAt(-90, 66.51326044311186, 0.25, 0.25); // Corner of a zoom level 2 tile
});

test('the area includes all the polygons, minus their holes', () => {
    const archipelago = {
        type: 'MultiPolygon',
        coordinates: [
            [square(0, 40, 4), square(1, 41, 1)], // With a lake
            [square(6, 42, 1)],
            [square(8, 41, 0.5)]
        ]
    };
    const layer = new FieldLayer([{ lon: 0.5, lat: 40.5 }], archipelago, {});
    assert.ok(covers(layer, 0.5, 40.5));
    assert.ok(covers(layer, 3.5, 43.5));
    assert.ok(covers(layer, 6.5, 42.5));
    assert.ok(covers(layer, 8.2, 41.2));
    assert.ok(!covers(layer, 1.5, 41.5), 'hole');
    assert.ok(!covers(layer, 5, 42), 'sea');
});

test('positions stay accurate at street level', () => {
    const features = [{ lon: 2.3088, lat: 48.8797 }, { lon: 2.30881, lat: 48.8797 }]; // 73 cm apart
    const layer = new FieldLayer(features, { type: 'Polygon', coordinates: [square(2.306, 48.877, 0.005)] }, {});

    const metresPerUnit = 40075016 * Math.cos(48.8797 * Math.PI / 180);
    near((layer.features[2] - layer.features[0]) * metresPerUnit, 0.732, 0.005);

    // Same location, through the map's matrix or through the relative one
    const matrix = [5e5, 0, 0, 0, 0, -8e5, 0, 0, 0, 0, 1, 0, -2.5e5, 2.8e5, 0, 1];
    const [x, y] = FieldLayer.toMercator(2.3088, 48.8797);
    const relative = layer.relativeMatrix(matrix);
    near(relative[0] * layer.features[0] + relative[12], matrix[0] * x + matrix[12], 1e-3);
    near(relative[5] * layer.features[1] + relative[13], matrix[5] * y + matrix[13], 1e-3);
});

test('resolution only decreases when needed, and not below what the field requires', () => {
    const pixels = 1920 * 1080;
    assert.equal(FieldLayer.resolution(pixels, 50, 1000, 48), 1);
    assert.equal(FieldLayer.resolution(pixels, 30, 1e6, 48), 1, 'small splats need the full resolution');

    const reduced = FieldLayer.resolution(pixels, 200, 50000, 48);
    near(reduced, 48 / 200, 1e-9);

    const affordable = FieldLayer.resolution(pixels, 5000, 100, 48);
    assert.ok(affordable < 1 && affordable > 48 / 5000);

    assert.ok(pixels * 4 * FieldLayer.resolution(pixels * 4, 50, 10, 48) ** 2 <= 2500001, 'huge screens');
});

test('features near one end of the map also reach the other end', () => {
    const east = { type: 'Polygon', coordinates: [square(177, -19, 3)] };
    const west = { type: 'Polygon', coordinates: [square(-180, -19, 2)] };
    const fiji = { type: 'MultiPolygon', coordinates: [east.coordinates, west.coordinates] };
    const offsets = (boundary, lon) => Array.from(new FieldLayer([{ lon, lat: -18 }], boundary, {}).worldOffsets(0.001)).sort();

    assert.deepEqual(offsets(fiji, 179.9), [-1, 0]);
    assert.deepEqual(offsets(fiji, -179.9), [0, 1]);
    assert.deepEqual(offsets(fiji, 177), [0]);
    assert.deepEqual(offsets(east, 178.5), [0], 'not for ordinary areas');
});
