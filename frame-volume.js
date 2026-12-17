import { BackSide, FrontSide, HalfFloatType, LinearFilter } from 'three/src/constants.js';
import { WebGLRenderTarget } from 'three/src/renderers/WebGLRenderTarget.js';
import { ShaderMaterial } from 'three/src/materials/ShaderMaterial.js';
import { Scene } from 'three/src/scenes/Scene.js';
import { Vector4 } from 'three/src/math/Vector4.js';
import { Color } from 'three/src/math/Color.js';

// Only draw the static acetate groups. Keep the viewer's scene, lights and shadow
// receivers out of this pass, and share its geometry and current world transforms.
export function captureFrameSurfaces(scene, meshes, { frames, rear, front, rearTint }) {
    const pass = new Scene();
    const back = new ShaderMaterial({
        side: BackSide,
        vertexShader: `
            varying vec3 outward;
            varying float depth;
            #ifdef USE_BUMPMAP
                varying vec2 vBumpMapUv;
                varying vec3 surfacePosition;
            #endif
            #ifdef TEMPLE_TINT
                varying vec2 rearUV;
            #endif
            void main() {
                #ifdef TEMPLE_TINT
                    rearUV = uv;
                #endif
                vec4 p = modelViewMatrix * vec4(position, 1.0);
                #ifdef USE_BUMPMAP
                    vBumpMapUv = uv;
                    surfacePosition = p.xyz;
                #endif
                outward = normalMatrix * normal;
                depth = -p.z;
                gl_Position = projectionMatrix * p;
            }`,
        fragmentShader: `
            varying vec3 outward;
            varying float depth;
            #ifdef USE_BUMPMAP
                varying vec2 vBumpMapUv;
                varying vec3 surfacePosition;
            #endif
            #ifdef CAPTURE_TINT
                layout(location = 1) out highp vec4 tintSample;
                #ifdef TEMPLE_TINT
                    varying vec2 rearUV;
                    uniform sampler2D templeMap;
                #endif
            #endif
            #include <bumpmap_pars_fragment>
            void main() {
                vec3 n = normalize(outward);
                #ifdef USE_BUMPMAP
                    // Keep the physical outward orientation on both passes. The
                    // ordinary back-face shading flip would invert the exit normal.
                    n = perturbNormalArb(surfacePosition, n, dHdxy_fwd(), 1.0);
                #endif
                gl_FragColor = vec4(n, depth);
                #ifdef CAPTURE_TINT
                    // Alpha identifies the material so a temple behind the rim cannot tint it.
                    #ifdef TEMPLE_TINT
                        tintSample = vec4(texture2D(templeMap, rearUV).rgb, 2.0);
                    #else
                        tintSample = vec4(1.0);
                    #endif
                #endif
            }`
    });
    // 246707 has one UV0 pattern shared by both temples. Capture it alongside
    // depth and normals in the same draw, leaving other SKUs single-target.
    let temple;
    if (rearTint) {
        back.defines.CAPTURE_TINT = 1;
        const patterned = [...frames].find(m => m.map);
        if (patterned) {
            temple = back.clone();
            temple.defines.TEMPLE_TINT = 1;
            temple.uniforms.templeMap = {value: patterned.map};
        }
    }
    const bumps = new Map();
    function captureFor(m) {
        const base = temple && m.map ? temple : back;
        if (!m.bumpMap) return base;
        if (!bumps.has(m)) {
            const capture = base.clone();
            capture.defines.USE_BUMPMAP = 1;
            capture.uniforms.bumpMap = {value: m.bumpMap};
            capture.uniforms.bumpScale = {value: m.bumpScale};
            bumps.set(m, capture);
        }
        return bumps.get(m);
    }
    const pairs = [];
    for (const {mesh} of meshes) {
        if (mesh.isSkinnedMesh || mesh.isInstancedMesh || mesh.morphTargetInfluences) continue;
        const materials = [mesh.material].flat();
        if (!materials.some(m => frames.has(m))) continue;
        const slots = materials.map(m => {
            if (!frames.has(m)) return undefined;
            return captureFor(m);
        });
        const proxy = new mesh.constructor(mesh.geometry, Array.isArray(mesh.material) ? slots : slots[0]);
        proxy.matrixAutoUpdate = false;
        pass.add(proxy);
        pairs.push({mesh, proxy});
    }
    if (!pairs.length) {
        temple?.dispose();
        back.dispose();
        return;
    }

    const options = {
        type: HalfFloatType, minFilter: LinearFilter, magFilter: LinearFilter
    };
    const target = new WebGLRenderTarget(1, 1, {...options, count: rearTint ? 2 : 1});
    const frontTarget = front && new WebGLRenderTarget(1, 1, options);
    const frontMaterial = front && back.clone();
    if (frontMaterial) {
        frontMaterial.side = FrontSide;
        delete frontMaterial.defines.CAPTURE_TINT;
    }
    // A global override would erase the grooves on the internal bounce pass.
    const frontBumps = new Map();
    if (front && bumps.size) {
        for (const capture of bumps.values()) {
            const entry = frontMaterial.clone();
            entry.defines.USE_BUMPMAP = 1;
            entry.uniforms.bumpMap = capture.uniforms.bumpMap;
            entry.uniforms.bumpScale = capture.uniforms.bumpScale;
            frontBumps.set(capture, entry);
        }
        const entryFor = m => m && (frontBumps.get(m) ?? frontMaterial);
        for (const pair of pairs) {
            pair.back = pair.proxy.material;
            pair.front = Array.isArray(pair.back) ? pair.back.map(entryFor) : entryFor(pair.back);
        }
    }
    const viewport = new Vector4();
    const clearColor = new Color();
    const previous = scene.onBeforeRender;
    function render(renderer, world, camera, destination) {
        previous.call(this, renderer, world, camera, destination);
        rear.value = null;
        if (rearTint) rearTint.value = null;
        if (front) front.value = null;
        if (world.overrideMaterial || camera.isArrayCamera ||
            !(renderer.extensions.has('EXT_color_buffer_float') ||
              renderer.extensions.has('EXT_color_buffer_half_float'))) return;

        for (const {mesh, proxy} of pairs) {
            proxy.matrix.copy(mesh.matrixWorld);
            proxy.visible = mesh.visible && mesh.layers.test(camera.layers);
            mesh.traverseAncestors(parent => { if (!parent.visible) proxy.visible = false; });
        }
        renderer.getCurrentViewport(viewport);
        target.setSize(Math.max(1, viewport.z), Math.max(1, viewport.w));
        renderer.getClearColor(clearColor);
        const alpha = renderer.getClearAlpha();
        try {
            renderer.setRenderTarget(target);
            renderer.setClearColor(0, 0);
            renderer.render(pass, camera);
            if (front) {
                frontTarget.setSize(target.width, target.height);
                if (frontBumps.size) {
                    for (const pair of pairs) pair.proxy.material = pair.front;
                } else pass.overrideMaterial = frontMaterial;
                renderer.setRenderTarget(frontTarget);
                renderer.render(pass, camera);
                front.value = frontTarget.texture;
            }
            rear.value = target.texture;
            if (rearTint) rearTint.value = target.textures[1];
        } finally {
            if (frontBumps.size) {
                for (const pair of pairs) pair.proxy.material = pair.back;
            }
            pass.overrideMaterial = null;
            renderer.setRenderTarget(destination);
            renderer.setClearColor(clearColor, alpha);
        }
    }
    scene.onBeforeRender = render;
    return () => {
        if (scene.onBeforeRender === render) scene.onBeforeRender = previous;
        rear.value = null;
        if (rearTint) rearTint.value = null;
        if (front) front.value = null;
        frontTarget?.dispose();
        for (const capture of frontBumps.values()) capture.dispose();
        for (const capture of bumps.values()) capture.dispose();
        frontMaterial?.dispose();
        target.dispose();
        temple?.dispose();
        back.dispose();
    };
}

const raySetup = /* glsl */ `
    vec3 entry = -vViewPosition;
    vec4 entryClip = projectionMatrix * vec4(entry, 1.0);
    vec2 entryUV = entryClip.xy / entryClip.w * 0.5 + 0.5;
    vec3 straightThrough = textureLod(transmissionSamplerMap, entryUV, 0.0).rgb;

    // View-space linear depth is positive in front of the camera. Refine the
    // estimated exit by looking up the rear depth along the bent ray.
    vec3 insideRay = refract(normalize(entry), normal, 1.0 / material.ior);
    vec4 rear = textureLod(frameBack, entryUV, 0.0);
    // One shared control. Clear acetate responds in proportion to its
    // authored tint, while dark or patterned materials use full strength.
    float density = clamp((1.0 - min(entryTint.r, min(entryTint.g, entryTint.b))) / 0.5, 0.025, 1.0);
    density *= density;
    #ifdef LUMI_TINT
        density = 1.0;
    #endif
`;

const directRay = /* glsl */ `
    float straightPath = (rear.a + entry.z) / max(-normalize(entry).z, 0.001);
    bool matched = straightPath > 0.0 && straightPath < 6.0 * frameThickness &&
        dot(rear.xyz, rear.xyz) > 0.5;
    #ifdef LUMI_TINT
        #ifdef LUMI_PATTERN
            const float expectedPart = 2.0;
        #else
            const float expectedPart = 1.0;
        #endif
        matched = matched && abs(textureLod(frameTint, entryUV, 0.0).a - expectedPart) < 0.05;
    #endif
    straightThrough *= pow(sharedTransmission, density * (matched ? straightPath / frameThickness : 1.0));
    // The transparent branch travels straight, independently of the bent ray.
    straightThrough *= rearColor(entryUV, rear, entry, normalize(entry), entryTint);
`;

const refractedRay = /* glsl */ `
    vec2 exitUV = entryUV;

    float path = (rear.a + entry.z) / max(-insideRay.z, 0.001);
    // Reject unrelated surfaces such as the far temple visible through a rim.
    float maxPath = frameThickness * 6.0;
    bool validExit = path > 0.0 && path < maxPath && dot(rear.xyz, rear.xyz) > 0.5;
    for (int i = 0; i < 2 && validExit; ++i) {
        vec4 clip = projectionMatrix * vec4(entry + insideRay * path, 1.0);
        vec2 uv = clip.xy / clip.w * 0.5 + 0.5;
        exitUV = uv;
        rear = textureLod(frameBack, uv, 0.0);
        float nextPath = (rear.a + entry.z) / max(-insideRay.z, 0.001);
        validExit = all(equal(uv, clamp(uv, 0.0, 1.0))) &&
            dot(rear.xyz, rear.xyz) > 0.9 && nextPath > 0.0 && nextPath < maxPath && abs(nextPath - path) < frameThickness;
        path = nextPath;
    }
    if (validExit && dot(insideRay, rear.xyz) > 0.0) {
        vec3 inward = -normalize(rear.xyz);
        vec3 outsideRay = refract(insideRay, inward, material.ior);
        float exitCos = clamp(-dot(insideRay, inward), 0.0, 1.0);
        // Even a straight-through front surface can expose a bevel on the back.
        glassWeight = max(glassWeight, 1.0 - exitCos);

        vec3 rearReflection = vec3(0.0);
        #ifdef USE_ENVMAP
            rearReflection = getIBLRadiance(-insideRay, inward, material.roughness);
        #endif
        #ifdef FRAME_BOUNCE
            vec3 bounce = reflect(insideRay, inward);
            vec3 nextNormal;
            float distanceInside;
            if (traceFrame(entry + insideRay * path, bounce, nextNormal, distanceInside)) {
                vec3 escape = refract(bounce, -nextNormal, material.ior);
                vec3 remaining = vec3(0.0);
                #ifdef USE_ENVMAP
                    remaining = getIBLRadiance(-bounce, -nextNormal, material.roughness);
                #endif
                if (dot(escape, escape) > 0.5) {
                    float cosine = clamp(dot(escape, nextNormal), 0.0, 1.0);
                    vec3 fresnel = F_Schlick(material.specularColor, 1.0, cosine);
                    remaining = mix(exitRadiance(escape, material.roughness, material.ior), remaining, fresnel);
                }
                rearReflection = remaining * volumeAttenuation(distanceInside, attenuationColor, attenuationDistance);
            }
        #endif
        // A zero refracted vector means total internal reflection.
        vec3 exitLight = rearReflection;
        if (dot(outsideRay, outsideRay) > 0.5) {
            vec3 background = exitRadiance(outsideRay, material.roughness, material.ior);
            background *= pow(sharedTransmission, density * path / frameThickness);
            // Only light crossing this interface acquires the second glass tint.
            background *= rearColor(exitUV, rear, entry, insideRay, material.diffuseColor);
            float cosT = clamp(dot(outsideRay, -inward), 0.0, 1.0);
            vec3 exitF = F_Schlick(material.specularColor, 1.0, cosT);
            exitLight = mix(background, rearReflection, exitF);
        }
        vec3 entryF = EnvironmentBRDF(normal, geometryViewDir, material.specularColor,
                                     material.specularF90, material.roughness);
        totalDiffuse = (1.0 - entryF) * exitLight * material.diffuseColor *
            volumeAttenuation(path, attenuationColor, attenuationDistance);
    } else {
        #include <transmission_fragment>
        totalDiffuse *= pow(sharedTransmission, density);
    }
`;

export const volumeShader = raySetup + directRay + refractedRay;

// Function arguments isolate each glass evaluation, including its fallback
// when the screen-space trace leaves the captured frame.
export const graphRays = /* glsl */ `
vec3 graphTransparent(PhysicalMaterial material, vec3 normal, vec3 entryTint) {
    ${raySetup}
    ${directRay}
    return straightThrough;
}
vec3 graphGlass(PhysicalMaterial material, vec3 normal, vec3 geometryViewDir, vec3 attenuationColor) {
    vec3 entryTint = material.diffuseColor;
    vec3 totalDiffuse = vec3(0.0);
    float glassWeight = 0.0;
    ${raySetup}
    ${refractedRay}
    return totalDiffuse;
}
`;

// Insert after the Three transmission helpers, outside main().
export const volumeFunctions = /* glsl */ `
uniform highp sampler2D frameBack;
uniform float frameThickness;

uniform bool rearTintEnabled;
uniform float sharedTransmission;
#ifdef LUMI_TINT
uniform highp sampler2D frameTint;
#endif
vec3 rearColor(vec2 uv, vec4 surface, vec3 entry, vec3 ray, vec3 constantTint) {
    // Keep the material ID buffer active for independent thickness attenuation.
    if (!rearTintEnabled) return vec3(1.0);
    float span = surface.a + entry.z;
    if (span <= 0.0 || span > 6.0 * frameThickness ||
        dot(surface.xyz, surface.xyz) < 0.9 || dot(ray, surface.xyz) <= 0.0) return vec3(1.0);
    #ifndef LUMI_TINT
        return constantTint;
    #else
        vec4 sampleColor = textureLod(frameTint, uv, 0.0);
        #ifdef LUMI_PATTERN
            return abs(sampleColor.a - 2.0) < 0.05 ? sampleColor.rgb : vec3(1.0);
        #else
            return abs(sampleColor.a - 1.0) < 0.05 ? constantTint : vec3(1.0);
        #endif
    #endif
}

vec3 exitRadiance(vec3 outsideRay, float blur, float rayIOR) {
    // Project the outgoing direction onto the distant skybox. Fade to
    // the environment outside the visible transmission buffer.
    vec4 aim = projectionMatrix * vec4(outsideRay, 0.0);
    vec2 uv = aim.xy / max(aim.w, 0.001) * 0.5 + 0.5;
    vec2 edge = min(uv, 1.0 - uv);
    float visible = step(0.001, aim.w) * smoothstep(0.0, 0.04, min(edge.x, edge.y));
    vec3 background = getTransmissionSample(clamp(uv, 0.0, 1.0), blur, rayIOR).rgb;
    #ifdef USE_ENVMAP
        // With view and normal aligned the reflected direction is the ray itself.
        vec3 offscreen = getIBLRadiance(outsideRay, outsideRay, blur);
        background = mix(offscreen, background, visible);
    #endif
    return background;
}

#ifdef FRAME_BOUNCE
uniform highp sampler2D frameFront;

// The visible shell spans [front depth, back depth]. A positive gap is
// inside. Reject silhouettes, depth discontinuities and overlapping parts.
bool frameGap(vec3 point, out float gap, out vec3 outward) {
    vec4 clip = projectionMatrix * vec4(point, 1.0);
    vec2 uv = clip.xy / clip.w * 0.5 + 0.5;
    if (clip.w <= 0.0 || any(notEqual(uv, clamp(uv, 0.0, 1.0)))) return false;
    vec4 nearFace = textureLod(frameFront, uv, 0.0);
    vec4 farFace = textureLod(frameBack, uv, 0.0);
    float span = farFace.a - nearFace.a;
    if (span <= 0.0 || span > 6.0 * frameThickness ||
        dot(nearFace.xyz, nearFace.xyz) < 0.9 || dot(farFace.xyz, farFace.xyz) < 0.9) return false;
    float toFront = -point.z - nearFace.a;
    float toBack = farFace.a + point.z;
    gap = min(toFront, toBack);
    outward = toFront < toBack ? nearFace.xyz : farFace.xyz;
    return true;
}

bool traceFrame(vec3 start, vec3 ray, out vec3 outward, out float travel) {
    // Require a sample strictly inside before accepting a crossing, avoiding
    // self-intersections at the original rear surface. Limit travel to 6 thicknesses.
    float lo = 0.0;
    float gap;
    for (int i = 1; i <= 12; ++i) {
        float hi = frameThickness * float(i * (i + 4)) / 32.0;
        if (!frameGap(start + ray * hi, gap, outward)) return false;
        if (gap > 0.0) {
            lo = hi;
        } else if (lo > 0.0) {
            for (int j = 0; j < 4; ++j) {
                float mid = (lo + hi) * 0.5;
                if (!frameGap(start + ray * mid, gap, outward)) return false;
                if (gap > 0.0) lo = mid;
                else hi = mid;
            }
            travel = (lo + hi) * 0.5;
            if (!frameGap(start + ray * travel, gap, outward)) return false;
            outward = normalize(outward);
            return abs(gap) < frameThickness * 0.15 && dot(ray, outward) > 0.0;
        } else if (i >= 2) {
            return false;
        }
    }
    return false;
}
#endif
`;
