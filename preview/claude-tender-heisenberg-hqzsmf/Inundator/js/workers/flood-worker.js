/**
 * Flood Fill Worker
 * - Highest dam endpoint doesn't need extending (already on slope)
 * - Dam is level at height of highest endpoint
 * - Extend only from lower endpoint until hitting cell higher than dam
 * - Seed the lowest ground next to the dam on each side, flood all cells below (dam level - 1m)
 * - The side that runs down below the foot of the dam is downstream: drop it, finish the other
 * - Stateless between jobs: everything a resumed flood needs, dam geometry included,
 *   travels in resumeState across DEM expansions
 */

const WORKER_VERSION = "2026.12.23";

// Cell state values for ternary flood-fill
// Instead of binary flooded/not-flooded, we track which side of the dam each cell is on
// This solves the "infinite dam" problem by propagating state instead of recalculating geometry
const CELL_STATE = {
    NOT_FLOODED: 0,
    LEFT_SIDE: 1,      // Flooded, on left side of dam (cross product > 0)
    RIGHT_SIDE: 2,     // Flooded, on right side of dam (cross product < 0)
    BARRIER: 3         // Dam barrier (impassable)
};

// Worker configuration - these are fallback defaults only.
// The main thread sends its own CONFIG values (from config.js) with every job
// so both threads always agree on the same numbers; see the merge in the
// message handler below.
const CONFIG = {
    maxIterations: 20000000,  // Allow for massive valley lakes up to 30km+
    maxDebugMessages: 100,
    progressUpdateInterval: 50000,
    edgeProximityThreshold: 500,  // Expand early to avoid re-flooding (5km from edge at zoom 13)
    noDataValue: -9999,
    safetyMargin: 1.0,        // Meters below dam crest to stop flooding
    layerCheckInterval: 5000,  // Check for stagnation every N cells
    maxReservoirAreaKm2: 1000, // Maximum reasonable reservoir area (safety limit)
    belowFootMarginM: 10,      // Ground this far below the dam's foot can't be held by the dam...
    downstreamCells: 200,      // ...so a side flooding this many such cells is downstream
    leakAreaKm2: 2             // Same test on the retained side: beyond this area, it is leaking
};

const LEAK_MESSAGE = 'Water escapes around the dam: it does not close the valley at this water level. ' +
    'Solutions: (1) place both ends of the dam lower on the slopes - the water level follows the higher end - or ' +
    '(2) move the dam to a narrower section of the valley.';

let debugMessageCount = 0;

function debugLog(msg) {
    if (debugMessageCount < CONFIG.maxDebugMessages) {
        debugMessageCount++;
        self.postMessage({ debug: msg });
    }
}

/**
 * Calculate cell area in m² for a given DEM grid
 * Accounts for latitude (Mercator projection distortion)
 */
function calculateCellArea(demData, damCells) {
    const { width, zoom, tileBounds } = demData;

    // tileBounds describes the current grid, so array rows count from its north edge.
    // Get approximate latitude from dam center for area calculation
    const middleDamCell = damCells[Math.floor(damCells.length / 2)];
    const gridY = Math.floor(middleDamCell / width);

    // Convert grid to tile coordinates
    const [, tileNorth] = tileBounds;
    const tileSize = 256;
    const tileY = tileNorth + gridY / tileSize;

    // Convert tile to lat/lng
    const n = Math.pow(2, zoom);
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * tileY / n))) * 180 / Math.PI;

    // Calculate cell size in meters at this latitude
    // Earth circumference at equator: 40,075,017 m
    const earthCircumference = 40075017;
    const metersPerTile = earthCircumference / n;
    const metersPerPixel = metersPerTile / tileSize;

    // Adjust for latitude (Mercator distortion)
    const latRadians = lat * Math.PI / 180;
    const adjustedMetersPerPixel = metersPerPixel * Math.cos(latRadians);

    return adjustedMetersPerPixel * adjustedMetersPerPixel; // m² per cell
}

/**
 * Remap cached barrier offsets to new grid after DEM expansion
 */
function remapBarrierToNewGrid(barrierOffsets, damCells, width, height) {
    const barriers = new Set();
    const firstCell = damCells[0];
    const x1 = firstCell % width;
    const y1 = Math.floor(firstCell / width);

    for (let offset of barrierOffsets) {
        const x = x1 + offset.dx;
        const y = y1 + offset.dy;

        // Check bounds
        if (x >= 0 && x < width && y >= 0 && y < height) {
            const cell = y * width + x;
            barriers.add(cell);
        }
    }

    return barriers;
}

/**
 * Remap a cell from old grid to new grid after DEM expansion
 * Uses logical grid coordinates (can be negative) as intermediate representation
 */
function remapCellToNewGrid(oldCell, oldDemData, newDemData) {
    const { width: oldWidth, minX: oldMinX, minY: oldMinY } = oldDemData;
    const { width: newWidth, height: newHeight, minX: newMinX, minY: newMinY } = newDemData;

    // Convert old array index to logical grid coordinates
    const oldArrayX = oldCell % oldWidth;
    const oldArrayY = Math.floor(oldCell / oldWidth);
    const gridX = oldArrayX + oldMinX;
    const gridY = oldArrayY + oldMinY;

    // Convert logical grid coordinates to new array index
    const newArrayX = gridX - newMinX;
    const newArrayY = gridY - newMinY;

    // Check if within new bounds
    if (newArrayX < 0 || newArrayX >= newWidth ||
        newArrayY < 0 || newArrayY >= newHeight) {
        return null;  // Outside new grid
    }

    return newArrayY * newWidth + newArrayX;
}

/**
 * Simple queue for breadth-first flood-fill
 * Grows layer by layer, one cell at a time from all sides equally
 */
class SimpleQueue {
    static COMPACTION_THRESHOLD = 10000;

    items = [];
    head = 0;

    get length() {
        return this.items.length - this.head;
    }

    push(item) {
        this.items.push(item);
    }

    shift() {
        if (this.head >= this.items.length) return undefined;
        const item = this.items[this.head];
        this.head++;

        // Periodically compact the array to avoid memory bloat
        if (this.head > SimpleQueue.COMPACTION_THRESHOLD) {
            this.items = this.items.slice(this.head);
            this.head = 0;
        }

        return item;
    }
}

self.addEventListener('message', function (e) {
    try {
        const { demData, damCells, config, resumeState } = e.data;

        // Merge config sent by the main thread over the local defaults, so
        // both threads always agree on iteration limits, thresholds, etc.
        if (config) {
            Object.assign(CONFIG, config);
        }

        // Phase-relative progress: flooding is just starting (0 = start of this phase)
        self.postMessage({ progress: 0 });

        const grid = `${demData.width}x${demData.height} grid`;
        let result;
        if (resumeState) {
            debugLog(`Worker v${WORKER_VERSION}: RESUMING from ${resumeState.iterations} iterations (${grid})`);
            result = resumeIncrementalFlood(demData, damCells, resumeState);
        } else {
            debugMessageCount = 0; // The debug limit is per computation
            debugLog(`Worker v${WORKER_VERSION}: FRESH START (${grid})`);
            result = performIncrementalFlood(demData, damCells);
        }

        if (result !== null) {
            const { damLevel, maxWaterLevel, foot, drawnFoot, extensionCells } = result.dam;
            self.postMessage({
                flooded: Array.from(result.flooded),
                barriers: Array.from(result.barriers),
                damLevel,
                maxWaterLevel,
                // What the automatic extension added, so the UI can disclose it
                dam: {
                    heightM: damLevel - foot,
                    drawnHeightM: damLevel - drawnFoot,
                    extensionM: extensionCells * Math.sqrt(calculateCellArea(demData, damCells))
                }
            });
        }
    } catch (error) {
        self.postMessage({
            error: 'Worker error: ' + error.toString() + ' at ' + error.stack
        });
    }
});

/**
 * Simple incremental flood algorithm
 * Grows layer-by-layer from dam, equally on both sides
 * Stops when water reaches dam crest minus safety margin
 */
function performIncrementalFlood(demData, damCells) {
    const { width, height, data } = demData;

    const { barriers, damLevel, extensionCells } = extendDamToMountainside(damCells, data, width, height);
    const maxWaterLevel = damLevel - CONFIG.safetyMargin;

    // Barrier as offsets from the first dam cell, so it survives DEM expansions
    const x1 = damCells[0] % width;
    const y1 = Math.floor(damCells[0] / width);
    const barrierOffsets = [];
    for (let cell of barriers) {
        const x = cell % width;
        barrierOffsets.push({ dx: x - x1, dy: (cell - x) / width - y1 });
    }

    const dam = {
        damLevel,
        maxWaterLevel,
        extensionCells,
        barrierOffsets,
        drawnFoot: lowestElevation(damCells, data), // Foot of the dam as drawn
        foot: lowestElevation(barriers, data)       // Foot of the whole wall, extension included
    };

    debugLog(`Starting incremental flood: water level = ${maxWaterLevel.toFixed(1)}m (dam level ${damLevel.toFixed(1)}m - 1m)`);

    // Create visited array and mark barriers
    const visited = new Uint8Array(width * height);
    for (let cell of barriers) {
        visited[cell] = CELL_STATE.BARRIER;
    }

    // Find initial seed cells (lowest ground against the dam, one per side)
    const seeds = findValleyFloorSeeds(damCells, barriers, data, width, height, maxWaterLevel);

    if (seeds.length === 0) {
        debugLog('ERROR: No seed cells found');
        return { flooded: new Set(), barriers, dam };
    }

    debugLog(`Starting from ${seeds.length} seed cells at valley floor`);

    // Calculate dam vector for partitioning (from first to last dam cell)
    const firstDamCell = damCells[0];
    const lastDamCell = damCells[damCells.length - 1];
    const damX1 = firstDamCell % width;
    const damY1 = Math.floor(firstDamCell / width);
    const damX2 = lastDamCell % width;
    const damY2 = Math.floor(lastDamCell / width);
    const damVectorX = damX2 - damX1;
    const damVectorY = damY2 - damY1;

    // Ternary state: track which side of dam each cell is on
    // Seeds are partitioned ONCE using geometry, then state propagates during flood
    const queue = new SimpleQueue();

    // Running counters - avoid full array scans for progress/stagnation checks
    let leftSideCount = 0;
    let rightSideCount = 0;

    // Add seeds and assign their side using cross product (ONLY place we use geometry)
    for (let seed of seeds) {
        const x = seed % width;
        const y = Math.floor(seed / width);
        const toCellX = x - damX1;
        const toCellY = y - damY1;
        const crossProduct = damVectorX * toCellY - damVectorY * toCellX;

        // Assign ternary state: LEFT_SIDE or RIGHT_SIDE
        if (crossProduct > 0) {
            visited[seed] = CELL_STATE.LEFT_SIDE;
            leftSideCount++;
        } else if (crossProduct < 0) {
            visited[seed] = CELL_STATE.RIGHT_SIDE;
            rightSideCount++;
        } else {
            // Exactly on dam line (rare) - default to left
            visited[seed] = CELL_STATE.LEFT_SIDE;
            leftSideCount++;
        }

        queue.push(seed);
    }

    return runFloodLoop(demData, damCells, visited, queue, barriers, dam, {
        iterations: 0,
        leftSideCount,
        rightSideCount,
        lastLeftSize: 0,
        lastRightSize: 0,
        leftStagnant: 0,
        rightStagnant: 0,
        leftBelowFoot: 0,
        rightBelowFoot: 0,
        downstream: null
    });
}

/**
 * Resume incremental flood from saved state after DEM expansion
 * This avoids restarting from scratch - just continues where we left off
 */
function resumeIncrementalFlood(demData, damCells, resumeState) {
    const { width, height } = demData;
    const { dam } = resumeState;

    debugLog(`Resuming flood: ${resumeState.leftSideCells.length} left, ${resumeState.rightSideCells.length} right, ${resumeState.queueCells.length} queued`);

    const barriers = remapBarrierToNewGrid(dam.barrierOffsets, damCells, width, height);

    // Create visited array and mark barriers
    const visited = new Uint8Array(width * height);
    for (let cell of barriers) {
        visited[cell] = CELL_STATE.BARRIER;
    }

    // Remap left side cells first (assign their state)
    for (let oldCell of resumeState.leftSideCells) {
        const newCell = remapCellToNewGrid(oldCell, resumeState.oldDemData, demData);
        if (newCell !== null) {
            visited[newCell] = CELL_STATE.LEFT_SIDE;
        }
    }

    // Remap right side cells (assign their state)
    for (let oldCell of resumeState.rightSideCells) {
        const newCell = remapCellToNewGrid(oldCell, resumeState.oldDemData, demData);
        if (newCell !== null) {
            visited[newCell] = CELL_STATE.RIGHT_SIDE;
        }
    }

    // Remap queue cells (state already set above)
    const queue = new SimpleQueue();
    for (let oldCell of resumeState.queueCells) {
        const newCell = remapCellToNewGrid(oldCell, resumeState.oldDemData, demData);
        if (newCell !== null && visited[newCell] !== CELL_STATE.NOT_FLOODED && visited[newCell] !== CELL_STATE.BARRIER) {
            queue.push(newCell);
        }
    }

    // Count restored cells
    let leftSideCount = 0;
    let rightSideCount = 0;
    for (let i = 0; i < visited.length; i++) {
        if (visited[i] === CELL_STATE.LEFT_SIDE) leftSideCount++;
        else if (visited[i] === CELL_STATE.RIGHT_SIDE) rightSideCount++;
    }

    debugLog(`Remapped state: queue=${queue.length}, left=${leftSideCount}, right=${rightSideCount}`);
    debugLog(`Continuing flood from iteration ${resumeState.iterations} with ${queue.length} cells in queue`);

    return runFloodLoop(demData, damCells, visited, queue, barriers, dam, {
        iterations: resumeState.iterations,
        leftSideCount,
        rightSideCount,
        lastLeftSize: resumeState.lastLeftSize,
        lastRightSize: resumeState.lastRightSize,
        leftStagnant: resumeState.leftStagnant,
        rightStagnant: resumeState.rightStagnant,
        leftBelowFoot: resumeState.leftBelowFoot,
        rightBelowFoot: resumeState.rightBelowFoot,
        downstream: resumeState.downstream
    });
}

/**
 * Shared BFS flood loop used by both a fresh flood (performIncrementalFlood)
 * and a resume after DEM expansion (resumeIncrementalFlood). Grows `visited`
 * (LEFT_SIDE/RIGHT_SIDE state) from `queue`, handling progress reporting,
 * upstream/downstream detection, DEM-edge expansion requests, and the final
 * selection.
 *
 * Which side is downstream? Water held by a dam cannot stand on ground lower
 * than the foot of that dam, whereas the river below it soon does. So the first
 * side to flood `downstreamCells` cells more than `belowFootMarginM` below the
 * foot is downstream: it stops growing there, and the other side runs to
 * completion. If neither side qualifies (very flat valley), the older heuristic
 * remains: the side that stops growing while the other one doesn't is upstream.
 *
 * `counters` seeds the loop's running state: { iterations, leftSideCount,
 * rightSideCount, lastLeftSize, lastRightSize, leftStagnant, rightStagnant,
 * leftBelowFoot, rightBelowFoot, downstream }.
 *
 * Returns {flooded, barriers, dam} on completion. Returns null if more DEM was
 * requested (a needMoreDEM message has already been posted) or an error
 * occurred (an error message has already been posted) - the caller should
 * treat null as "stop, nothing more to do here".
 */
function runFloodLoop(demData, damCells, visited, queue, barriers, dam, counters) {
    const { width, height, data } = demData;
    const { LEFT_SIDE, RIGHT_SIDE } = CELL_STATE;
    const { maxWaterLevel } = dam;
    const belowFootLevel = dam.foot - CONFIG.belowFootMarginM;
    const cellAreaKm2 = calculateCellArea(demData, damCells) / 1000000;
    const leakCells = CONFIG.leakAreaKm2 / cellAreaKm2;
    const finish = (flooded) => ({ flooded, barriers, dam });

    let iterations = counters.iterations;
    let leftSideCount = counters.leftSideCount;
    let rightSideCount = counters.rightSideCount;
    let lastLeftSize = counters.lastLeftSize;
    let lastRightSize = counters.lastRightSize;
    let leftStagnant = counters.leftStagnant;
    let rightStagnant = counters.rightStagnant;
    let leftBelowFoot = counters.leftBelowFoot;
    let rightBelowFoot = counters.rightBelowFoot;
    let downstream = counters.downstream; // LEFT_SIDE, RIGHT_SIDE, or null while undecided

    while (queue.length > 0 && iterations < CONFIG.maxIterations) {
        iterations++;

        if (iterations % CONFIG.progressUpdateInterval === 0) {
            // Use running counters instead of scanning visited array
            const totalCells = (downstream === LEFT_SIDE ? 0 : leftSideCount) +
                (downstream === RIGHT_SIDE ? 0 : rightSideCount);

            // Progress is phase-relative (0-1); the main thread composes it with
            // the DEM-fetch phase into its own display range. There is no reliable
            // way to know how close a flood is to completion, so approximate it as
            // how close the flooded area is to the safety limit - capped below 1
            // since reaching the limit isn't the expected way to finish.
            const currentAreaKm2 = totalCells * cellAreaKm2;
            const progressFraction = Math.min(0.95, currentAreaKm2 / CONFIG.maxReservoirAreaKm2);

            debugLog(`Flooding: ${totalCells.toLocaleString()} cells, queue: ${queue.length}, left: ${leftSideCount}, right: ${rightSideCount}`);
            self.postMessage({
                progress: progressFraction,
                status: `Flooding: ${totalCells.toLocaleString()} cells`
            });

            // Check if reservoir area exceeds reasonable limits (safety check for flat terrain)
            if (currentAreaKm2 > CONFIG.maxReservoirAreaKm2) {
                debugLog(`Reservoir area (${currentAreaKm2.toFixed(1)} km²) exceeds maximum (${CONFIG.maxReservoirAreaKm2} km²) - stopping`);
                self.postMessage({
                    error: `Computation stopped: the lake reached ${currentAreaKm2.toFixed(0)} km² (limit: ${CONFIG.maxReservoirAreaKm2} km²). ` +
                           `The terrain may be very flat, or the dam may not close the valley. ` +
                           `Solutions: (1) place both ends of the dam lower on the slopes, which lowers the water level, ` +
                           `(2) move the dam to a narrower section of the valley, or ` +
                           `(3) if the valley really is that large, increase maxReservoirAreaKm2 in config.js.`
                });
                return null;
            }
        }

        // Check each side's growth separately to detect confined upstream vs runaway downstream
        if (iterations % CONFIG.layerCheckInterval === 0) {
            // Use running counters instead of scanning visited array
            const leftGrowth = leftSideCount - lastLeftSize;
            const rightGrowth = rightSideCount - lastRightSize;
            const leftGrowing = leftGrowth > 0;
            const rightGrowing = rightGrowth > 0;

            // Detect stagnation: confined valley vs runaway downstream
            // Only consider a side stagnant if it has COMPLETELY stopped growing (zero growth)
            // Slow growth through narrow sections should not trigger early termination
            const leftGrowthRate = lastLeftSize > 0 ? leftGrowth / lastLeftSize : 0;
            const rightGrowthRate = lastRightSize > 0 ? rightGrowth / lastRightSize : 0;

            // Require absolute zero growth for stagnation
            // This prevents false positives when valley narrows temporarily
            const leftEffectivelyStagnant = !leftGrowing;
            const rightEffectivelyStagnant = !rightGrowing;

            if (leftEffectivelyStagnant) leftStagnant++;
            else leftStagnant = 0;

            if (rightEffectivelyStagnant) rightStagnant++;
            else rightStagnant = 0;

            // Debug growth rates
            if (debugMessageCount < CONFIG.maxDebugMessages && iterations % (CONFIG.layerCheckInterval * 10) === 0) {
                debugLog(`Growth check: left +${leftGrowth} (${(leftGrowthRate*100).toFixed(2)}%), right +${rightGrowth} (${(rightGrowthRate*100).toFixed(2)}%), left stagnant: ${leftStagnant}, right stagnant: ${rightStagnant}`);
            }

            // If one side is stagnant (confined) and other is still growing (runaway),
            // select the stagnant side as upstream reservoir and stop
            if (!downstream && leftStagnant >= 3 && rightGrowing) {
                debugLog(`Left side stagnant (growth: ${leftGrowth}, ${(leftGrowthRate*100).toFixed(1)}%) vs right growing (${rightGrowth}, ${(rightGrowthRate*100).toFixed(1)}%) - selecting left as upstream`);
                return finish(buildSideSet(visited, LEFT_SIDE));
            }
            if (!downstream && rightStagnant >= 3 && leftGrowing) {
                debugLog(`Right side stagnant (growth: ${rightGrowth}, ${(rightGrowthRate*100).toFixed(1)}%) vs left growing (${leftGrowth}, ${(leftGrowthRate*100).toFixed(1)}%) - selecting right as upstream`);
                return finish(buildSideSet(visited, RIGHT_SIDE));
            }

            // If both sides are stagnant, we're done - return the smaller (upstream) side
            if (!downstream && leftStagnant >= 3 && rightStagnant >= 3) {
                const upstream = leftSideCount < rightSideCount ? CELL_STATE.LEFT_SIDE : CELL_STATE.RIGHT_SIDE;
                const upstreamSet = buildSideSet(visited, upstream);
                debugLog(`Both sides stagnant - selecting smaller side (${upstreamSet.size} cells) as upstream`);
                return finish(upstreamSet);
            }

            lastLeftSize = leftSideCount;
            lastRightSize = rightSideCount;

            // Check if approaching edge - request expansion if needed
            const edgeInfo = isApproachingEdgeFromCounters(leftSideCount + rightSideCount, width, height, visited, downstream);
            if (edgeInfo) {
                debugLog(`Flooding approaching DEM edge (left: ${leftSideCount}, right: ${rightSideCount}) - requesting expansion`);

                // Prepare state for resumption after DEM expansion
                // Extract remaining queue items (from head onwards)
                const queueCells = queue.items.slice(queue.head);

                // Build side arrays from visited array (only at expansion boundary)
                const leftSideCells = [];
                const rightSideCells = [];
                for (let i = 0; i < visited.length; i++) {
                    if (visited[i] === CELL_STATE.LEFT_SIDE) leftSideCells.push(i);
                    else if (visited[i] === CELL_STATE.RIGHT_SIDE) rightSideCells.push(i);
                }

                const resumeState = {
                    queueCells: queueCells,
                    leftSideCells: leftSideCells,
                    rightSideCells: rightSideCells,
                    lastLeftSize: lastLeftSize,
                    lastRightSize: lastRightSize,
                    leftStagnant: leftStagnant,
                    rightStagnant: rightStagnant,
                    leftBelowFoot: leftBelowFoot,
                    rightBelowFoot: rightBelowFoot,
                    downstream: downstream,
                    dam: dam,
                    iterations: iterations,
                    oldDemData: {
                        width: width,
                        height: height,
                        minX: demData.minX,
                        minY: demData.minY
                    }
                };

                debugLog(`Saving state: ${queueCells.length} queued, ${leftSideCells.length} left, ${rightSideCells.length} right, ${iterations} iterations`);

                // Request expansion with state for continuation
                self.postMessage({
                    needMoreDEM: true,
                    currentSize: leftSideCount + rightSideCount,
                    iterations: iterations,
                    edges: edgeInfo,
                    resumeState: resumeState
                });
                return null;  // Signal expansion needed
            }
        }

        const cell = queue.shift();
        const parentState = visited[cell];
        if (parentState === downstream) continue; // Known downstream water: no need to follow it

        // Get neighbors
        const neighbors = getNeighbors(cell, width, height);

        for (let neighbor of neighbors) {
            const neighborElev = data[neighbor];

            // Skip no-data cells
            if (neighborElev <= CONFIG.noDataValue) continue;

            // Skip if elevation too high
            if (neighborElev >= maxWaterLevel) continue;

            // Check cell state
            const neighborState = visited[neighbor];

            // Skip barriers
            if (neighborState === CELL_STATE.BARRIER) continue;

            // If already flooded, check for merge (opposite sides touching)
            if (neighborState !== CELL_STATE.NOT_FLOODED) {
                if (neighborState !== parentState) {
                    // Opposite sides have merged - invalid dam placement!
                    debugLog(`ERROR: Sides merged at cell ${neighbor} (state ${parentState} → ${neighborState})`);
                    self.postMessage({ error: LEAK_MESSAGE });
                    return null;
                }
                continue;  // Already processed with same state
            }

            // Propagate parent's state (no geometry calculation!)
            // This solves the infinite dam problem - state follows water flow, not infinite line
            visited[neighbor] = parentState;
            if (parentState === LEFT_SIDE) leftSideCount++;
            else rightSideCount++;
            queue.push(neighbor);

            if (neighborElev < belowFootLevel) {
                if (parentState === LEFT_SIDE) leftBelowFoot++;
                else rightBelowFoot++;
            }
        }

        if (!downstream) {
            // The 10x ratio leaves the question open while both sides find low ground
            if (leftBelowFoot >= CONFIG.downstreamCells && leftBelowFoot > 10 * rightBelowFoot) downstream = LEFT_SIDE;
            else if (rightBelowFoot >= CONFIG.downstreamCells && rightBelowFoot > 10 * leftBelowFoot) downstream = RIGHT_SIDE;
            if (downstream) {
                debugLog(`${downstream === LEFT_SIDE ? 'Left' : 'Right'} side runs below the foot of the dam (${dam.foot.toFixed(1)}m) - it is downstream`);
            }
        } else if ((downstream === LEFT_SIDE ? rightBelowFoot : leftBelowFoot) > leakCells) {
            // The retained side found a way down too. A closed basin (open-pit mine,
            // karst depression) can also lie below the foot, hence the generous area.
            debugLog(`ERROR: retained side floods over ${CONFIG.leakAreaKm2} km² below the foot of the dam`);
            self.postMessage({ error: LEAK_MESSAGE });
            return null;
        }
    }

    if (queue.length > 0) {
        debugLog(`ERROR: Reached iteration limit - left: ${leftSideCount}, right: ${rightSideCount}`);
        self.postMessage({ error: `Computation stopped after ${CONFIG.maxIterations.toLocaleString()} steps, before the lake was full.` });
        return null;
    }

    if (downstream) {
        return finish(buildSideSet(visited, downstream === LEFT_SIDE ? RIGHT_SIDE : LEFT_SIDE));
    }

    // Build final side sets from visited array (only once at termination)
    const leftSide = buildSideSet(visited, CELL_STATE.LEFT_SIDE);
    const rightSide = buildSideSet(visited, CELL_STATE.RIGHT_SIDE);

    debugLog(`Flooding complete - left: ${leftSide.size}, right: ${rightSide.size}`);

    // Determine if this is a V-shaped valley (both sides are upstream) or one-sided valley
    const sizeRatio = Math.max(leftSide.size, rightSide.size) / Math.min(leftSide.size, rightSide.size);
    const isVShaped = sizeRatio < 4; // Both sides within 4x of each other = V-shaped valley

    let flooded, selectedName;
    if (isVShaped) {
        // V-shaped valley: both arms are legitimate upstream - keep both
        flooded = new Set([...leftSide, ...rightSide]);
        selectedName = "both sides (V-shaped valley)";
        debugLog(`V-shaped valley detected (size ratio ${sizeRatio.toFixed(1)}x) - keeping both sides`);
    } else {
        // One side clearly dominant: select smaller as upstream, reject larger as downstream
        flooded = leftSide.size < rightSide.size ? leftSide : rightSide;
        const rejected = leftSide.size < rightSide.size ? rightSide : leftSide;
        selectedName = leftSide.size < rightSide.size ? "left (confined)" : "right (confined)";
        debugLog(`One-sided valley (ratio ${sizeRatio.toFixed(1)}x) - selecting ${selectedName}`);
        debugLog(`Rejected ${rejected.size} cells from larger side`);
    }

    debugLog(`Final reservoir: ${flooded.size} cells from ${selectedName}`);

    return finish(flooded);
}

/**
 * Find seed cells: the lowest ground against the dam, one cell on each side.
 *
 * One seed per side is enough, since water spreads from there. Seeding the lowest
 * point rather than the middle of the line matters twice: the middle may stand on
 * a knoll, or on a river running along the line, with no lower neighbour on one
 * side; and higher seeds could start in a gully that the dam doesn't close.
 */
function findValleyFloorSeeds(damCells, barriers, data, width, height, maxWaterLevel) {
    const x1 = damCells[0] % width;
    const y1 = Math.floor(damCells[0] / width);
    const lastCell = damCells[damCells.length - 1];
    const damX = lastCell % width - x1;
    const damY = Math.floor(lastCell / width) - y1;
    const damLength = Math.hypot(damX, damY);
    if (damLength === 0) return [];

    let left = null;
    let right = null;

    for (let damCell of damCells) {
        const cx = damCell % width;
        const cy = Math.floor(damCell / width);

        for (let y = Math.max(0, cy - 2); y <= Math.min(height - 1, cy + 2); y++) {
            for (let x = Math.max(0, cx - 2); x <= Math.min(width - 1, cx + 2); x++) {
                const cell = y * width + x;
                const elevation = data[cell];
                if (elevation <= CONFIG.noDataValue || elevation >= maxWaterLevel || barriers.has(cell)) continue;

                // Signed distance to the dam line, in cells. Within one cell the side is
                // ambiguous because of rounding, beyond two the cell isn't against the dam.
                const distance = (damX * (y - y1) - damY * (x - x1)) / damLength;
                if (Math.abs(distance) < 1 || Math.abs(distance) > 2.3) continue;

                if (distance > 0) {
                    if (left === null || elevation < data[left]) left = cell;
                } else if (right === null || elevation < data[right]) {
                    right = cell;
                }
            }
        }
    }

    const seeds = [left, right].filter(cell => cell !== null);
    debugLog(`Seeding at ${seeds.map(cell => `(${cell % width}, ${Math.floor(cell / width)}) ${data[cell].toFixed(1)}m`).join(' and ') || 'no cell'}`);
    return seeds;
}

/**
 * Lowest valid elevation among cells
 */
function lowestElevation(cells, data) {
    let lowest = Infinity;
    for (let cell of cells) {
        if (data[cell] > CONFIG.noDataValue && data[cell] < lowest) lowest = data[cell];
    }
    return lowest;
}

/**
 * Create barrier wall from dam cells
 */
function createDamBarrier(damCells, width, height) {
    const barriers = new Set(damCells);

    // Thicken dam line to ensure continuous barrier
    for (let i = 0; i < damCells.length - 1; i++) {
        const cell1 = damCells[i];
        const cell2 = damCells[i + 1];
        const x1 = cell1 % width;
        const y1 = Math.floor(cell1 / width);
        const x2 = cell2 % width;
        const y2 = Math.floor(cell2 / width);

        const steps = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1));

        for (let s = 0; s <= steps; s++) {
            const t = s / steps;
            const x = Math.round(x1 + (x2 - x1) * t);
            const y = Math.round(y1 + (y2 - y1) * t);
            const cell = y * width + x;

            if (cell >= 0 && cell < width * height) {
                barriers.add(cell);
            }
        }
    }

    return barriers;
}

/**
 * Extend dam from lower endpoint until hitting mountainside
 * User's algorithm:
 * - Highest extremity doesn't need extending (already on slope)
 * - Dam is level at height of highest extremity
 * - Extend only from lower extremity until hitting cell higher than dam level
 */
function extendDamToMountainside(damCells, data, width, height) {
    if (damCells.length < 2) {
        debugLog('Dam too short to extend');
        const barriers = createDamBarrier(damCells, width, height);
        return { barriers, damLevel: data[damCells[0]], extensionCells: 0 };
    }

    // Start with thickened dam barrier
    const barriers = createDamBarrier(damCells, width, height);

    // Calculate dam direction vector
    const firstCell = damCells[0];
    const lastCell = damCells[damCells.length - 1];
    const x1 = firstCell % width;
    const y1 = Math.floor(firstCell / width);
    const x2 = lastCell % width;
    const y2 = Math.floor(lastCell / width);

    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.sqrt(dx * dx + dy * dy);

    if (len === 0) {
        debugLog('Dam has zero length');
        return { barriers, damLevel: Math.max(data[firstCell], data[lastCell]), extensionCells: 0 };
    }

    // Normalized direction vector
    const dirX = dx / len;
    const dirY = dy / len;

    // Get elevations at dam endpoints
    const elev1 = data[firstCell];
    const elev2 = data[lastCell];

    // Dam level = highest endpoint (the one already on the slope)
    const damLevel = Math.max(elev1, elev2);

    debugLog(`Dam endpoint elevations: ${elev1.toFixed(1)}m, ${elev2.toFixed(1)}m`);
    debugLog(`Dam level (highest endpoint): ${damLevel.toFixed(1)}m`);

    // Extend only from the LOWER endpoint, along the dam line direction
    // This closes the gap between the lower endpoint and the valley wall
    let extendFromEnd1 = elev1 < elev2;  // true if endpoint 1 is lower
    let extCount = 0;
    let currentX = extendFromEnd1 ? x1 : x2;
    let currentY = extendFromEnd1 ? y1 : y2;

    // Extension direction: continue along the dam line from the lower endpoint
    // If extending from end1 (lower), go in opposite direction (backward from end1)
    // If extending from end2 (lower), go in same direction (forward from end2)
    const extDirX = extendFromEnd1 ? -dirX : dirX;
    const extDirY = extendFromEnd1 ? -dirY : dirY;

    debugLog(`Extending from ${extendFromEnd1 ? 'endpoint 1' : 'endpoint 2'} (lower end) at ${extendFromEnd1 ? elev1.toFixed(1) : elev2.toFixed(1)}m along dam line`);

    for (let i = 0; i < 1000; i++) {  // Max 1000 cells for large valleys
        currentX += extDirX;
        currentY += extDirY;

        const x = Math.round(currentX);
        const y = Math.round(currentY);

        // Check bounds
        if (x < 0 || x >= width || y < 0 || y >= height) break;

        const cell = y * width + x;
        const elevation = data[cell];

        // Stop if no-data
        if (elevation <= CONFIG.noDataValue) break;

        // Stop if next cell is higher than dam level (hit valley wall/slope)
        if (elevation > damLevel) {
            debugLog(`Hit valley wall after ${extCount} cells (elev: ${elevation.toFixed(1)}m > dam level ${damLevel.toFixed(1)}m)`);
            break;
        }

        barriers.add(cell);
        extCount++;
    }

    debugLog(`Dam extended: +${extCount} cells from lower endpoint (total ${barriers.size} barrier cells)`);

    return { barriers, damLevel, extensionCells: extCount };
}


/**
 * Get 4-connected neighbors
 */
function getNeighbors(cell, width, height) {
    const neighbors = [];
    const x = cell % width;
    const y = Math.floor(cell / width);

    if (x > 0) neighbors.push(cell - 1);
    if (x < width - 1) neighbors.push(cell + 1);
    if (y > 0) neighbors.push(cell - width);
    if (y < height - 1) neighbors.push(cell + width);

    return neighbors;
}

/**
 * Build a Set of cell indices matching a given state in the visited array.
 * Only used at termination/exit paths, not in the hot loop.
 */
function buildSideSet(visited, state) {
    const result = new Set();
    for (let i = 0; i < visited.length; i++) {
        if (visited[i] === state) result.add(i);
    }
    return result;
}

/**
 * Check if flooding is approaching DEM edges by scanning the visited array directly.
 * Avoids building an intermediate Set of flooded cells. Known downstream water is ignored.
 */
function isApproachingEdgeFromCounters(totalCells, width, height, visited, downstream) {
    if (totalCells === 0) return null;

    const threshold = CONFIG.edgeProximityThreshold;
    const edges = { west: false, east: false, north: false, south: false };

    for (let i = 0; i < visited.length; i++) {
        const state = visited[i];
        if ((state !== CELL_STATE.LEFT_SIDE && state !== CELL_STATE.RIGHT_SIDE) || state === downstream) continue;

        const x = i % width;
        const y = (i - x) / width;

        if (x < threshold) edges.west = true;
        if (x >= width - threshold) edges.east = true;
        if (y < threshold) edges.north = true;
        if (y >= height - threshold) edges.south = true;

        // Early exit if all edges detected
        if (edges.west && edges.east && edges.north && edges.south) break;
    }

    const approaching = edges.west || edges.east || edges.north || edges.south;

    if (approaching) {
        const directions = [];
        if (edges.north) directions.push('north');
        if (edges.south) directions.push('south');
        if (edges.east) directions.push('east');
        if (edges.west) directions.push('west');
        debugLog(`Approaching edges: ${directions.join(', ')}`);
    }

    return approaching ? edges : null;
}

