# Isosmfar

**Isosmfar** is an interactive web application for exploring **iso-distance fields** based on Openstreetmap (OSM) data. It lets you visualize how far every location in a chosen area is from features that match a query (e.g. schools, hospitals, bus stops, restaurants, etc.).

The app is a static web application split across a handful of files (`index.html`, `app.js`, `field-layer.js`, `voronoi-worker.js`, `styles.css`, `manifest.json`, and a small `icons/` directory) – with the notable exception of being entirely dependent and built on the whole Openstreetmap universe... Isosmfar is nothing without Openstreetmap data and services.

I love Openstreetmap !

# 👉 [Try it now – Isosmfar online](https://liotier.github.io/Geogizmos/Isosmfar/)

![screenshot](Isosmfar_screenshot.jpg)

## ✨ Key Features

- **No setup required**
  This is the full product, freely available online.
  **No installation, no sign-up, no limitations.**
  Works directly in your browser.

- **Installable**
  Add to home screen on mobile/desktop for a standalone app window.
  Cached query results and preferences load instantly on return visits – but
  a new query or area still needs a network connection.

- **Share your visualizations**
  Every parameter encoded in the URL – copy and share exact visualizations with colleagues.
  All settings (area, query, colors, mode) preserved in shareable links.
  Areas are identified by their Openstreetmap object, so that Paris, Texas doesn't turn into Paris, France.

- **Flexible queries**
  Define features of interest with simple `key=value` filters or full [Overpass QL](https://wiki.openstreetmap.org/wiki/Overpass_API/Overpass_QL) queries.

- **Real-time distance field visualization**
  See a continuous heatmap of distances to the nearest matching features.
  Smooth WebGL rendering with instant parameter updates at 60fps.

- **Smart area selection**
  Choose any area by name using [Nominatim](https://nominatim.org/) autocompletion.

- **Advanced customization**
  - Exponential-scale gradient radius control for precise tuning at any scale (10m to 100km+)
  - Six color palettes with 17-step interpolation
  - Transparency control with edge-fading for natural density visualization
  - Multiple basemap layers (Standard, Humanitarian, Carto Light)
  - Preferences automatically saved and restored

- **High-performance rendering**
  Powered by **WebGL 2 shaders**, whose cost depends on the ground covered by the features rather than on their number.
  No limit on the number of features: tested with 50,000.

- **Intelligent caching**
  Query results cached locally for 7 days – instant repeat visualizations without API delays.
  Automatic retry with exponential backoff for reliable API access.

- **Export your results**
  Save pixel-perfect visualizations as PNG images for sharing, reporting, or further analysis.

## 🛠️ Technical Excellence

Isosmfar showcases several sophisticated web development techniques:

### WebGL Custom Layer Implementation
The field is drawn in two passes by [`field-layer.js`](field-layer.js):
1. **Accumulation** - each feature draws one square covering its radius of influence, and blending combines them in an offscreen floating-point texture: the maximum for the distance field, the sum for the other modes. Pixels out of reach of a feature don't cost anything.
2. **Color** - the triangulated area reads the result, normalizes it and applies the palette. Since it is the area's own geometry, all its islands are covered and its holes are left out, at full detail.

Also of note:
- **Great-circle distances**, exact for each pixel at any latitude: the haversine formula, rewritten for Web Mercator coordinates
- **Relative coordinates**, because absolute ones exhaust 32-bit floats at street level
- **Adaptive resolution** of the accumulation texture when tens of thousands of features overlap, as far as the smoothness of the field allows
- **16-bit fallback** for the phones that can't blend 32-bit floats

WebGL 2 is required ([supported by all current browsers](https://caniuse.com/webgl2)).

### Smart UI/UX Design
- **Exponential-scale sliders** providing intuitive control across 4 orders of magnitude (10m to 100km)
- **Adaptive distance defaults** automatically calculated based on area size and feature density
- **17-step color interpolation** creating smooth gradients from 9-color base palettes
- **Edge-fading transparency** multiplying alpha by distance for natural density visualization
- **URL state persistence** – all visualization parameters encoded in URL for easy sharing
- **Local storage preferences** – remembers your palette, basemap, and mode choices

### Performance Optimizations
- **Voronoi Web Worker** – coalescing, Delaunay triangulation, and boundary clipping run in a dedicated Web Worker, keeping the UI responsive during slider adjustments
- **O(n) spatial clustering** – grid-based bucketing with Union-Find replaces O(n³) complete-linkage for Voronoi coalescing
- **Fast boundary clipping** – `turf.booleanWithin` skips expensive `turf.intersect` for Voronoi cells fully inside the boundary
- **Accumulation reuse** – changing the transparency or the palette doesn't recompute the field, only its colors
- **Throttled rendering** at 60fps for smooth slider interactions
- **Debounced operations** preventing excessive recomputation during user input
- **Deduplication** of overlapping features to prevent redundant calculations

### Advanced Caching & Resilience
- **IndexedDB caching layer** storing Overpass API results for 7 days – instant reloads for repeat queries
- **Automatic retry with exponential backoff** (1s, 2s, 4s delays) for failed API calls
- **Completeness check** – Overpass silently truncates its CSV output when it runs out of time or memory, so queries end with a count that only comes if everything went well
- **Smart cache invalidation** based on configurable expiration policies
- Reduced API load while maintaining fresh data

### Robust Architecture
- **Three scripts**: the application (`app.js`), the rendering of the field (`field-layer.js`) and a Web Worker for Voronoi computation
- **Centralized configuration** with named constants (no magic numbers)
- **Promise-based async operations** for smooth API interactions
- **Comprehensive error handling** with user-friendly error messages
- **Debounced search** preventing excessive Nominatim API calls
- **Canvas preservation** for reliable PNG exports with `preserveDrawingBuffer`
- **Installable PWA** via a web app manifest (no service worker - see [Deployment](#-deployment))

## 🔧 Technology Stack

- **JavaScript (ES6+)** – modern language features
- **WebGL 2** – hardware-accelerated graphics rendering
- **[MapLibre GL JS](https://maplibre.org/) v5.24.0** – high-performance map display
- **[Turf.js](https://turfjs.org/) v7.3.5** – spatial analysis and area calculations
- **[D3-Delaunay](https://d3js.org/d3-delaunay/voronoi) v6.0.4** – Voronoi diagram generation (runs in a Web Worker)
- **[Overpass API](https://overpass-api.de/)** – OSM feature queries
- **[Nominatim](https://nominatim.org/)** – geocoding and area search
- **Custom GLSL Shaders** – GPU-based distance field computation
- **IndexedDB** – local caching of API results
- **Local Storage** – user preference persistence
- **URL State Management** – shareable visualization links

All CDN dependencies are pinned to exact versions with Subresource Integrity
hashes (worker `importScripts` are pinned to exact versions only, since
`importScripts` doesn't support SRI).

## 📖 How It Works

1. **Select an area**
   Nominatim provides intelligent autocompletion with boundary polygon retrieval.
   Search is debounced to prevent excessive API calls.

2. **Query OSM features**
   Checks IndexedDB cache first – if found, loads instantly.
   Otherwise, Overpass API returns features matching your criteria within the selected boundary.
   Automatic retry with exponential backoff ensures reliable results.
   Results cached for 7 days for instant future access.

3. **GPU-accelerated processing**
   Features are sent to the GPU, whose shaders compute continuous distance fields in real-time.

4. **Dynamic visualization**
   Distance field rendered as smooth gradient overlay with throttled 60fps updates.
   All parameters (radius, transparency, palette) update instantly without recomputation.
   State automatically saved to URL and localStorage for sharing and persistence.

5. **Export & sharing**
   MapLibre's canvas captured with proper WebGL context preservation for pixel-perfect PNG exports.
   Copy URL to share exact visualization with all parameters preserved.

## 🎨 Advanced Features

- **Smart distance scaling**: Exponential scale provides fine control at both local (meters) and regional (kilometers) scales
- **Adaptive defaults**: Initial gradient radius automatically calculated as ~12% of the area's characteristic dimension
- **Palette hot-swapping**: Change color schemes in real-time without recomputing the distance field
- **URL state sharing**: All visualization parameters encoded in URL hash for instant sharing with colleagues
- **Persistent preferences**: Color palette, basemap, and mode choices remembered across sessions
- **Intelligent caching**: Query results cached in IndexedDB for 7 days – repeat queries load instantly
- **Offline-friendly caching**: Cached query results, preferences, and static assets load instantly on return visits; a new query or area still requires a connection
- **Resilient API access**: Automatic retry with exponential backoff handles temporary network issues
- **Performance throttling**: Slider interactions throttled at 60fps for smooth, responsive UI

## 📦 Deployment

Since Isosmfar is a static web application, deployment is trivial:

- Host on GitHub Pages, Netlify, or any static hosting service
- Embed in existing applications as an iframe
- Fork and customize for domain-specific use cases
- **Install as PWA** – add to home screen on mobile/desktop for a standalone app window
- For development, serve with any local HTTP server (e.g. `python -m http.server`)

**No server infrastructure required** – just static file hosting and access to public Openstreetmap services.

> **Note:** Isosmfar is fundamentally dependent on online services: map tiles, the Overpass API for OSM queries, and Nominatim for geocoding. There is no offline mode - IndexedDB and localStorage make *repeat* queries and preferences load instantly between sessions, but a working internet connection is required for any new query or area search, and for the map tiles themselves.

### Caching, Not Offline Use

Isosmfar has no service worker, so it does not work offline. What it does cache, between sessions:
- IndexedDB storing recent Overpass query results (7 days)
- LocalStorage preserving palette, basemap, and mode preferences

This makes repeat visits and re-running a recent query fast, even on a slow
connection, but every visualization still starts with live requests to
Overpass and Nominatim.

## 📜 License

This project is distributed under the [Unlicense](https://unlicense.org), placing it in the public domain.  
You are free to use, modify, and distribute this software for any purpose.

## 👤 Author

Created by Jean-Marc Liotier  
[View on GitHub](https://github.com/liotier/Geogizmos/tree/main/Isosmfar)
