/**
 * Compares Inundator with four real reservoirs, on real terrain.
 *
 *   npm run validate:inundator            all four
 *   npm run validate:inundator deriner    only one
 *
 * Not part of `npm test`: the terrain tiles weigh a few hundred MB. They are cached
 * in validation/tiles/ (ignored by git). Behind a proxy, set NODE_USE_ENV_PROXY=1.
 *
 * The terrain tiles predate these dams (SRTM flew in February 2000), so they show
 * the valleys empty. Each dam line crosses the valley at the site of the real dam,
 * with both ends at the published water level plus the 1 m freeboard.
 */
import { createContext, Script } from 'node:vm';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as turf from '@turf/turf';
import { PNG } from 'pngjs';
import { CONFIG } from '../js/config.js';
import { DamGeometry } from '../js/core/dam-geometry.js';
import { ElevationService } from '../js/core/elevation-service.js';

globalThis.turf = turf;

const TOLERANCE = 0.2;
const RESERVOIRS = {
    // 392 m, 1969 million m³, 26.4 km²: https://www.power-technology.com/projects/deriner-dam-and-hydroelectric-power-plant-hepp/
    deriner: { line: [[41.87856, 41.16858], [41.87988, 41.16584]], volumeMm3: 1969, areaKm2: 26.4 },
    // 892 m, 14.7 km³, 210 km²: https://en.wikipedia.org/wiki/Gilgel_Gibe_III_Dam
    gibe3: { line: [[37.29841, 6.86456], [37.30422, 6.84869]], volumeMm3: 14700, areaKm2: 210 },
    // 525 m, 10.4 km³, 313 km²: https://en.wikipedia.org/wiki/Il%C4%B1su_Dam
    ilisu: { line: [[41.83608, 37.5349], [41.85673, 37.52544]], volumeMm3: 10410, areaKm2: 313 },
    // 1140 m, 9.3 km³: https://en.wikipedia.org/wiki/Tekez%C3%A9_Dam. No area here: the 105 km² given
    // there would mean an average depth of 89 m, implausible for a V-shaped valley and a 185 m dam.
    tekeze: { line: [[38.73866, 13.35248], [38.73435, 13.35053]], volumeMm3: 9300, areaKm2: null }
};

const here = path.dirname(fileURLToPath(import.meta.url));
const tileDir = path.join(here, 'tiles');
mkdirSync(tileDir, { recursive: true });

/** ElevationService for Node: tiles cached on disk, decoded without a canvas */
class NodeElevationService extends ElevationService {
    active = 0;
    waiting = [];

    async fetchTileWithRetry(url) {
        const file = path.join(tileDir, url.split('/').slice(-3).join('-'));
        if (!existsSync(file)) {
            while (this.active >= 16) await new Promise(resolve => this.waiting.push(resolve));
            this.active++;
            try {
                const blob = await super.fetchTileWithRetry(url);
                writeFileSync(file, Buffer.from(await blob.arrayBuffer()));
            } finally {
                this.active--;
                this.waiting.shift()?.();
            }
        }
        return readFileSync(file);
    }

    async loadImageData(png) {
        return PNG.sync.read(png);
    }
}

function createWorker() {
    let handler;
    const self = { postMessage: null, addEventListener: (type, listener) => { handler = listener; } };
    new Script(readFileSync(path.join(here, '../js/workers/flood-worker.js'), 'utf8')).runInContext(createContext({ self }));
    return (data) => {
        const posted = [];
        self.postMessage = (message) => posted.push(message);
        handler({ data });
        return posted.at(-1);
    };
}

/** Same sequence as InundatorApp.computeInundation and handleDEMExpansionRequest */
async function computeLake(coordinates) {
    const damLine = turf.lineString(coordinates);
    const elevation = new NodeElevationService();
    const worker = createWorker();
    const config = { ...CONFIG.flood, safetyMargin: CONFIG.dam.floodSafetyMarginM, noDataValue: CONFIG.dem.noDataValue };

    let bufferKm = CONFIG.dem.bufferKm;
    let bounds = DamGeometry.calculateDEMBounds(damLine, bufferKm);
    let origin = null;
    let resumeState;

    for (;;) {
        const demData = await elevation.fetchDEMData(bounds, null, origin);
        origin ??= demData.tileBounds;

        const result = worker({ demData, damCells: DamGeometry.getDamCells(damLine, demData), config, resumeState });
        if (result.error) throw new Error(result.error);
        if (!result.needMoreDEM) return { ...result, demData };

        const expansionKm = Math.min(bufferKm, 30);
        bounds = DamGeometry.expandBounds(bounds, result.edges, expansionKm);
        bufferKm += expansionKm;
        resumeState = result.resumeState;
    }
}

const requested = process.argv.slice(2);
const names = requested.length ? requested : Object.keys(RESERVOIRS);
const print = console.log;
console.log = () => {}; // The app's modules are chatty
const { warn } = console;
console.warn = (...args) => { if (!/IndexedDB/.test(args[0])) warn(...args); }; // Absent from Node, and not needed

for (const name of names) {
    const { line, volumeMm3, areaKm2 } = RESERVOIRS[name];
    const { flooded, demData, maxWaterLevel } = await computeLake(line);

    let area = 0;
    let volume = 0;
    for (const cell of flooded) {
        const cellArea = DamGeometry.getCellArea(demData, Math.floor(cell / demData.width));
        area += cellArea;
        volume += cellArea * (maxWaterLevel - demData.data[cell]);
    }

    const compare = (label, computed, published, unit) => {
        if (published === null) return `${label} ${computed.toFixed(0)} ${unit}`;
        const error = computed / published - 1;
        if (Math.abs(error) > TOLERANCE) process.exitCode = 1;
        return `${label} ${computed.toFixed(0)} ${unit}, published ${published} (${error > 0 ? '+' : ''}${(error * 100).toFixed(0)} %)`;
    };
    print(`${name}: ${compare('volume', volume / 1e6, volumeMm3, 'million m³')}; ${compare('area', area / 1e6, areaKm2, 'km²')}`);
}
