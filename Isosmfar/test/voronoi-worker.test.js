/**
 * Regression tests for voronoi-worker.js. Its `importScripts` is stubbed out:
 * the libraries come from npm instead of the CDN.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, Script } from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as turf from '@turf/turf';
import { Delaunay } from 'd3-delaunay';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workerSource = readFileSync(path.join(__dirname, '../voronoi-worker.js'), 'utf8');

function loadWorker() {
    const sandbox = {
        importScripts: () => {},
        turf,
        d3: { Delaunay },
        self: { onmessage: null, postMessage: () => {} },
        console
    };
    const context = createContext(sandbox);
    new Script(workerSource, { filename: 'voronoi-worker.js' }).runInContext(context);
    return sandbox;
}

test('coalescePoints returns features unchanged when distance is 0', () => {
    const { coalescePoints } = loadWorker();
    const features = [{ lat: 10, lon: 20 }, { lat: 10.1, lon: 20.1 }];
    const result = coalescePoints(features, 0);
    assert.equal(result, features);
});

test('coalescePoints merges nearby points into their centroid', () => {
    const { coalescePoints } = loadWorker();
    // Two points ~100m apart at the equator (where 1 deg lon ~= 1 deg lat in km)
    const features = [{ lat: 0, lon: 0 }, { lat: 0, lon: 0.001 }];
    const result = coalescePoints(features, 1); // 1km coalesce radius
    assert.equal(result.length, 1);
    assert.ok(Math.abs(result[0].lat - 0) < 1e-6);
    assert.ok(Math.abs(result[0].lon - 0.0005) < 1e-6);
});

test('coalescePoints leaves distant points separate', () => {
    const { coalescePoints } = loadWorker();
    const features = [{ lat: 0, lon: 0 }, { lat: 5, lon: 5 }]; // hundreds of km apart
    const result = coalescePoints(features, 1);
    assert.equal(result.length, 2);
});

test('coalescePoints corrects for latitude (P1.5 regression)', () => {
    const { coalescePoints } = loadWorker();
    // Two points 0.01 deg of longitude apart. At the equator that's ~1.1km
    // (stays separate at a 0.5km radius); at 80N the same longitude delta is
    // only ~0.19km of ground distance (must coalesce at the same radius).
    // A naive degree-based distance check (pre-P1.5) would treat both
    // latitudes identically and merge neither or both.
    const equatorPoints = [{ lat: 0, lon: 0 }, { lat: 0, lon: 0.01 }];
    const highLatPoints = [{ lat: 80, lon: 0 }, { lat: 80, lon: 0.01 }];

    const equatorResult = coalescePoints(equatorPoints, 0.5);
    const highLatResult = coalescePoints(highLatPoints, 0.5);

    assert.equal(equatorResult.length, 2, 'equator points ~1.1km apart should stay separate at 0.5km radius');
    assert.equal(highLatResult.length, 1, 'high-latitude points ~0.19km apart (ground distance) should coalesce at 0.5km radius');
});

test('computeVoronoi draws borders halfway between features, even far from the equator', () => {
    const { computeVoronoi } = loadWorker();
    for (const lat of [0, 45, -60, 75]) {
        // A 50 km wide square with features scattered inside
        const height = 0.45, width = height / Math.cos(lat * Math.PI / 180);
        const bounds = [10, lat, 10 + width, lat + height];
        const boundary = turf.bboxPolygon(bounds).geometry;
        const features = [[.1, .2], [.5, .1], [.8, .3], [.3, .5], [.6, .55], [.9, .7], [.2, .85], [.55, .9]]
            .map(([x, y]) => ({ lon: 10 + x * width, lat: lat + y * height }));

        const { voronoiGeoJSON } = computeVoronoi(features, bounds, boundary, 0);
        const middles = voronoiGeoJSON.features
            .map(({ geometry: { coordinates: [a, b] } }) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2])
            .filter(([x, y]) => x > bounds[0] + 0.001 && x < bounds[2] - 0.001 && y > bounds[1] + 0.001 && y < bounds[3] - 0.001);
        assert.ok(middles.length >= 10, `${middles.length} borders`);

        for (const middle of middles) {
            const [nearest, second] = features
                .map(f => turf.distance(middle, [f.lon, f.lat]))
                .sort((a, b) => a - b);
            // Mercator bisectors are only exact locally, hence some tolerance
            assert.ok(second - nearest < 0.2, `at ${lat}°, a border is ${(second - nearest).toFixed(1)} km closer to a feature than to the next one`);
        }
    }
});
