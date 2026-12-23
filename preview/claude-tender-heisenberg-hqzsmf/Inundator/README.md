# Inundator

Interactive reservoir inundation simulation visualization tool. Draw a dam on a map and simulate the resulting reservoir using Digital Elevation Model (DEM) data.

The whole Tarentaise valley flooded in five minutes ? Sure !

Try it - it is live at https://liotier.github.io/Geogizmos/Inundator !

![screenshot](Screenshot_2025-11-20_Inundator_Interactive_Reservoir_Inundation_Simulator.png)

## Features

- **Interactive Dam Drawing**: Click two points on the map to define a dam line
- **Automatic Crest Elevation**: The flood algorithm derives the dam crest from DEM terrain at the dam's endpoints, then floods to crest minus a configurable freeboard (1m by default)
- **Physics-Based Flooding**: Simulates water accumulation following natural topography
- **Dynamic DEM Expansion**: Automatically expands terrain data for massive valley lakes (up to 100km radius)
- **Real-time Visualization**: See the reservoir extent on the map with semi-transparent water overlay
- **Reservoir Statistics**: Surface area, volume, depth metrics, dam height and length
- **Multiple Basemaps**: OpenTopoMap (with contour lines), OpenStreetMap, or satellite imagery
- **Export Options**: Save results as PNG images or GeoJSON files
- **Location Search**: Built-in geocoding to find valleys and dam sites worldwide

## Architecture

The application uses a modular ES6 architecture:

```
Inundator/
├── index.html              # Main HTML page
├── css/
│   └── styles.css          # Application styles
└── js/
    ├── config.js           # Configuration parameters
    ├── app.js              # Main application controller
    ├── core/               # Core functionality modules
    │   ├── elevation-service.js    # DEM tile fetching
    │   ├── dam-geometry.js         # Dam line operations
    │   ├── polygon-generator.js    # Flood polygon creation
    │   └── statistics.js           # Metrics calculation
    ├── ui/                 # User interface modules
    │   ├── map-manager.js          # MapLibre GL map handling
    │   └── visualization.js        # Map layer rendering
    └── workers/
        └── flood-worker.js         # Flood algorithm (Web Worker)
```

## How It Works

### Functional Overview

When you draw a dam line across a valley, Inundator simulates the reservoir that would form behind it:

1. **Dam Crest Calculation**: The dam crest elevation is the higher of the two DEM terrain elevations at the dam line's endpoints (the lower end is assumed to be extended up to this level by the dam structure)
2. **Dam Extension**: Extends the dam line from its lower endpoint until it hits terrain higher than the crest, preventing water leakage around the sides. The height and length shown include this extension, and a warning appears when it crosses ground much lower than the line you drew: the lake then needs a far larger dam
3. **Flood Simulation**: Simulates water filling to a level 1 meter below the dam crest (safety freeboard), spreading across all terrain below this elevation
4. **Upstream Selection**: Distinguishes between the confined upstream reservoir (what you want) and the potentially unbounded downstream river (which would run to the ocean), because only the latter runs down below the foot of the dam
5. **Polygon Generation**: Converts the flooded grid cells into a smooth polygon using marching squares algorithm
6. **Statistics Calculation**: Computes surface area, volume, maximum depth, and other metrics

The result is a realistic reservoir boundary that follows natural topography.

### Technical Algorithm

The flood algorithm runs in a Web Worker (separate thread) to keep the UI responsive:

**Phase 1: Initialization**

1. **Dam Geometry**:
   - Extends the user-drawn dam line to valley walls (cells above water level)
   - Creates a barrier set representing the dam structure
   - Records the foot of the dam: the lowest ground under it, extension included

2. **Seed Finding**:
   - Takes the lowest cell against the dam on each side of the line, provided it lies below water level (dam crest - 1m safety margin)
   - The middle of the line would be a poor choice: it may stand on a knoll, or in a river running along the line

3. **Partitioning Setup**:
   - Calculates dam vector from first to last endpoint
   - Uses the sign of the cross product to put each seed on the left or right side of the dam
   - From then on, each flooded cell inherits the side of the cell it was reached from

**Phase 2: Flood Fill**

Uses simple breadth-first search (BFS) with a FIFO queue:

```
visited = array marking cells as: 0=unvisited, 1=left side, 2=right side, 3=barrier
queue = simple FIFO queue starting with the two seed cells
maxWaterLevel = damCrestElevation - 1.0  // Safety freeboard

while queue not empty and iterations < limit:
    cell = queue.shift()
    if cell is on the downstream side: skip it

    for each neighbor of cell:
        if neighbor elevation < maxWaterLevel:
            if visited from the other side: abort, water flows around the dam
            if not visited: mark with the side of cell, add to queue

    if one side has flooded 200 cells more than 10 m below the foot of the dam:
        that side is downstream (see below)

    every 5k iterations:
        check if approaching DEM edge → request expansion if needed
        check growth → detect stagnation (see below)

    every 50k iterations:
        check area, downstream excluded → abort if exceeds 1000 km² safety limit
```

**Phase 3: Telling Upstream From Downstream**

Water held by a dam cannot stand on ground lower than the foot of that dam, whereas the river below it soon does:

- **Downstream side**: The first side to flood 200 cells lying more than 10 m below the foot of the dam. It is no longer followed, which spares most of the computation and of the terrain downloads
- **Leak**: If the retained side then floods more than 2 km² of such ground, it has found a way down too, over a saddle for example, and the computation stops with an explanation. The threshold is generous because an open-pit mine or a karst depression may legitimately lie upstream
- **Fallback**: In a valley too flat for either side to go down 10 m, the side that stays without any growth for 3 consecutive checks while the other keeps growing is taken as the reservoir

**Phase 4: Final Selection**

If neither test concluded (both sides confined):

- **V-shaped valley detection**: If size ratio < 4x, both sides are legitimate upstream - keep both
- **One-sided valley**: If one side is 4x+ larger, select smaller as upstream, reject larger as downstream

**Phase 5: Polygon Generation**

- Creates binary grid (1 = flooded, 0 = dry)
- Applies D3 marching squares algorithm to generate contour at threshold 0.5
- Converts grid coordinates back to geographic coordinates (lat/lon)
- Returns GeoJSON polygon feature

### DEM Expansion

When flooding approaches the edge of loaded terrain data:

1. **Edge Detection**: Checks if any flooded cells, downstream side excluded, are within 500 cells of the grid boundary (about 7 km at 45° latitude)
2. **State Preservation**: Serializes dam geometry, queue, flooded cells and counters. The worker keeps nothing between jobs
3. **Expansion Request**: Requests terrain in the directions concerned only, by 10 km, then 20 km, then 30 km at a time
4. **Tile Fetching**: Fetches additional DEM tiles in parallel (the browser limits concurrent requests)
5. **State Restoration**: Remaps all saved cells to new larger grid using coordinate math
6. **Resume**: Continues flood fill from exact point where it left off

The algorithm can expand multiple times, supporting reservoirs up to 100km radius.

### Correctness Guarantees

The algorithm correctly handles:

- **Complex topography**: Islands, peninsulas, multiple arms
- **Natural barriers**: Ridges, hills, saddles within the flood zone
- **V-shaped valleys**: Detects when both sides are legitimate upstream
- **Curved valleys**: Sides follow the water, not the geometry of the dam line
- **Massive lakes**: Safety limit (1000 km²) prevents runaway computation
- **Edge cases**: DEM expansion preserves exact state across grid size changes

## Design Decisions

### Why Simple BFS Instead of Priority Queue?

Early versions used a min-heap priority queue (Dijkstra-like algorithm) to flood lowest elevations first. This was replaced with simple breadth-first search (BFS) using a FIFO queue for several reasons:

**Advantages of BFS**:
- **Simpler**: O(1) queue operations vs O(log n) for heap
- **Faster**: No sorting overhead - just add to end, remove from front
- **Sufficient**: With fixed water level, elevation order doesn't matter for correctness
- **Predictable**: Both sides grow layer by layer, at the same pace

**Why priority queue wasn't needed**:
- Water level is fixed at (dam crest - 1m), not gradually rising
- All cells below this level will flood regardless of order
- We only care about spatial extent, not filling sequence

### Why Fixed Water Level?

The algorithm uses a constant water level (dam crest - 1m) rather than simulating gradual filling:

**Advantages**:
- **Simplicity**: No need to track rising water or time steps
- **Speed**: Flood all reachable cells in one pass
- **Sufficient for planning**: Users want to know maximum extent at full capacity
- **Conservative**: 1m freeboard provides safety margin for wave action

**Limitation**: Cannot simulate intermediate fill levels or filling dynamics. The tool shows maximum capacity only.

### Why Look Below the Foot of the Dam?

Without upstream/downstream detection, the algorithm would flood until hitting the ocean (millions of cells).

Until December 2026, it waited for one side to stop growing. That is sound, but slow: the downstream side has to be flooded for as long as the reservoir keeps growing. On the Tigris, the water below the Ilısu dam alone exhausted the 1000 km² limit before the 313 km² reservoir was complete.

The foot of the dam gives an earlier and firmer answer. Compared on 79 random dams in the Écrins massif, both methods find exactly the same lakes, about four times faster with the newer one.

### Why V-Shaped Valley Detection?

In some valleys, both sides of the dam are legitimate upstream (valley forks into two arms):

**Detection**: If the size ratio between larger and smaller side < 4x, consider both sides upstream

**Rationale**:
- True downstream runaway would be orders of magnitude larger (10x-100x+)
- 4x threshold allows for realistic asymmetry in valley arms
- Conservative: Better to include both arms than incorrectly reject one

**Example**: Dam across valley that splits into two tributary canyons. Both arms should be included in reservoir, even if one is somewhat larger.

**Implementation**: When neither side is identified as downstream and both sides are similar in size, combine them: `flooded = new Set([...leftSide, ...rightSide])`

### Why Revert Boundary-Only Polygon Optimization?

An earlier optimization (commit 631e4ca) attempted to process only boundary cells for polygon generation (100x speedup):

**Why it was removed**:
1. **Reliability over performance**: Multiple test failures with "0 boundary cells"
2. **Inherent complexity**: Boundary cells accumulated during flood fill were biased toward recently growing areas
3. **Stagnation conflict**: When stagnation detection selected non-growing side (e.g., left) as upstream, boundary cells from growing side (right) had no overlap
4. **Multiple failed fixes**: Three attempts to fix (filtering, recalculation) added complexity without guaranteeing reliability
5. **Maintenance burden**: Future changes to flood algorithm could easily break boundary tracking

**Current approach**: Process all flooded cells for polygon generation using marching squares. Slower but reliable and correct.

**Performance impact**: For typical reservoirs (50k-500k cells), polygon generation completes in 1-3 seconds. The reliability gain justifies the performance cost.

### Why 1000 km² Area Safety Limit?

The algorithm aborts if the lake, downstream side excluded, exceeds 1000 km²:

**Purpose**: Prevent runaway computation from user error (dam placed in wrong location)

**Examples that would trigger this**:
- Dam placed on major river with flat floodplain
- Very flat terrain where neither side can be identified as downstream

**User experience**: Clear error message explains the limit and suggests solutions:
1. Place both ends of the dam lower on the slopes (the water level follows the higher end)
2. Place dam in narrower section of valley
3. If genuinely modeling a massive reservoir, increase limit in config.js

**Why 1000 km²**: Generous limit that accommodates very large valley reservoirs while still preventing pathological cases. For reference, Lake Mead is ~640 km² at full capacity.

**Configurable**: Can be adjusted in `config.js` (`maxReservoirAreaKm2`) for specialized use cases

### Why Web Worker Architecture?

Flood computation runs in a separate Web Worker thread:

**Advantages**:
- **Responsive UI**: User can pan/zoom map during computation
- **Non-blocking**: Browser doesn't freeze on million-cell floods
- **Progress updates**: Can show real-time status without blocking UI

**Trade-offs**:
- **Message passing overhead**: Must serialize data to send between threads
- **Debugging complexity**: Worker logs separate from main thread
- **No shared state**: Worker can't directly access DOM or map instance

**Verdict**: Overhead is negligible compared to computation time, and responsive UI is essential for user experience.

## Configuration

All tunable parameters are in `js/config.js`, and are sent to the flood
Web Worker with every job so both threads always agree on the same numbers:

- **DEM Settings**: Initial buffer (10km), maximum buffer (100km), zoom levels, tile limits
- **Flood Algorithm**: Iteration limit (20M), area safety limit (1000 km²), edge proximity threshold, stagnation-check interval, thresholds that identify the downstream side
- **Dam Parameters**: Flood freeboard below the computed dam crest (1m), sampling intervals
- **Visualization**: Colors, opacity, simplification tolerance
- **Map Settings**: Default location, basemaps, zoom limits

## Usage

### Basic Workflow

1. **Search Location**: Enter a valley or dam site name in the location search box
2. **Draw Dam**: Click "Draw dam line" and place two points across the valley
3. **Compute**: Click "Compute inundation" to run the flood simulation
4. **Explore**: Use the basemap selector to view with different backgrounds (topographic contours, satellite, etc.)
5. **Export**: Save the result as PNG image or GeoJSON file

The application automatically:
- Sets the crest at the elevation of the dam's higher end, and fills to 1 m below it
- Extends dam to valley walls to prevent leakage
- Expands terrain data if lake approaches initial boundary
- Selects upstream reservoir (excluding downstream areas)

### Interaction

- **Pan**: Click and drag the map
- **Zoom**: Mouse wheel or pinch gesture
- **Draw**: Click two points to define dam endpoints
- **Clear**: Remove existing dam to start over
- **Basemap**: Switch between topographic, standard, or satellite views

## Development

### Running Locally

The application uses ES6 modules. While modern browsers can load modules from `file://` URLs, using a local web server is recommended for full functionality:

```bash
# Python 3
python -m http.server 8000

# Node.js (http-server)
npx http-server

# PHP
php -S localhost:8000
```

Then open http://localhost:8000/Inundator/

Alternatively, you can open `index.html` directly in a modern browser - ES6 modules should work, though some features may behave differently.

### Deployment

The application automatically deploys to GitHub Pages when changes are pushed to the `main` branch. See `.github/workflows/deploy-production.yml` for the deployment configuration.

### Testing

`npm test`, from the root of the repository, runs the unit tests of both applications.

`npm run validate:inundator` compares the algorithm with four real reservoirs, on real terrain. It isn't part of the tests because it downloads a few hundred MB of tiles. The terrain data was recorded before these dams were built, so the valleys are empty. Results in December 2026:

| Reservoir | Volume, computed | Volume, published | Area, computed | Area, published |
|---|---|---|---|---|
| [Deriner](https://www.power-technology.com/projects/deriner-dam-and-hydroelectric-power-plant-hepp/), Turkey | 1702 million m³ | 1969 million m³ | 24 km² | 26.4 km² |
| [Gibe III](https://en.wikipedia.org/wiki/Gilgel_Gibe_III_Dam), Ethiopia | 13 837 million m³ | 14 700 million m³ | 201 km² | 210 km² |
| [Ilısu](https://en.wikipedia.org/wiki/Il%C4%B1su_Dam), Turkey | 10 067 million m³ | 10 410 million m³ | 299 km² | 313 km² |
| [Tekezé](https://en.wikipedia.org/wiki/Tekez%C3%A9_Dam), Ethiopia | 7767 million m³ | 9300 million m³ | 148 km² | not comparable |

Volumes fall 3 to 16 % short, areas 4 to 9 %.

### Debugging

Open browser console (F12) to see detailed algorithm output:
- DEM fetch progress and dimensions
- Crest elevation calculation
- Seed cell identification
- Flooding progress (iterations, queue size, cells flooded)
- DEM expansion requests
- Which side is downstream, and why
- Final statistics

### Adding Features

The modular architecture makes it easy to extend:

- **New DEM Sources**: Modify `ElevationService` class in `core/elevation-service.js`
- **Algorithm Improvements**: Enhance `flood-worker.js` (runs in separate thread)
- **Visualization Styles**: Extend `Visualization` class in `ui/visualization.js`
- **Additional Statistics**: Add calculations to `Statistics` class in `core/statistics.js`
- **UI Components**: Update `app.js` for new controls

## Performance

The current implementation prioritizes reliability and simplicity over raw speed:

**Architecture**:
- **Web Workers**: Computation runs in background thread (UI remains responsive)
- **Simple BFS Queue**: O(1) queue operations - just push/shift on array
- **Running counters**: Left/right side cell counts maintained incrementally during flood fill, avoiding full array scans
- **Downstream pruning**: Water below the dam is abandoned as soon as it is identified
- **Stateful DEM Expansion**: Preserves flood state across terrain expansions (no restart)
- **Parallel Tile Fetching**: Elevation tiles fetched concurrently with `Promise.all`
- **Bitwise zoom math**: `1 << zoom` instead of `Math.pow(2, zoom)` for tile coordinate calculations
- **DOM element caching**: Frequently updated status elements cached as instance properties
- **Progressive Loading**: DEM tiles fetched only as needed
- **Dynamic Expansion**: Starts with 10km radius, expands to 100km on demand
- **Optimized Progress Updates**: Every 50k iterations to minimize overhead

**Typical computation times** (zoom 13, ~30m resolution):
- Small reservoir (~1 km², ~5-10k cells): < 1 second
- Medium reservoir (~10 km², ~50-100k cells): 1-3 seconds
- Large reservoir (~100 km², ~500k-1M cells): 5-15 seconds
- Very large valley lake (~500 km², ~2M cells): 15-60 seconds with multiple expansions
- Massive reservoir (approaching 1000 km² limit): 30-120 seconds with multiple expansions

**Performance characteristics**:
- Flood fill is O(n) where n = number of flooded cells
- Queue operations are O(1) per cell
- Stagnation detection is O(1) every 5k iterations
- Polygon generation is O(n) using marching squares
- DEM expansion remapping is O(n) where n = flooded cells at expansion time

**Performance vs reliability trade-off**:
- Earlier versions used priority queue (min-heap) for O(log n) operations but added complexity
- Earlier versions used boundary-only polygon generation (100x speedup) but had reliability issues
- Current approach: simpler algorithms, slightly slower, but guaranteed correctness
- For typical use (reservoirs < 100 km²), computation completes in seconds anyway

## Dependencies

- **MapLibre GL JS**: Map rendering (v5.24.0)
- **Turf.js**: Geospatial operations (v7.3.5)
- **D3 Arrays & Contours**: Marching squares algorithm for polygon generation (v3.2.4 / v4.0.2)

All dependencies are loaded from jsDelivr CDN, pinned to exact versions with
Subresource Integrity hashes in `index.html`.

## Data Sources

- **Base Maps**:
  - OpenTopoMap (topographic with contour lines)
  - OpenStreetMap (standard map)
  - Esri World Imagery (satellite)
- **Elevation Data**: AWS Terrain Tiles in Terrarium format (~30m resolution)
- **Geocoding**: Nominatim (OpenStreetMap)

## Capabilities

- **Maximum Reservoir Area**: 1000 km² (safety limit, configurable in config.js)
- **Maximum Flooded Cells**: Up to 20 million iterations (configurable)
- **DEM Coverage**: 10km initial radius, auto-expands to 100km if needed
- **DEM Grid Size**: Up to 100 million cells (10,000×10,000 at maximum expansion)
- **Tile Capacity**: Up to 40×40 tiles (1,600 tiles) per computation
- **Expansion Strategy**: Adds 10, 20, then 30 km at a time, only towards the edges that water approaches

## Known Limitations

- **DEM Resolution**: ~30m (depends on zoom level and latitude)
- **Simplified Hydraulics**: Static water level, no flow dynamics or wave action
- **No Temporal Variation**: Single snapshot, not time-series
- **Edge Cases**: Very narrow gorges or highly complex multi-basin topography may require parameter tuning
- **Tile Server Load**: Very large expansions (>80km) may take time to fetch all tiles

## Support

For issues or questions:

1. Check the configuration parameters in `js/config.js`
2. Open browser console (F12) to see detailed debug output
3. Review worker messages for algorithm insights
4. File an issue on GitHub with:
   - Location name and coordinates
   - Dam line coordinates
   - Console output (especially worker messages)
   - Screenshot if applicable
   - Expected vs actual behavior

## License

This project is released into the public domain under the [Unlicense](https://unlicense.org/).
