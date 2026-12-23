/**
 * FieldLayer - the coloured field, as a MapLibre custom layer.
 *
 * Works in two passes:
 *
 * 1. Accumulation (prerender): each feature draws one quad covering its radius of
 *    influence. The quad's fragments compute their distance to the feature, and
 *    blending combines them into an offscreen float texture: the maximum for the
 *    distance field, the sum for the other modes. The GPU only visits the pixels
 *    within reach of a feature, hence no limit on the number of features.
 * 2. Colour (render): the triangulated area reads the accumulated value of each
 *    pixel, normalizes it and applies the palette. Being the area's own geometry,
 *    it needs no clipping, and islands, enclaves and lakes come for free.
 *
 * Positions are Web Mercator coordinates (0-1 across the world) relative to the
 * centre of the area: absolute ones would exhaust 32-bit floats at street level.
 */

const FIELD_MODES = { distance: 0, density: 1, idw: 2, heat: 3 };

const FIELD_CONFIG = {
    EARTH_RADIUS_KM: 6371.0088, // Mean radius, as Turf.js

    // The accumulation texture is as large as the map unless this gets too
    // expensive. Fields being smooth, its resolution can then decrease...
    MAX_TEXELS: 2500000,
    MAX_SPLAT_TEXELS: 60000000, // Total area of the quads drawn for one frame
    // ...but not below this many texels per radius of influence: inverse distance
    // weighting has the sharpest peaks. Heat being the smoothest mode, it only needs
    // this many per standard deviation.
    MIN_TEXELS_PER_RADIUS: { distance: 48, density: 48, idw: 96 },
    MIN_TEXELS_PER_SIGMA: 6,

    // Fraction of the radius beyond which the density kernel is negligible (1e-6)
    DENSITY_REACH: 0.65
};

const SPLAT_VERTEX_SHADER = `#version 300 es
    precision highp float;

    const float PI = 3.141592653589793;
    const float MAX_LATITUDE = 1.4844222; // Where Web Mercator stops, in radians

    layout(location = 0) in vec2 a_corner;   // -1 to 1
    layout(location = 1) in vec2 a_feature;  // Mercator, relative to the origin

    uniform mat4 u_matrix;
    uniform float u_originY;       // Mercator y of the origin
    uniform float u_angularRadius; // Radius of the splat / Earth radius
    uniform float u_worldOffset;   // To reach across the antimeridian

    out vec2 v_delta;              // From the feature, in radians of longitude and of Mercator ordinate
    flat out vec2 v_hyperbolic;    // cosh and sinh of the feature's Mercator ordinate

    void main() {
        float psi = PI - 2.0 * PI * (u_originY + a_feature.y);
        v_hyperbolic = vec2(cosh(psi), sinh(psi));

        // A box that surely contains the circle: it widens with latitude, and
        // stretches further on its polar side. Exactly, its half-width would be
        // asin(sin(u_angularRadius) * cosh(psi)).
        float farthestLatitude = min(abs(atan(v_hyperbolic.y)) + u_angularRadius, MAX_LATITUDE);
        float sine = u_angularRadius * v_hyperbolic.x;
        vec2 halfSize = vec2(
            sine < 0.5 ? sine * 1.05 : sine < 1.0 ? asin(sine) * 1.01 : PI,
            min(u_angularRadius / cos(farthestLatitude) * 1.01, 2.0 * PI)
        );

        v_delta = a_corner * halfSize;
        vec2 position = a_feature + vec2(v_delta.x, -v_delta.y) / (2.0 * PI);
        gl_Position = u_matrix * vec4(position.x + u_worldOffset, position.y, 0.0, 1.0);
    }
`;

const SPLAT_FRAGMENT_SHADER = `#version 300 es
    precision highp float;

    const float EARTH_DIAMETER_KM = ${(2 * FIELD_CONFIG.EARTH_RADIUS_KM).toFixed(4)};

    in vec2 v_delta;
    flat in vec2 v_hyperbolic;

    uniform int u_mode;
    uniform float u_radiusKm;
    uniform float u_idwPower;
    uniform vec2 u_idwScale; // Reference distance (km) and maximum weight
    uniform float u_heatBandwidth;

    out vec4 o_value;

    // GPUs are free to compute these with a fixed absolute error, which is fatal to
    // the small angles we deal with. Series are exact enough near zero.
    float preciseSin(float x) {
        float s = x * x;
        return s < 0.1 ? x * (1.0 - s / 6.0 * (1.0 - s / 20.0 * (1.0 - s / 42.0))) : sin(x);
    }
    float preciseSinh(float x) {
        float s = x * x;
        return s < 0.1 ? x * (1.0 + s / 6.0 * (1.0 + s / 20.0 * (1.0 + s / 42.0))) : sinh(x);
    }
    float preciseAsin(float x) {
        float s = x * x;
        return s < 0.01 ? x * (1.0 + s * (1.0 / 6.0 + s * 3.0 / 40.0)) : asin(x);
    }

    // Great-circle distance: the haversine formula, rewritten for Mercator
    // coordinates, where cos(latitude) = 1 / cosh(ordinate). Exact at any latitude.
    float distanceKm() {
        float north = preciseSinh(0.5 * v_delta.y);
        float east = preciseSin(0.5 * v_delta.x);
        float coshHere = v_hyperbolic.x * cosh(v_delta.y) + v_hyperbolic.y * preciseSinh(v_delta.y);
        float haversine = (north * north + east * east) / (v_hyperbolic.x * coshHere);
        return EARTH_DIAMETER_KM * preciseAsin(min(1.0, sqrt(haversine)));
    }

    void main() {
        float km = distanceKm();
        if (km >= u_radiusKm) discard;

        float proximity = 1.0 - km / u_radiusKm;

        if (u_mode == ${FIELD_MODES.distance}) {
            o_value = vec4(proximity);
        } else if (u_mode == ${FIELD_MODES.density}) {
            float x = km / (u_radiusKm * 0.25);
            o_value = vec4(exp(-2.0 * x * x));
        } else if (u_mode == ${FIELD_MODES.idw}) {
            float weight = min(pow(u_idwScale.x / max(km, 0.001), u_idwPower), u_idwScale.y);
            o_value = vec4(weight, weight * proximity, 0.0, 0.0);
        } else {
            float x = km / (u_radiusKm * u_heatBandwidth);
            o_value = vec4(exp(-0.5 * x * x));
        }
    }
`;

const COLOR_VERTEX_SHADER = `#version 300 es
    layout(location = 0) in vec2 a_position; // Mercator, relative to the origin
    uniform mat4 u_matrix;

    void main() {
        gl_Position = u_matrix * vec4(a_position, 0.0, 1.0);
    }
`;

const COLOR_FRAGMENT_SHADER = `#version 300 es
    precision highp float;
    precision highp sampler2D;

    uniform sampler2D u_values;
    uniform sampler2D u_palette;
    uniform vec2 u_scale; // Accumulation texture size / map size
    uniform int u_mode;
    uniform float u_opacity;

    out vec4 o_color;

    float valueAt(ivec2 texel) {
        vec2 value = texelFetch(u_values, clamp(texel, ivec2(0), textureSize(u_values, 0) - 1), 0).rg;
        if (u_mode != ${FIELD_MODES.idw}) return value.r;
        // A sum of weights beyond the range of the texture means a feature right here
        if (isinf(value.r)) return 1.0;
        return value.r > 0.0 ? value.g / value.r : 0.0;
    }

    // Bilinear interpolation, which isn't always available for float textures.
    // Amounts to a plain read when the texture is as large as the map.
    float interpolatedValue() {
        vec2 position = gl_FragCoord.xy * u_scale - 0.5;
        ivec2 texel = ivec2(floor(position));
        vec2 f = fract(position);
        return mix(
            mix(valueAt(texel), valueAt(texel + ivec2(1, 0)), f.x),
            mix(valueAt(texel + ivec2(0, 1)), valueAt(texel + ivec2(1, 1)), f.x),
            f.y
        );
    }

    void main() {
        float value = interpolatedValue();
        if (value < 0.001) discard;

        float normalized = value;
        if (u_mode == ${FIELD_MODES.density}) {
            float sigmoid = 1.0 / (1.0 + exp(-4.0 * (value / 3.0 - 0.3)));
            normalized = mix(value * 0.05, pow(sigmoid, 0.85), smoothstep(0.0, 0.1, value));
        } else if (u_mode == ${FIELD_MODES.heat}) {
            float sigmoid = 1.0 / (1.0 + exp(-3.0 * (value / 2.5 - 0.4)));
            normalized = pow(sigmoid, 0.9);
        }

        // From the centre of the first palette step to the centre of the last one
        float steps = float(textureSize(u_palette, 0).x);
        vec3 color = texture(u_palette, vec2((normalized * (steps - 1.0) + 0.5) / steps, 0.5)).rgb;

        // MapLibre expects premultiplied alpha
        float alpha = u_opacity * normalized;
        o_color = vec4(color * alpha, alpha);
    }
`;

class FieldLayer {
    id = 'gradient-field';
    type = 'custom';
    renderingMode = '2d';

    /**
     * @param {Array<{lat: number, lon: number}>} features
     * @param {object} boundary - GeoJSON Polygon or MultiPolygon
     * @param {object} settings - See update()
     */
    constructor(features, boundary, settings) {
        const [west, south, east, north] = turf.bbox(boundary);
        const [minX, maxY] = FieldLayer.toMercator(west, south);
        const [maxX, minY] = FieldLayer.toMercator(east, north);
        this.origin = [(minX + maxX) / 2, (minY + maxY) / 2];
        this.halfWidth = (maxX - minX) / 2;

        this.features = new Float32Array(features.length * 2);
        this.featureCount = features.length;
        this.minFeatureX = Infinity;
        this.maxFeatureX = -Infinity;
        features.forEach(({ lat, lon }, i) => {
            const [x, y] = FieldLayer.toMercator(lon, lat);
            this.features[i * 2] = x - this.origin[0];
            this.features[i * 2 + 1] = y - this.origin[1];
            this.minFeatureX = Math.min(this.minFeatureX, x - this.origin[0]);
            this.maxFeatureX = Math.max(this.maxFeatureX, x - this.origin[0]);
        });

        this.mesh = FieldLayer.triangulate(boundary, this.origin);
        this.settings = settings;
    }

    /**
     * Longitude and latitude to Web Mercator, 0-1 across the world, y pointing south
     */
    static toMercator(lon, lat) {
        const clampedLat = Math.max(-85.051129, Math.min(85.051129, lat));
        return [
            (lon + 180) / 360,
            0.5 - Math.asinh(Math.tan(clampedLat * Math.PI / 180)) / (2 * Math.PI)
        ];
    }

    /**
     * Triangles covering a Polygon or MultiPolygon, holes excluded, as a flat
     * array of Mercator coordinates relative to `origin`
     */
    static triangulate(boundary, origin) {
        // Project first: edges must be straight on the map, not in degrees
        const project = ([lon, lat]) => {
            const [x, y] = FieldLayer.toMercator(lon, lat);
            return [x - origin[0], y - origin[1]];
        };
        const polygons = boundary.type === 'Polygon' ? [boundary.coordinates] : boundary.coordinates;

        const vertices = [];
        for (const rings of polygons) {
            const projected = { type: 'Polygon', coordinates: rings.map(ring => ring.map(project)) };
            for (const triangle of turf.tesselate({ type: 'Feature', properties: {}, geometry: projected }).features) {
                const [a, b, c] = triangle.geometry.coordinates[0];
                vertices.push(a[0], a[1], b[0], b[1], c[0], c[1]);
            }
        }
        return new Float32Array(vertices);
    }

    /**
     * Resolution of the accumulation texture, as a fraction of the map's
     * @param {number} pixels - Size of the map
     * @param {number} radiusPx - Radius of influence on the map
     * @param {number} visibleFeatures - Number of features whose radius reaches the map
     * @param {number} texelsPerRadius - Lowest acceptable resolution
     */
    static resolution(pixels, radiusPx, visibleFeatures, texelsPerRadius) {
        const splatPixels = visibleFeatures * Math.min(Math.PI * radiusPx * radiusPx, pixels);
        const affordable = Math.sqrt(FIELD_CONFIG.MAX_SPLAT_TEXELS / Math.max(1, splatPixels));
        const acceptable = texelsPerRadius / Math.max(1, radiusPx);
        return Math.min(1, Math.max(affordable, acceptable), Math.sqrt(FIELD_CONFIG.MAX_TEXELS / pixels));
    }

    /**
     * Format of the accumulation texture, or null if the GPU can't blend floats
     */
    static textureFormat(gl) {
        if (typeof WebGL2RenderingContext === 'undefined' || !(gl instanceof WebGL2RenderingContext)) return null;

        const float = gl.getExtension('EXT_color_buffer_float');
        if (float && gl.getExtension('EXT_float_blend')) {
            return { internalFormat: gl.RG32F, type: gl.FLOAT, isHalf: false };
        }
        // Many phones can only blend 16-bit floats
        if (float || gl.getExtension('EXT_color_buffer_half_float')) {
            return { internalFormat: gl.RG16F, type: gl.HALF_FLOAT, isHalf: true };
        }
        return null;
    }

    /**
     * Change some settings. The caller must then ask the map for a repaint.
     * @param {{mode: string, radiusKm: number, opacity: number, idwPower: number,
     *          heatBandwidth: number, palette: string[]}} settings - palette in #rrggbb notation
     */
    update(settings) {
        this.settings = { ...this.settings, ...settings };
    }

    // =====================================================================
    // MapLibre custom layer interface
    // =====================================================================

    onAdd(map, gl) {
        this.map = map;
        this.gl = gl;

        this.format = FieldLayer.textureFormat(gl);
        if (!this.format) {
            throw new Error('this browser or its graphics driver lacks WebGL 2 with floating-point blending');
        }

        this.splatProgram = this.createProgram(SPLAT_VERTEX_SHADER, SPLAT_FRAGMENT_SHADER, [
            'u_matrix', 'u_originY', 'u_angularRadius', 'u_worldOffset',
            'u_mode', 'u_radiusKm', 'u_idwPower', 'u_idwScale', 'u_heatBandwidth'
        ]);
        this.colorProgram = this.createProgram(COLOR_VERTEX_SHADER, COLOR_FRAGMENT_SHADER, [
            'u_matrix', 'u_values', 'u_palette', 'u_scale', 'u_mode', 'u_opacity'
        ]);

        // Splats: one quad, instanced at each feature
        this.cornerBuffer = this.createBuffer(new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]));
        this.featureBuffer = this.createBuffer(this.features);
        this.splatVertexArray = gl.createVertexArray();
        gl.bindVertexArray(this.splatVertexArray);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.cornerBuffer);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.featureBuffer);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
        gl.vertexAttribDivisor(1, 1);

        this.meshBuffer = this.createBuffer(this.mesh);
        this.meshVertexArray = gl.createVertexArray();
        gl.bindVertexArray(this.meshVertexArray);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.meshBuffer);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        gl.bindVertexArray(null);

        this.valueTexture = this.createTexture(gl.NEAREST);
        this.framebuffer = gl.createFramebuffer();
        this.valueSize = [0, 0];
        this.accumulated = null; // What the texture currently holds

        this.paletteTexture = this.createTexture(gl.LINEAR);
        this.uploadedPalette = null;
    }

    onRemove(map, gl) {
        // Some may be missing if onAdd() failed
        gl.deleteProgram(this.splatProgram?.program ?? null);
        gl.deleteProgram(this.colorProgram?.program ?? null);
        gl.deleteVertexArray(this.splatVertexArray ?? null);
        gl.deleteVertexArray(this.meshVertexArray ?? null);
        gl.deleteBuffer(this.cornerBuffer ?? null);
        gl.deleteBuffer(this.featureBuffer ?? null);
        gl.deleteBuffer(this.meshBuffer ?? null);
        gl.deleteFramebuffer(this.framebuffer ?? null);
        gl.deleteTexture(this.valueTexture ?? null);
        gl.deleteTexture(this.paletteTexture ?? null);
    }

    /** First pass: accumulate the contribution of each feature */
    prerender(gl, { defaultProjectionData }) {
        const { mode, radiusKm, idwPower, heatBandwidth } = this.settings;
        const matrix = defaultProjectionData.mainMatrix;
        const { drawingBufferWidth: width, drawingBufferHeight: height } = gl;

        // Nothing to do if only the opacity, the palette or the basemap changed
        const wanted = [mode, radiusKm, idwPower, heatBandwidth, width, height, ...matrix].join();
        if (wanted === this.accumulated) return;
        this.accumulated = wanted;

        const reachKm = mode === 'density' ? radiusKm * FIELD_CONFIG.DENSITY_REACH : radiusKm;
        const angularRadius = reachKm / FIELD_CONFIG.EARTH_RADIUS_KM;
        const reach = this.mercatorReach(angularRadius);
        const radiusPx = reach * 512 * 2 ** this.map.getZoom() * width / this.map.getContainer().clientWidth;
        const texelsPerRadius = mode === 'heat'
            ? FIELD_CONFIG.MIN_TEXELS_PER_SIGMA / heatBandwidth
            : FIELD_CONFIG.MIN_TEXELS_PER_RADIUS[mode];
        const scale = FieldLayer.resolution(width * height, radiusPx, this.countVisibleFeatures(reach), texelsPerRadius);
        this.resizeValueTexture(Math.ceil(width * scale), Math.ceil(height * scale));

        gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
        gl.viewport(0, 0, ...this.valueSize);
        gl.disable(gl.SCISSOR_TEST);
        gl.colorMask(true, true, true, true);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.BLEND);
        gl.blendEquation(mode === 'distance' ? gl.MAX : gl.FUNC_ADD);
        gl.blendFunc(gl.ONE, gl.ONE);

        const { program, uniforms } = this.splatProgram;
        gl.useProgram(program);
        gl.uniformMatrix4fv(uniforms.u_matrix, false, this.relativeMatrix(matrix));
        gl.uniform1f(uniforms.u_originY, this.origin[1]);
        gl.uniform1f(uniforms.u_angularRadius, angularRadius);
        gl.uniform1i(uniforms.u_mode, FIELD_MODES[mode]);
        gl.uniform1f(uniforms.u_radiusKm, radiusKm);
        gl.uniform1f(uniforms.u_idwPower, idwPower);
        gl.uniform1f(uniforms.u_heatBandwidth, heatBandwidth);
        // Inverse distances span many orders of magnitude. In 16 bits, make the weight
        // at the edge of the radius the smallest number that keeps its full precision.
        if (this.format.isHalf) gl.uniform2f(uniforms.u_idwScale, radiusKm * 2 ** (-14 / idwPower), 4096);
        else gl.uniform2f(uniforms.u_idwScale, 1, 1e30);

        gl.bindVertexArray(this.splatVertexArray);
        for (const worldOffset of this.worldOffsets(reach)) {
            gl.uniform1f(uniforms.u_worldOffset, worldOffset);
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.featureCount);
        }

        gl.bindVertexArray(null);
        gl.blendEquation(gl.FUNC_ADD);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    /** Second pass: colour the area */
    render(gl, { defaultProjectionData }) {
        const { mode, opacity, palette } = this.settings;

        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.paletteTexture);
        if (palette !== this.uploadedPalette) this.uploadPalette(palette);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.valueTexture);

        const { program, uniforms } = this.colorProgram;
        gl.useProgram(program);
        gl.uniformMatrix4fv(uniforms.u_matrix, false, this.relativeMatrix(defaultProjectionData.mainMatrix));
        gl.uniform1i(uniforms.u_values, 0);
        gl.uniform1i(uniforms.u_palette, 1);
        gl.uniform2f(
            uniforms.u_scale,
            this.valueSize[0] / gl.drawingBufferWidth,
            this.valueSize[1] / gl.drawingBufferHeight
        );
        gl.uniform1i(uniforms.u_mode, FIELD_MODES[mode]);
        gl.uniform1f(uniforms.u_opacity, opacity);

        // Blending is already set up by MapLibre for premultiplied alpha
        gl.bindVertexArray(this.meshVertexArray);
        gl.drawArrays(gl.TRIANGLES, 0, this.mesh.length / 2);
        gl.bindVertexArray(null);
    }

    // =====================================================================
    // Helpers
    // =====================================================================

    /** The map's matrix, applied to coordinates relative to the origin */
    relativeMatrix(matrix) {
        const [x, y] = this.origin;
        const m = Float64Array.from(matrix); // In 64 bits, the point of the exercise
        for (let i = 0; i < 4; i++) m[12 + i] += m[i] * x + m[4 + i] * y;
        return Float32Array.from(m);
    }

    /** Radius of influence in Mercator units, at the latitude of the origin */
    mercatorReach(angularRadius) {
        const cosLat = 1 / Math.cosh(Math.PI * (1 - 2 * this.origin[1]));
        return angularRadius / cosLat / (2 * Math.PI);
    }

    countVisibleFeatures(reach) {
        const bounds = this.map.getBounds();
        const [west, south] = FieldLayer.toMercator(bounds.getWest(), bounds.getSouth());
        const [east, north] = FieldLayer.toMercator(bounds.getEast(), bounds.getNorth());
        const minX = west - reach - this.origin[0], maxX = east + reach - this.origin[0];
        const minY = north - reach - this.origin[1], maxY = south + reach - this.origin[1];

        let count = 0;
        for (let i = 0; i < this.features.length; i += 2) {
            const x = this.features[i], y = this.features[i + 1];
            if (x >= minX && x <= maxX && y >= minY && y <= maxY) count++;
        }
        return count;
    }

    /**
     * An area that straddles the antimeridian (Fiji, Chukotka) lies at both ends of
     * the map. Features near one end must then also be drawn beyond the other.
     */
    worldOffsets(reach) {
        // The reach grows towards the poles: three times is safe up to the edge of the map
        const margin = reach * 3;
        return [0, -1, 1].filter(offset => offset === 0 || (
            this.maxFeatureX + offset + margin > -this.halfWidth &&
            this.minFeatureX + offset - margin < this.halfWidth
        ));
    }

    resizeValueTexture(width, height) {
        if (width === this.valueSize[0] && height === this.valueSize[1]) return;
        this.valueSize = [width, height];

        const { gl } = this;
        const { internalFormat, type } = this.format;
        gl.bindTexture(gl.TEXTURE_2D, this.valueTexture);
        gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, gl.RG, type, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.valueTexture, 0);
    }

    uploadPalette(palette) {
        const { gl } = this;
        const data = new Uint8Array(palette.length * 4);
        palette.forEach((color, i) => {
            const rgb = Number.parseInt(color.slice(1), 16);
            data.set([rgb >> 16, (rgb >> 8) & 255, rgb & 255, 255], i * 4);
        });
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, palette.length, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
        this.uploadedPalette = palette;
    }

    createBuffer(data) {
        const { gl } = this;
        const buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
        return buffer;
    }

    createTexture(filter) {
        const { gl } = this;
        const texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return texture;
    }

    createProgram(vertexSource, fragmentSource, uniformNames) {
        const { gl } = this;
        const program = gl.createProgram();
        for (const [type, source] of [[gl.VERTEX_SHADER, vertexSource], [gl.FRAGMENT_SHADER, fragmentSource]]) {
            const shader = gl.createShader(type);
            gl.shaderSource(shader, source);
            gl.compileShader(shader);
            if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
                throw new Error('shader compilation failed: ' + gl.getShaderInfoLog(shader));
            }
            gl.attachShader(program, shader);
            gl.deleteShader(shader); // Freed along with the program
        }
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
            throw new Error('shader linking failed: ' + gl.getProgramInfoLog(program));
        }

        const uniforms = {};
        for (const name of uniformNames) uniforms[name] = gl.getUniformLocation(program, name);
        return { program, uniforms };
    }
}
