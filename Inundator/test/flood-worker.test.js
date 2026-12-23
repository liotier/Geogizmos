/**
 * Regression tests for the flood-fill Web Worker.
 *
 * flood-worker.js is a classic (non-module) Worker script, so it's loaded
 * here with node:vm into a sandbox that stubs `self.postMessage` /
 * `self.addEventListener`, letting tests drive it exactly the way the main
 * thread does (postMessage in, collect posted messages out) without needing
 * a real browser Worker.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, Script } from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workerSource = readFileSync(path.join(__dirname, '../js/workers/flood-worker.js'), 'utf8');

function loadWorker() {
    let messageHandler = null;
    const sandbox = {
        self: {
            postMessage: () => {},
            addEventListener: (type, handler) => { if (type === 'message') messageHandler = handler; }
        },
        console: { log: () => {}, warn: () => {}, error: () => {} }
    };
    const context = createContext(sandbox);
    new Script(workerSource, { filename: 'flood-worker.js' }).runInContext(context);

    return {
        sandbox,
        send(data) {
            const posted = [];
            sandbox.self.postMessage = (msg) => posted.push(msg);
            messageHandler({ data });
            return posted;
        }
    };
}

/**
 * A bounded valley: a flat channel with quadratically rising side walls, a
 * headwall closing off the north end, and the south end left open until the
 * grid boundary - so both the confined north pocket and the open south
 * channel are ultimately bounded by the grid, giving a fully deterministic
 * outcome via stagnation detection.
 */
function buildValleyScenario() {
    const width = 80, height = 140;
    const channelCenterX = 40, channelHalfWidth = 8, wallSteepness = 3;
    const headwallY = 20, headwallSteepness = 3;

    const data = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const wallElev = wallSteepness * Math.pow(Math.max(0, Math.abs(x - channelCenterX) - channelHalfWidth), 2);
            const northWallElev = headwallSteepness * Math.pow(Math.max(0, headwallY - y), 2);
            data[y * width + x] = wallElev + northWallElev;
        }
    }

    const damY = 70;
    const damCells = [];
    for (let x = 25; x <= 55; x++) damCells.push(damY * width + x);

    const demData = {
        data, width, height,
        minX: 0, minY: 0,
        tileBounds: [0, 0, 0, 0],
        zoom: 14,
        geoBounds: [0, 0, 1, 1]
    };

    return { demData, damCells };
}

test('performIncrementalFlood floods the confined valley pocket deterministically', () => {
    const worker = loadWorker();
    const { demData, damCells } = buildValleyScenario();

    const posted = worker.send({
        demData,
        damCells,
        // edgeProximityThreshold: 0 disables edge-expansion (x<0 and x>=width
        // are never true), so the outcome is decided purely by stagnation
        // detection / natural array bounds.
        config: { edgeProximityThreshold: 0, maxReservoirAreaKm2: 1e9, layerCheckInterval: 20, progressUpdateInterval: 1000 }
    });

    const result = posted.find(m => m.flooded);
    assert.ok(result, 'worker should report a completed flood, not an error or DEM-expansion request');
    assert.equal(result.flooded.length, 1612);
    assert.equal(result.barriers.length, 31);
    assert.equal(result.damLevel, 147);
    assert.equal(result.maxWaterLevel, 146);
});

test('extendDamToMountainside returns {barriers, damLevel} even for degenerate dams', () => {
    const worker = loadWorker();
    const data = new Float32Array([5, 8, 12, 3]);

    // Sets created inside the vm sandbox are a different realm's Set, so
    // check shape rather than `instanceof` (which would always be false here).
    const isSetLike = (v) => v && typeof v.has === 'function' && typeof v.size === 'number';

    const singleCell = worker.sandbox.extendDamToMountainside([0], data, 2, 2);
    assert.ok(isSetLike(singleCell.barriers));
    assert.equal(singleCell.damLevel, 5);

    const zeroLength = worker.sandbox.extendDamToMountainside([0, 0], data, 2, 2);
    assert.ok(isSetLike(zeroLength.barriers));
    assert.equal(zeroLength.damLevel, 5);
});

test('worker reports an error and does not flood when dam sides merge', () => {
    const worker = loadWorker();
    // A dam with both endpoints at the same low elevation and no walls at all -
    // water can flow freely around both ends, so left/right sides must merge.
    const width = 40, height = 40;
    const data = new Float32Array(width * height); // all zeros - flat, open terrain
    const damCells = [20 * width + 15, 20 * width + 16, 20 * width + 17, 20 * width + 18, 20 * width + 19, 20 * width + 20, 20 * width + 21];
    // Raise the dam cells themselves a bit above 0 so there's a real crest
    for (const cell of damCells) data[cell] = 10;

    const demData = { data, width, height, minX: 0, minY: 0, tileBounds: [0, 0, 0, 0], zoom: 14, geoBounds: [0, 0, 1, 1] };

    const posted = worker.send({
        demData,
        damCells,
        config: { edgeProximityThreshold: 0, maxReservoirAreaKm2: 1e9, layerCheckInterval: 5, progressUpdateInterval: 1000 }
    });

    const error = posted.find(m => m.error);
    assert.ok(error, 'flat open terrain around a short dam should trigger the sides-merged error');
    assert.match(error.error, /escapes around the dam/);
});

/**
 * A river valley running south (increasing y) with a steady slope, V-shaped in
 * cross-section. `shape(x, y, elevation)` can alter the terrain.
 */
function buildRiverValley({ width = 100, height = 400, centerX = 50, slope = 0.5, shape = (x, y, z) => z } = {}) {
    const data = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            data[y * width + x] = shape(x, y, 1000 - slope * y + 4 * Math.abs(x - centerX));
        }
    }
    // Zoom 14 at the equator: cells of 9.55 m
    return { data, width, height, minX: 0, minY: 0, tileBounds: [8192, 8192, 8193, 8193], zoom: 14, geoBounds: [0, 0, 1, 1] };
}

function damAcross(demData, y, xFrom, xTo) {
    const cells = [];
    for (let x = xFrom; x <= xTo; x++) cells.push(y * demData.width + x);
    return cells;
}

const RIVER_CONFIG = { edgeProximityThreshold: 0, layerCheckInterval: 100, progressUpdateInterval: 100, maxReservoirAreaKm2: 1000 };
const finalMessage = (posted) => posted.filter(m => m.flooded || m.error || m.needMoreDEM).at(-1);
const rowOf = (cell, demData) => Math.floor(cell / demData.width);

test('downstream water does not count towards the reservoir area limit', () => {
    const demData = buildRiverValley({ height: 1000 });
    const damY = 200;
    const config = { ...RIVER_CONFIG, maxReservoirAreaKm2: 0.6 }; // Lake: about 0.4 km². Valley below the dam: far more

    const result = finalMessage(loadWorker().send({ demData, damCells: damAcross(demData, damY, 30, 70), config }));

    assert.equal(result.error, undefined);
    assert.ok(result.flooded.length > 1000);
    assert.ok(result.flooded.every(cell => rowOf(cell, demData) < damY), 'only the upstream side is kept');
});

test('a knoll in the middle of the dam line does not prevent flooding', () => {
    const damY = 200;
    const knoll = (x, y, z) => (Math.abs(x - 50) <= 1 && Math.abs(y - damY) <= 3 ? 2000 : z);
    const demData = buildRiverValley({ shape: knoll });

    const result = finalMessage(loadWorker().send({ demData, damCells: damAcross(demData, damY, 30, 70), config: RIVER_CONFIG }));

    assert.ok(result.flooded.length > 1000, 'water should rise around the knoll');
});

test('a second dam with the same end elevations gets its own geometry', () => {
    const worker = loadWorker();
    const demData = buildRiverValley({ slope: 0, shape: (x, y, z) => z + Math.max(0, 40 - y) * 5 });
    const first = finalMessage(worker.send({ demData, damCells: damAcross(demData, 300, 30, 70), config: RIVER_CONFIG }));
    // Same elevations at both ends, but the line is longer: it runs askew
    const askew = [];
    for (let i = 0; i <= 40; i++) askew.push((180 + i) * demData.width + 30 + i);
    const second = finalMessage(worker.send({ demData, damCells: askew, config: RIVER_CONFIG }));

    assert.equal(first.damLevel, second.damLevel);
    const barriers = new Set(second.barriers);
    assert.ok(askew.every(cell => barriers.has(cell)), 'the barrier must follow the second dam');
});

test('water escaping over a saddle into a lower valley is reported as a leak', () => {
    // East of x=100, a second valley 200 m lower. The ridge between them has a gap
    // upstream of the dam, below the water level.
    const damY = 200;
    const shape = (x, y, z) => {
        if (x > 100) return 700 + 4 * Math.abs(x - 150);
        if (x > 60 && x <= 100 && y >= 150 && y <= 160) return 940;
        return z;
    };
    const demData = buildRiverValley({ width: 200, shape });
    const config = { ...RIVER_CONFIG, leakAreaKm2: 0.1 };

    const result = finalMessage(loadWorker().send({ demData, damCells: damAcross(demData, damY, 30, 70), config }));

    assert.match(result.error ?? '', /escapes around the dam/);
});

test('a closed pit deeper than the foot of the dam is part of the lake', () => {
    const damY = 200;
    const inPit = (x, y) => Math.abs(x - 50) <= 8 && Math.abs(y - 175) <= 8; // 289 cells
    const demData = buildRiverValley({ shape: (x, y, z) => (inPit(x, y) ? 800 : z) });

    const result = finalMessage(loadWorker().send({ demData, damCells: damAcross(demData, damY, 30, 70), config: RIVER_CONFIG }));

    assert.equal(result.error, undefined);
    assert.ok(result.flooded.includes(175 * demData.width + 50), 'the pit is flooded');
    assert.ok(result.flooded.every(cell => rowOf(cell, demData) < damY), 'and only the upstream side is kept');
});

test('an extension across a deeper valley is disclosed', () => {
    // The line stops at x=70, short of a side valley whose floor lies 150 m lower
    const damY = 200;
    const shape = (x, y, z) => (x > 75 ? 750 + 6 * Math.abs(x - 110) : Math.min(z, 960));
    const demData = buildRiverValley({ width: 180, shape });

    const posted = loadWorker().send({ demData, damCells: damAcross(demData, damY, 25, 70), config: RIVER_CONFIG });
    const { dam } = finalMessage(posted);

    assert.ok(dam.extensionM > 100, `extension: ${dam.extensionM} m`);
    assert.ok(dam.heightM > dam.drawnHeightM + 100, `${dam.heightM} m against ${dam.drawnHeightM} m as drawn`);
});

test('resuming on an expanded DEM gives the same lake as starting on the large one', () => {
    const large = buildRiverValley({ height: 600 });
    const damY = 300, top = 200; // The small grid covers rows 200 to 599
    const small = {
        ...large,
        data: large.data.slice(top * large.width),
        height: large.height - top,
        minY: 0
    };
    const expanded = { ...large, minY: -top };
    const config = { ...RIVER_CONFIG, edgeProximityThreshold: 20, layerCheckInterval: 50 };
    // Rows matter here, columns would trigger expansions of their own
    const walls = (dem) => {
        for (let i = 0; i < dem.data.length; i++) {
            const x = i % dem.width;
            if (x < 21 || x >= dem.width - 21) dem.data[i] = 5000;
        }
        return dem;
    };
    walls(small);
    walls(expanded);

    const worker = loadWorker();
    const request = finalMessage(worker.send({ demData: small, damCells: damAcross(small, damY - top, 30, 70), config }));
    assert.ok(request.needMoreDEM, 'the lake should reach the northern edge of the small grid');
    assert.equal(request.edges.north, true);

    const damCells = damAcross(expanded, damY, 30, 70);
    const noExpansion = { ...config, edgeProximityThreshold: 0 };
    const resumed = finalMessage(worker.send({ demData: expanded, damCells, config: noExpansion, resumeState: request.resumeState }));
    const direct = finalMessage(loadWorker().send({ demData: expanded, damCells, config: noExpansion }));

    // Arrays from the vm sandbox belong to another realm: copy them before comparing
    assert.deepEqual(Array.from(resumed.flooded), Array.from(direct.flooded));
    assert.equal(resumed.damLevel, direct.damLevel);
});
