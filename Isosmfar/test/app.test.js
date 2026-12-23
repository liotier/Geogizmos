/**
 * Regression tests for pure logic in Isosmfar's app.js.
 *
 * app.js is a classic (non-module) script that runs browser-dependent code
 * at load time (checks navigator/window/document), so it's loaded here with
 * node:vm into a sandbox stubbing just enough of those globals to let the
 * script finish loading. A line is appended to the source that copies the
 * script's top-level `const`/`class` bindings (which don't attach to the vm
 * context's global object the way `function` declarations do) onto
 * `globalThis.__exports`, making them reachable from the test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, Script } from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appSource = readFileSync(path.join(__dirname, '../app.js'), 'utf8');

// Plain objects/arrays returned from the vm sandbox belong to a different
// realm (different Object.prototype), which trips up assert.deepEqual's
// reference-equality-of-prototype check even when the data is identical.
// Compare structurally via JSON instead.
function assertStructurallyEqual(actual, expected, message) {
    assert.equal(JSON.stringify(actual), JSON.stringify(expected), message);
}

// An app without its constructor, which would need a real browser
function createApp(properties = {}, globals = {}) {
    const { IsosmfarApp, ...exports } = loadApp(globals);
    return { app: Object.assign(Object.create(IsosmfarApp.prototype), properties), ...exports };
}

function loadApp(globals = {}) {
    const sandbox = {
        navigator: { userAgent: 'node-test', maxTouchPoints: 0 },
        window: { innerWidth: 1920 },
        document: {
            readyState: 'complete',
            addEventListener: () => {},
            getElementById: () => null,
            createElement: () => ({
                style: {}, classList: { add() {}, remove() {}, toggle() {} },
                addEventListener() {}, appendChild() {}, setAttribute() {}
            }),
            querySelectorAll: () => [],
            body: { insertBefore() {}, appendChild() {} }
        },
        location: { hash: '' },
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        console: { log: () => {}, warn: () => {}, error: () => {} },
        URLSearchParams,
        setTimeout: (callback) => Promise.resolve().then(callback), // Don't wait between retries
        ...globals
    };
    sandbox.globalThis = sandbox;
    const context = createContext(sandbox);
    new Script(
        appSource + '\nglobalThis.__exports = { urlState, IsosmfarApp, formatDistance };',
        { filename: 'app.js' }
    ).runInContext(context);
    return { sandbox, ...sandbox.__exports };
}

// --- processOverpassFilter -------------------------------------------------

test('processOverpassFilter wraps a bare key=value in brackets', () => {
    const { app } = createApp();
    const result = app.processOverpassFilter('amenity=hospital');
    assert.equal(result, '[amenity=hospital]');
});

test('processOverpassFilter handles "and"-joined and comma-joined conditions', () => {
    const { app } = createApp();
    assert.equal(
        app.processOverpassFilter('amenity=hospital and shop=supermarket'),
        '[amenity=hospital][shop=supermarket]'
    );
    assert.equal(
        app.processOverpassFilter('amenity=hospital, shop=supermarket'),
        '[amenity=hospital][shop=supermarket]'
    );
});

test('processOverpassFilter leaves an already-bracketed query untouched', () => {
    const { app } = createApp();
    assert.equal(
        app.processOverpassFilter('[amenity=hospital]'),
        '[amenity=hospital]'
    );
});

test('processOverpassFilter auto-quotes colon keys', () => {
    const { app } = createApp();
    assert.equal(
        app.processOverpassFilter('recycling:glass=yes'),
        '["recycling:glass"=yes]'
    );
});

test('processOverpassFilter splits conditions whatever the case and spacing', () => {
    const { app } = createApp();
    const expected = '[amenity=hospital][emergency=yes]';
    assert.equal(app.processOverpassFilter('amenity=hospital AND emergency=yes'), expected);
    assert.equal(app.processOverpassFilter('amenity=hospital,emergency=yes'), expected);
    assert.equal(app.processOverpassFilter('amenity=hospital , emergency=yes'), expected);
    assert.equal(app.processOverpassFilter('amenity=hospital and !emergency'), '[amenity=hospital][!emergency]');
});

test('processOverpassFilter quotes what Overpass would not accept bare', () => {
    const { app } = createApp();
    assert.equal(app.processOverpassFilter('name=Saint Denis'), '[name="Saint Denis"]');
    assert.equal(app.processOverpassFilter('name="Saint Denis"'), '[name="Saint Denis"]');
    assert.equal(app.processOverpassFilter('name="Rock and Roll"'), '[name="Rock and Roll"]');
    assert.equal(app.processOverpassFilter('opening_hours=24/7'), '[opening_hours="24/7"]');
    assert.equal(app.processOverpassFilter('opening_hours=08:00-12:00,14:00-18:00'), '[opening_hours="08:00-12:00,14:00-18:00"]');
    assert.equal(app.processOverpassFilter('amenity~school|college'), '[amenity~"school|college"]');
    assert.equal(app.processOverpassFilter('name~saint,i'), '[name~saint,i]');
    assert.equal(app.processOverpassFilter('ref!=A 1'), '[ref!="A 1"]');
    assert.equal(app.processOverpassFilter('addr:street=Rue "X"'), '["addr:street"="Rue \\"X\\""]');
});

test('processOverpassFilter only touches unquoted colon keys within brackets', () => {
    const { app } = createApp();
    assert.equal(
        app.processOverpassFilter('[amenity=recycling]["recycling:glass"=yes][recycling:paper=yes]'),
        '[amenity=recycling]["recycling:glass"=yes]["recycling:paper"=yes]'
    );
});

test('processOverpassFilter leaves conditions it does not understand for Overpass to explain', () => {
    const { app } = createApp();
    assert.equal(app.processOverpassFilter('name "Saint Denis"'), '[name "Saint Denis"]');
    assert.equal(app.processOverpassFilter('=hospital'), '[=hospital]');
});

test('processOverpassFilter stays fast on hostile filters, which can come from a link', () => {
    const { app } = createApp();
    const start = Date.now();
    for (const filter of [
        'a' + ' '.repeat(50000) + 'b', '[' + 'a:'.repeat(25000) + ']', 'a=' + ', '.repeat(25000) + 'x', 'a~' + ',  '.repeat(20000) + 'x'
    ]) app.processOverpassFilter(filter);
    assert.ok(Date.now() - start < 1000);
});

// --- extractCurrentTag -------------------------------------------------

test('extractCurrentTag identifies a key with no value yet', () => {
    const { app } = createApp();
    const result = app.extractCurrentTag('amenity', 7);
    assert.equal(result.key, 'amenity');
    assert.equal(result.value, null);
    assert.equal(result.isValue, false);
});

test('extractCurrentTag identifies a key=value pair with cursor in the value', () => {
    const { app } = createApp();
    const result = app.extractCurrentTag('amenity=hosp', 12);
    assert.equal(result.key, 'amenity');
    assert.equal(result.value, 'hosp');
    assert.equal(result.isValue, true);
});

// --- determineAreaSelector (P1.4) -------------------------------------------------

test('determineAreaSelector uses the relation area-id formula for relations', () => {
    const { app } = createApp();
    const result = app.determineAreaSelector({ osm_type: 'relation', osm_id: '12345' });
    assertStructurallyEqual(result, { type: 'area', areaId: 3600012345 });
});

test('determineAreaSelector uses the way area-id formula for ways', () => {
    const { app } = createApp();
    const result = app.determineAreaSelector({ osm_type: 'way', osm_id: '999' });
    assertStructurallyEqual(result, { type: 'area', areaId: 2400000999 });
});

test('determineAreaSelector falls back to a bbox query for nodes', () => {
    const { app } = createApp();
    const result = app.determineAreaSelector({
        osm_type: 'node', osm_id: '1', boundingbox: ['1.0', '2.0', '3.0', '4.0']
    });
    assertStructurallyEqual(result, { type: 'bbox', bbox: [1, 3, 2, 4] });
});

test('determineAreaSelector falls back to a bbox query for ways that are no areas', () => {
    const { app } = createApp();
    const result = app.determineAreaSelector({
        osm_type: 'way', osm_id: '1', boundingbox: ['1.0', '2.0', '3.0', '4.0'], geojson: { type: 'LineString' }
    });
    assertStructurallyEqual(result, { type: 'bbox', bbox: [1, 3, 2, 4] });
});

// --- Area identity -------------------------------------------------

const PARIS_FRANCE = {
    osm_type: 'relation', osm_id: 7444, display_name: 'Paris, Île-de-France, France',
    boundingbox: ['48.81', '48.91', '2.22', '2.47']
};
const PARIS_TEXAS = {
    osm_type: 'relation', osm_id: 115357, display_name: 'Paris, Lamar County, Texas, United States',
    boundingbox: ['33.62', '33.74', '-95.63', '-95.44']
};

// Finds Paris (France) by name, and Paris (Texas) by identifier
function mockNominatim() {
    const urls = [];
    const fetch = async (url) => {
        urls.push(url);
        const areas = url.includes('/lookup?') ? (url.includes('R115357') ? [PARIS_TEXAS] : []) : [PARIS_FRANCE];
        return { ok: true, json: async () => areas };
    };
    return { urls, fetch };
}

test('resolveArea finds the area of a shared link by its identifier, not by its name', async () => {
    const { fetch } = mockNominatim();
    const fitted = [];
    const { app } = createApp({
        selectedArea: null, sharedArea: { id: 'R115357', text: 'Paris' }, initialMapCenter: [-95.5, 33.6],
        fitArea: area => fitted.push(area)
    }, { fetch });

    await app.resolveArea('Paris');
    assert.equal(app.selectedArea, PARIS_TEXAS);
    assert.equal(app.getAreaId('Paris'), 'R115357');
    assert.equal(fitted.length, 0, 'the link has its own map position');
});

test('resolveArea searches by name for older links, deleted objects and other names', async () => {
    for (const [id, text] of [[null, 'Paris'], ['R1', 'Paris'], ['R115357', 'Paname']]) {
        const { fetch } = mockNominatim();
        const { app } = createApp({ selectedArea: null, sharedArea: { id, text }, fitArea: () => {} }, { fetch });
        await app.resolveArea('Paris');
        assert.equal(app.selectedArea, PARIS_FRANCE, `${id} ${text}`);
    }
});

test('resolveArea only reuses the selected area for the exact same text', async () => {
    const { fetch, urls } = mockNominatim();
    const fitted = [];
    const { app } = createApp({
        selectedArea: PARIS_TEXAS, selectedAreaText: 'Paris', sharedArea: null, fitArea: area => fitted.push(area)
    }, { fetch });

    await app.resolveArea('Paris');
    assert.equal(app.selectedArea, PARIS_TEXAS);
    assert.equal(urls.length, 0);

    // Part of the display name of the selected area
    await app.resolveArea('Paris, L');
    assert.equal(app.selectedArea, PARIS_FRANCE);
    assert.equal(fitted.length, 1, 'the map moves to an area that was typed');
});

// --- Overpass results -------------------------------------------------

const COMPLETE_CSV = '@id\t@lat\t@lon\t@count\n1\t10.5\t20.5\t\n0\t\t\t1\n';
const EMPTY_CSV = '@id\t@lat\t@lon\t@count\n0\t\t\t0\n';
const TRUNCATED_CSV = '@id\t@lat\t@lon\t@count\n1\t10.5\t20.5\t\n';
const errorPage = message => `<html><body>\n<p>The data included in this document...</p>
<p><strong style="color:#FF0000">Error</strong>: ${message} </p>\n</body></html>`;

async function runQuery(responses) {
    const calls = [], stored = [];
    const cache = { get: async () => null, set: async (key, data) => stored.push(data) };
    const fetch = async (url, options) => {
        const { status = 200, body } = responses[Math.min(calls.length, responses.length - 1)];
        calls.push(decodeURIComponent(options.body));
        return { ok: status === 200, status, statusText: '', text: async () => body };
    };
    const { app } = createApp({ cache }, { fetch });
    const outcome = await app.queryOSMFeatures('[amenity=hospital]', { type: 'area', areaId: 3600000001 })
        .catch(error => error.message);
    return { outcome, calls, stored };
}

test('queryOSMFeatures asks for a final count and caches complete results', async () => {
    const { outcome, calls, stored } = await runQuery([{ body: COMPLETE_CSV }]);
    assertStructurallyEqual(outcome, [{ lat: 10.5, lon: 20.5 }]);
    assert.match(calls[0], /::count[^]*out center;\s*out count;/);
    assert.equal(stored.length, 1);
});

test('queryOSMFeatures retries when an error page comes with a success status', async () => {
    const { outcome, calls, stored } = await runQuery([
        { body: errorPage('runtime error: Query run out of memory') }, { body: COMPLETE_CSV }
    ]);
    assertStructurallyEqual(outcome, [{ lat: 10.5, lon: 20.5 }]);
    assert.equal(calls.length, 2);
    assert.equal(stored.length, 1);
});

test('queryOSMFeatures reports persistent failures, and does not cache them', async () => {
    const { outcome, stored } = await runQuery([{ body: errorPage('runtime error: Query timed out') }]);
    assert.match(outcome, /Query timed out/);
    assert.equal(stored.length, 0);
});

test('queryOSMFeatures refuses results cut short', async () => {
    const { outcome, calls, stored } = await runQuery([{ body: TRUNCATED_CSV }]);
    assert.match(outcome, /ran out of time or memory/);
    assert.equal(calls.length, 1, 'the same query would fail again');
    assert.equal(stored.length, 0);
});

test('queryOSMFeatures explains rejected queries without retrying', async () => {
    const { outcome, calls } = await runQuery([
        { status: 400, body: errorPage("line 1: parse error: ']' expected - &#039;Denis&#039; found.") }
    ]);
    assert.match(outcome, /parse error: ']' expected - 'Denis' found\./);
    assert.equal(calls.length, 1);
});

test('queryOSMFeatures accepts the absence of results, without caching it', async () => {
    const { outcome, stored } = await runQuery([{ body: EMPTY_CSV }]);
    assertStructurallyEqual(outcome, []);
    assert.equal(stored.length, 0);
});

// --- Radius -------------------------------------------------

test('the radius slider keeps a usable range for small areas', () => {
    const { app, formatDistance } = createApp();
    assert.equal(app.computeMaxDistanceLimit(71740), 134); // Sierra Leone
    assert.equal(app.computeMaxDistanceLimit(105), 5.1); // Paris
    assert.equal(app.computeMaxDistanceLimit(0.082), 0.14); // Parc Monceau
    assert.equal(app.computeMaxDistanceLimit(0.000001), 0.05);

    assert.equal(formatDistance(134), '134 km');
    assert.equal(formatDistance(5.1), '5.1 km');
    assert.equal(formatDistance(5), '5 km');
    assert.equal(formatDistance(0.14), '140 m');
});

// --- State from the URL -------------------------------------------------

test('sanitizeState replaces unknown choices and out-of-range values', () => {
    const { app } = createApp({
        colorPalettes: { blue: [], viridis: [] },
        visualizationMode: 'foo', currentPalette: 'constructor', currentBasemap: 'bar',
        transparency: 7, idwPower: -3, heatBandwidth: 0.5, voronoiCoalesceKm: 1000
    });
    app.sanitizeState();
    assert.equal(app.visualizationMode, 'distance');
    assert.equal(app.currentPalette, 'blue');
    assert.equal(app.currentBasemap, 'standard');
    assert.equal(app.transparency, 1);
    assert.equal(app.idwPower, 1);
    assert.equal(app.heatBandwidth, 0.5);
    assert.equal(app.voronoiCoalesceKm, 20);
});

// --- parseCSV -------------------------------------------------

test('parseCSV parses Overpass CSV output and deduplicates identical points', () => {
    const { app } = createApp();
    const csv = '@id\t@lat\t@lon\t@count\n1\t10.5\t20.5\t\n2\t10.5\t20.5\t\n3\t11.5\t21.5\t\n0\t\t\t3\n';
    const result = app.parseCSV(csv);
    assertStructurallyEqual(result, [{ lat: 10.5, lon: 20.5 }, { lat: 11.5, lon: 21.5 }]);
});

// --- formatCount -------------------------------------------------

test('formatCount abbreviates large numbers', () => {
    const { app } = createApp();
    assert.equal(app.formatCount(500), '500');
    assert.equal(app.formatCount(1500), '1.5K');
    assert.equal(app.formatCount(2500000), '2.5M');
});

// --- urlState (P1.7) -------------------------------------------------

test('urlState.decode only coerces known-numeric/boolean keys', () => {
    const { urlState, sandbox } = loadApp();
    sandbox.location.hash = '#transparency=0&voronoi=false&area=2000&mode=distance';
    const state = urlState.decode();
    assert.equal(state.transparency, 0);
    assert.equal(typeof state.transparency, 'number');
    assert.equal(state.voronoi, false);
    assert.equal(typeof state.voronoi, 'boolean');
    sandbox.location.hash = '#transparency=foo&radius=';
    assertStructurallyEqual(urlState.decode(), {});
    // "2000" looks numeric but `area` isn't a known-numeric key - must stay a string
    assert.equal(state.area, '2000');
    assert.equal(typeof state.area, 'string');
    assert.equal(state.mode, 'distance');
});

test('urlState.encode/decode round-trips falsy values (P1.7 regression)', () => {
    const { urlState, sandbox } = loadApp();
    const encoded = urlState.encode({ transparency: 0, voronoi: false, radius: 50 });
    sandbox.location.hash = '#' + encoded;
    const decoded = urlState.decode();
    assert.equal(decoded.transparency, 0);
    assert.equal(decoded.voronoi, false);
    assert.equal(decoded.radius, 50);
});
