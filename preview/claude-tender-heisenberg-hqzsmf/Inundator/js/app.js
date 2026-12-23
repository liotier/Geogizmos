/**
 * Inundator Application
 * Main controller that coordinates all modules
 */

import { CONFIG } from './config.js';
import { ElevationService } from './core/elevation-service.js';
import { DamGeometry } from './core/dam-geometry.js';
import { PolygonGenerator } from './core/polygon-generator.js';
import { Statistics } from './core/statistics.js';
import { MapManager } from './ui/map-manager.js';
import { Visualization } from './ui/visualization.js';
import { retryWithBackoff } from './utils/retry.js';


export class InundatorApp {
    // Services
    elevationService = new ElevationService();
    mapManager = new MapManager('map');
    visualization = null; // Created after map init

    // State
    isDrawingDam = false;
    damPoints = [];
    damLine = null;
    crestElevation = null;
    floodPolygon = null;
    demData = null;
    originTileBounds = null; // Track grid origin for negative indices
    currentMousePosition = null;
    resumeState = null; // Track flood state for continuation after DEM expansion

    // Worker
    floodWorker = null;
    jobId = 0; // Incremented whenever a computation starts or is abandoned
    isComputing = false;

    // UI state
    safetyMargin = CONFIG.dam.defaultSafetyMargin;
    maxWaterLevel = null; // Actual flood water-level elevation, reported by the worker
    damLevel = null; // Actual dam crest elevation used by the flood algorithm, reported by the worker
    searchTimeout = null;
    hideStatusTimeout = null;
    messageTimeout = null;
    currentBufferKm = CONFIG.dem.bufferKm; // Track current DEM buffer size
    currentBounds = null; // Track current DEM bounds [west, south, east, north]
    downstreamRejectionCount = 0; // Track consecutive downstream rejections

    // Cached DOM elements
    statusEl = null;
    statusTextEl = null;
    statusMessageEl = null;
    progressFillEl = null;
    messagesEl = null;

    constructor() {
        this.init();
    }

    init() {
        // Cache frequently accessed DOM elements
        this.statusEl = document.getElementById('status');
        this.statusTextEl = document.getElementById('status-text');
        this.statusMessageEl = document.getElementById('status-message');
        this.progressFillEl = document.getElementById('progress-fill');
        this.messagesEl = document.getElementById('messages');
        // Initialize map
        this.mapManager.init();
        const map = this.mapManager.getMap();

        // Initialize visualization
        this.visualization = new Visualization(map);

        // Set up map event handlers
        this.mapManager.onMapClick = (lngLat) => {
            if (this.isDrawingDam) {
                this.addDamPoint(lngLat);
            }
        };

        this.mapManager.onMapMouseMove = (lngLat) => {
            if (this.isDrawingDam && this.damPoints.length === 1) {
                this.currentMousePosition = [lngLat.lng, lngLat.lat];
                this.updateDrawingPreview();
            }
        };

        // Initialize worker
        this.initWorker();

        // Bind UI events
        this.bindEvents();
    }

    initWorker() {
        if (this.floodWorker) {
            this.floodWorker.terminate();
            this.floodWorker = null;
        }

        this.floodWorker = new Worker('js/workers/flood-worker.js');

        this.floodWorker.addEventListener('message', (e) => {
            if (e.data.error) {
                console.error('Worker error:', e.data.error);
                this.failComputation(e.data.error);
            } else if (e.data.debug) {
                console.log('%c[Worker] ' + e.data.debug, 'color: blue');
            } else if (e.data.progress !== undefined) {
                // Compose the worker's phase-relative flood progress (0-1) into
                // the second half of the overall bar; DEM fetch owns the first half.
                this.updateProgress(0.4 + e.data.progress * 0.55);
                if (e.data.status) {
                    this.showStatus(e.data.status);
                }
            } else if (e.data.needMoreDEM) {
                void this.handleDEMExpansionRequest(e.data); // Reports its own errors
            } else if (e.data.flooded) {
                this.onFloodFillComplete(e.data);
            }
        });

        this.floodWorker.addEventListener('error', (e) => {
            console.error('Flood worker error:', e.message, e);
            this.failComputation('Flood computation crashed: ' + e.message);
        });
    }

    bindEvents() {
        // Location search
        const locationInput = document.getElementById('location-search');
        locationInput.addEventListener('input', (e) => {
            clearTimeout(this.searchTimeout);
            const query = e.target.value.trim();

            if (query.length < 2) {
                this.hideLocationDropdown();
                return;
            }

            this.searchTimeout = setTimeout(() => {
                void this.searchLocation(query); // Reports its own errors
            }, CONFIG.geocoding.searchDebounce);
        });

        // Dam drawing
        document.getElementById('draw-dam-btn').addEventListener('click', () => {
            this.toggleDamDrawing();
        });

        document.getElementById('clear-dam-btn').addEventListener('click', () => {
            this.clearDam();
        });

        // Basemap
        document.getElementById('basemap-selector').addEventListener('change', (e) => {
            this.mapManager.switchBasemap(e.target.value);
        });

        // Actions
        document.getElementById('compute-btn').addEventListener('click', () => {
            void this.computeInundation(); // Reports its own errors
        });

        document.getElementById('export-png').addEventListener('click', () => {
            this.exportPNG();
        });

        document.getElementById('export-geojson').addEventListener('click', () => {
            this.exportGeoJSON();
        });

        // Close dropdowns on outside click
        document.addEventListener('click', (e) => {
            if (!e.target.closest('.location-input-container')) {
                this.hideLocationDropdown();
            }
        });

        // Mobile menu toggle
        this.initMobileMenu();
    }

    initMobileMenu() {
        const sidebar = document.getElementById('sidebar');

        // Create hamburger menu button
        const menuToggle = document.createElement('button');
        menuToggle.id = 'menu-toggle';
        menuToggle.innerHTML = '<span></span><span></span><span></span>';
        document.body.insertBefore(menuToggle, document.body.firstChild);

        // Create mobile backdrop
        const backdrop = document.createElement('div');
        backdrop.id = 'mobile-backdrop';
        document.body.appendChild(backdrop);

        // Toggle menu on hamburger click
        menuToggle.addEventListener('click', (e) => {
            e.stopPropagation();
            sidebar.classList.toggle('open');
            menuToggle.classList.toggle('active');
            backdrop.classList.toggle('active');
        });

        // Close menu on backdrop click
        backdrop.addEventListener('click', () => {
            sidebar.classList.remove('open');
            menuToggle.classList.remove('active');
            backdrop.classList.remove('active');
        });

        // Close menu when clicking inside sidebar (after interaction)
        sidebar.addEventListener('click', (e) => {
            // Only close if clicking a button or completing an action
            if (e.target.tagName === 'BUTTON' && window.innerWidth <= 600) {
                setTimeout(() => {
                    sidebar.classList.remove('open');
                    menuToggle.classList.remove('active');
                    backdrop.classList.remove('active');
                }, 300);
            }
        });
    }

    // Location search
    async searchLocation(query) {
        try {
            const results = await retryWithBackoff(async () => {
                const response = await fetch(
                    `${CONFIG.geocoding.nominatimUrl}?format=jsonv2&q=${encodeURIComponent(query)}&limit=${CONFIG.geocoding.searchLimit}`
                );

                if (!response.ok) {
                    throw new Error(`Nominatim API error: ${response.status} ${response.statusText}`);
                }

                return await response.json();
            });

            this.showLocationResults(results);
        } catch (error) {
            console.error('Location search error:', error);
            this.showMessage('Location search failed: ' + error.message, 'error');
        }
    }

    showLocationResults(results) {
        const dropdown = document.getElementById('location-results');
        dropdown.innerHTML = '';

        if (results.length === 0) {
            dropdown.innerHTML = '<div class="dropdown-item">No results found</div>';
        } else {
            results.forEach(result => {
                const item = document.createElement('div');
                item.className = 'dropdown-item';
                item.textContent = result.display_name;
                item.addEventListener('click', () => {
                    this.selectLocation(result);
                });
                dropdown.appendChild(item);
            });
        }

        dropdown.classList.add('active');
    }

    hideLocationDropdown() {
        document.getElementById('location-results').classList.remove('active');
    }

    selectLocation(location) {
        document.getElementById('location-search').value = location.display_name.split(',')[0];
        this.hideLocationDropdown();

        this.mapManager.flyTo(Number.parseFloat(location.lon), Number.parseFloat(location.lat));
    }

    // Dam drawing
    toggleDamDrawing() {
        this.isDrawingDam = !this.isDrawingDam;
        const btn = document.getElementById('draw-dam-btn');
        const hint = document.getElementById('drawing-hint');

        if (this.isDrawingDam) {
            btn.classList.add('active');
            document.getElementById('draw-dam-text').textContent = 'Cancel drawing';
            hint.classList.add('active');
            this.mapManager.setCursor('drawing');
            this.clearDam();
        } else {
            btn.classList.remove('active');
            document.getElementById('draw-dam-text').textContent = 'Draw dam line';
            hint.classList.remove('active');
            this.mapManager.setCursor('');
            this.visualization.removeDamPreview();
        }
    }

    addDamPoint(lngLat) {
        this.damPoints.push([lngLat.lng, lngLat.lat]);

        if (this.damPoints.length === 1) {
            this.visualization.updateDamPoints(this.damPoints);
        } else if (this.damPoints.length === 2) {
            this.completeDamLine();
        }
    }

    updateDrawingPreview() {
        if (!this.currentMousePosition || this.damPoints.length !== 1) return;

        this.visualization.updateDamPreview(this.damPoints[0], this.currentMousePosition);
    }

    completeDamLine() {
        this.isDrawingDam = false;
        const btn = document.getElementById('draw-dam-btn');
        btn.classList.remove('active');
        document.getElementById('draw-dam-text').textContent = 'Draw dam line';
        document.getElementById('drawing-hint').classList.remove('active');
        this.mapManager.setCursor('');

        this.visualization.removeDamPreview();
        this.visualization.removeDamPoints();

        this.damLine = {
            type: 'Feature',
            geometry: {
                type: 'LineString',
                coordinates: this.damPoints
            }
        };

        this.visualization.updateDamLine(this.damLine);

        document.getElementById('clear-dam-btn').disabled = false;
        document.getElementById('compute-btn').disabled = false;

        void this.calculateCrestElevation(); // Reports its own errors

        this.showMessage('Dam line created. Click "Compute inundation" to fill the valley.', 'info');
    }

    clearDam() {
        this.cancelComputation();
        this.floodPolygon = null;
        this.damPoints = [];
        this.damLine = null;
        this.crestElevation = null;
        this.maxWaterLevel = null;
        this.damLevel = null;

        this.visualization.clearAll();

        document.getElementById('clear-dam-btn').disabled = true;
        document.getElementById('compute-btn').disabled = true;
        document.getElementById('export-png').disabled = true;
        document.getElementById('export-geojson').disabled = true;
        document.getElementById('stats').style.display = 'none';
    }

    async calculateCrestElevation() {
        if (!this.damLine) return;

        this.showStatus('Calculating crest elevation...');

        try {
            const samples = DamGeometry.sampleLinePoints(
                this.damLine.geometry.coordinates,
                CONFIG.dam.elevationSampleInterval
            );
            const elevations = await this.elevationService.fetchElevations(samples);

            const maxElevation = Math.max(...elevations);
            this.crestElevation = maxElevation - this.safetyMargin;

            this.hideStatus();
        } catch (error) {
            console.error('Error calculating crest elevation:', error);
            this.showMessage('Failed to calculate crest elevation', 'error');
            this.hideStatus();
        }
    }

    // Abandon the running computation, if any: whatever it still awaits is stale
    cancelComputation() {
        this.jobId++;
        if (!this.isComputing) return;

        this.isComputing = false;
        this.initWorker(); // The worker can't be interrupted, only replaced
        this.hideStatus();
    }

    failComputation(text, type = 'error') {
        this.isComputing = false;
        this.showMessage(text, type);
        this.hideStatus();
    }

    // Inundation computation
    async computeInundation() {
        if (!this.damLine) return;

        this.cancelComputation();
        const job = this.jobId;

        // Track computation start time
        this.computationStartTime = Date.now();

        // Reset downstream rejection counter for new computation
        this.downstreamRejectionCount = 0;

        // Reset resume state for fresh computation
        this.resumeState = null;

        // Calculate crest elevation if not already set
        if (!this.crestElevation) {
            await this.calculateCrestElevation();
            if (job !== this.jobId) return;
        }

        if (!this.crestElevation) {
            this.showMessage('Elevation data for the dam line could not be loaded. Please try again.', 'warning');
            return;
        }

        // Reset buffer to initial size for new computation
        this.currentBufferKm = CONFIG.dem.bufferKm;

        this.isComputing = true;
        this.updateProgress(0);
        this.showStatus('Fetching elevation data...');

        try {
            const bounds = DamGeometry.calculateDEMBounds(this.damLine, this.currentBufferKm);
            this.currentBounds = bounds; // Store initial bounds for directional expansion

            this.showStatus('Loading terrain data...');
            const demData = await this.elevationService.fetchDEMData(bounds, (progress) => {
                // DEM fetch owns the first 40% of the overall bar
                if (job === this.jobId) this.updateProgress(progress * 0.4);
            }, this.originTileBounds);
            if (job !== this.jobId) return;
            this.demData = demData;

            // Store origin tile bounds from first fetch
            if (!this.originTileBounds) {
                this.originTileBounds = demData.tileBounds;
            }

            this.showStatus('Computing flood extent...');
            await this.runFloodFill(demData);

        } catch (error) {
            if (job !== this.jobId) return;
            console.error('Inundation computation error:', error);
            this.failComputation('Failed to compute inundation: ' + error.message);
        }
    }

    async runFloodFill(demData) {
        const damCells = DamGeometry.getDamCells(this.damLine, demData);

        if (damCells.length === 0) {
            throw new Error('Dam line outside DEM bounds');
        }

        // Pass resumeState if available (for continuation after DEM expansion)
        const message = {
            demData: demData,
            damCells: damCells,
            config: {
                maxIterations: CONFIG.flood.maxIterations,
                maxReservoirAreaKm2: CONFIG.flood.maxReservoirAreaKm2,
                edgeProximityThreshold: CONFIG.flood.edgeProximityThreshold,
                layerCheckInterval: CONFIG.flood.layerCheckInterval,
                belowFootMarginM: CONFIG.flood.belowFootMarginM,
                downstreamCells: CONFIG.flood.downstreamCells,
                leakAreaKm2: CONFIG.flood.leakAreaKm2,
                progressUpdateInterval: CONFIG.performance.progressUpdateInterval,
                maxDebugMessages: CONFIG.performance.maxWorkerDebugMessages,
                safetyMargin: CONFIG.dam.floodSafetyMarginM,
                noDataValue: CONFIG.dem.noDataValue
            }
        };

        if (this.resumeState) {
            message.resumeState = this.resumeState;
            console.log('Passing resume state to worker for continuation');
        }

        this.floodWorker.postMessage(message);
    }

    async handleDEMExpansionRequest(data) {
        const job = this.jobId;
        console.log(`DEM expansion requested at ${data.currentSize} cells (iteration ${data.iterations})`);

        // Store resume state for continuation after expansion
        this.resumeState = data.resumeState || null;

        if (this.resumeState) {
            console.log(`Preserving state: ${this.resumeState.leftSideCells.length} left, ${this.resumeState.rightSideCells.length} right, ${this.resumeState.queueCells.length} queued`);
        }

        // Track downstream rejections and stop if we keep finding only downstream
        if (data.foundDownstream) {
            this.downstreamRejectionCount++;
            console.warn(`Downstream body rejected (${this.downstreamRejectionCount} times)`);

            if (this.downstreamRejectionCount >= 3) {
                console.error('No upstream reservoir found after 3 attempts - only downstream flow detected');
                this.failComputation('No viable upstream reservoir at this location - water flows downstream only');
                return;
            }
        } else {
            // Reset counter if we're not finding downstream (might find upstream on next expansion)
            this.downstreamRejectionCount = 0;
        }

        // Identify which directions to expand
        const edges = data.edges || { north: true, south: true, east: true, west: true };
        const directions = [];
        if (edges.north) directions.push('north');
        if (edges.south) directions.push('south');
        if (edges.east) directions.push('east');
        if (edges.west) directions.push('west');

        console.log(`Expanding in directions: ${directions.join(', ')}`);

        // Calculate expansion amount - expand aggressively to reduce DEM fetches
        const expansionKm = Math.min(this.currentBufferKm, 30); // Expand by current buffer or 30km, whichever is smaller

        // Check if we're within tile limits
        const testBounds = DamGeometry.expandBounds(this.currentBounds, edges, expansionKm);
        const boundsWidth = (testBounds[2] - testBounds[0]) * 111;  // Degrees to km
        const boundsHeight = (testBounds[3] - testBounds[1]) * 111;

        if (boundsWidth > CONFIG.dem.maxBufferKm * 2 || boundsHeight > CONFIG.dem.maxBufferKm * 2) {
            console.warn('Already at maximum buffer size, cannot expand further');
            this.failComputation('Lake reached maximum computable extent', 'warning');
            return;
        }

        this.currentBufferKm += expansionKm;
        this.showStatusMessage(`Lake extending ${directions.join('/')}`);

        // Re-fetch DEM with expanded bounds
        try {
            this.showStatus(`Expanding terrain data ${directions.join('/')} by ${expansionKm}km...`);

            const bounds = DamGeometry.expandBounds(this.currentBounds, edges, expansionKm);
            this.currentBounds = bounds; // Update tracked bounds

            const demData = await this.elevationService.fetchDEMData(bounds, (progress) => {
                if (job === this.jobId) this.updateProgress(progress * 0.4);
            }, this.originTileBounds);
            if (job !== this.jobId) return;
            this.demData = demData;

            // Restart flooding with expanded DEM
            this.showStatus('Resuming flood computation with expanded area...');
            await this.runFloodFill(demData);

        } catch (error) {
            if (job !== this.jobId) return;
            console.error('DEM expansion error:', error);
            this.failComputation('Failed to expand terrain data: ' + error.message);
        }
    }

    onFloodFillComplete({ flooded: floodedCells, barriers: barrierCells, maxWaterLevel, damLevel, dam }) {
        this.isComputing = false;
        this.updateProgress(1);
        this.showStatus('Creating flood polygon...');

        // Store the water level the worker actually flooded to (authoritative,
        // computed from DEM terrain at the dam endpoints) for stats and export
        this.maxWaterLevel = maxWaterLevel;
        this.damLevel = damLevel;

        // Create flood polygon
        const polygon = PolygonGenerator.createFloodPolygon(floodedCells, this.demData);

        if (polygon) {
            this.floodPolygon = polygon;
            this.visualization.visualizeFlood(polygon);

            // Visualize dam extension (barriers) in different color
            if (barrierCells && barrierCells.length > 0) {
                this.visualization.visualizeBarriers(barrierCells, this.demData);
            }

            // Calculate elapsed time
            const elapsedSeconds = this.computationStartTime ?
                (Date.now() - this.computationStartTime) / 1000 : null;

            const stats = Statistics.calculate(
                polygon,
                floodedCells,
                this.demData,
                this.damLine,
                this.maxWaterLevel,
                elapsedSeconds,
                dam
            );

            this.displayStatistics(stats);

            document.getElementById('export-png').disabled = false;
            document.getElementById('export-geojson').disabled = false;

            // The worker extends the dam until it meets higher ground, which may lead it
            // across a deeper valley than the one the user meant to close
            if (dam.heightM > dam.drawnHeightM + CONFIG.flood.belowFootMarginM) {
                this.showMessage(
                    `This lake needs a dam ${dam.heightM.toFixed(0)} m high, against ${dam.drawnHeightM.toFixed(0)} m for the line you drew: ` +
                    `closing the valley took a ${(dam.extensionM / 1000).toFixed(1)} km extension across lower ground. ` +
                    'For a smaller dam, place both ends at similar elevations.',
                    'warning'
                );
            } else {
                this.showMessage('Inundation computed successfully', 'success');
            }
        } else {
            this.showMessage(
                `No flooding: the ground beside the dam isn't below the water level (${maxWaterLevel.toFixed(0)} m). ` +
                'Draw the line across the valley floor, with both ends on the slopes.',
                'warning'
            );
        }

        this.hideStatus();
    }

    displayStatistics(stats) {
        const formatted = Statistics.format(stats);

        document.getElementById('stat-area').textContent = formatted.area;
        document.getElementById('stat-volume').textContent = formatted.volume;
        document.getElementById('stat-depth').textContent = formatted.maxDepth;
        document.getElementById('stat-dam-height').textContent = formatted.damHeight;
        document.getElementById('stat-dam-length').textContent = formatted.damLength;
        document.getElementById('stat-avg-depth').textContent = formatted.avgDepth;
        document.getElementById('stat-elapsed-time').textContent = formatted.elapsedTime || '-';

        document.getElementById('stats').style.display = 'block';
    }

    // Export
    exportPNG() {
        const map = this.mapManager.getMap();

        map.once('idle', () => {
            const canvas = this.mapManager.getCanvas();
            canvas.toBlob(blob => {
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `inundation-${Date.now()}.png`;
                a.click();
                URL.revokeObjectURL(url);
            });
        });

        map.triggerRepaint();
    }

    exportGeoJSON() {
        if (!this.floodPolygon) return;

        const geoJSON = {
            type: 'FeatureCollection',
            features: [this.floodPolygon]
        };

        geoJSON.features[0].properties = {
            damCrestElevationM: this.damLevel,
            waterLevelM: this.maxWaterLevel,
            area: document.getElementById('stat-area').textContent,
            volume: document.getElementById('stat-volume').textContent,
            maxDepth: document.getElementById('stat-depth').textContent,
            avgDepth: document.getElementById('stat-avg-depth').textContent,
            damHeight: document.getElementById('stat-dam-height').textContent,
            damLength: document.getElementById('stat-dam-length').textContent,
            exportDate: new Date().toISOString()
        };

        const blob = new Blob([JSON.stringify(geoJSON, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `inundation-${Date.now()}.geojson`;
        a.click();
        URL.revokeObjectURL(url);
    }

    // UI helpers
    showStatus(text) {
        clearTimeout(this.hideStatusTimeout);
        this.statusTextEl.textContent = text;
        this.statusEl.classList.add('active');
    }

    hideStatus() {
        clearTimeout(this.hideStatusTimeout);
        this.hideStatusTimeout = setTimeout(() => {
            this.statusEl.classList.remove('active');
        }, 500);
    }

    showStatusMessage(text) {
        this.statusMessageEl.textContent = text;
        this.statusMessageEl.classList.add('active');

        // Auto-hide after 10 seconds (twice the original 5 second duration)
        setTimeout(() => {
            this.statusMessageEl.classList.remove('active');
        }, 10000);
    }

    updateProgress(value) {
        this.progressFillEl.style.width = `${value * 100}%`;
    }

    showMessage(text, type = 'info') {
        this.messagesEl.innerHTML = '';
        const div = document.createElement('div');
        div.className = `message ${type}-message`;
        div.textContent = text;
        this.messagesEl.appendChild(div);

        // Warnings and errors carry advice, which takes longer to read
        clearTimeout(this.messageTimeout);
        this.messageTimeout = setTimeout(() => {
            this.messagesEl.innerHTML = '';
        }, type === 'error' || type === 'warning' ? 20000 : 5000);
    }
}

// Initialize app when page loads
document.addEventListener('DOMContentLoaded', () => {
    new InundatorApp();
});
