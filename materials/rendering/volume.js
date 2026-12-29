import { BackSide, FrontSide, DoubleSide, HalfFloatType, LinearFilter, CustomBlending, NoBlending, OneFactor, OneMinusSrcAlphaFactor, AddEquation } from 'three/src/constants.js';
import { WebGLRenderTarget } from 'three/src/renderers/WebGLRenderTarget.js';
import { ShaderMaterial } from 'three/src/materials/ShaderMaterial.js';
import { Scene } from 'three/src/scenes/Scene.js';
import { Vector2 } from 'three/src/math/Vector2.js';
import { Vector4 } from 'three/src/math/Vector4.js';
import { Color } from 'three/src/math/Color.js';
import transmissionPars from 'three/src/renderers/shaders/ShaderChunk/transmission_pars_fragment.glsl.js';
import { isBsdfDisabled } from '../diagnostics.js';

// Derive dependencies from the actual graph, not just the selected UI mode.
// Principled transmission/alpha and Diffuse opacity retain their legacy paths.
export function volumeRequirements(plan, diagnostics, mode, internalReflection) {
    const active = type => plan.order.some(n => n.type === type && !isBsdfDisabled(plan, diagnostics, n));
    const clear = active('Transparent');
    const glass = active('Glass');
    const principledGlass = plan.order.some(n => n.type === 'Principled' && n.inputs.transmission !== 0);
    const legacyClear = (clear && mode === 'volume') || plan.order.some(n =>
        (n.type === 'Principled' && n.inputs.alpha !== 1) ||
        (n.type === 'Diffuse' && n.inputs.opacity !== 1));
    const analytic = ['sphere', 'slab'].includes(diagnostics.glassRearModel);
    const probe = diagnostics.glassTransmissionSource === 'environment';
    const native = !!diagnostics.forceNativeGlass;
    const captured = !native && (principledGlass || (glass && !analytic));
    const sceneGlass = principledGlass || (glass && (native || !probe));
    return {
        rear: legacyClear || captured,
        front: captured && internalReflection,
        beyond: (diagnostics.frameOverlap ?? true) &&
            (legacyClear || (!native && (principledGlass || (glass && !probe)))),
        scene: legacyClear || sceneGlass
    };
}

// Only draw the static acetate groups. Keep the viewer's scene, lights and shadow
// receivers out of this pass, and share its geometry and current world transforms.
export function captureFrameSurfaces(scene, meshes, { frames, rear, front, rearTint, beyond, capture }) {
    const pass = new Scene();
    const back = capture.rear ? new ShaderMaterial({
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
    }) : null;
    // 246707 has one UV0 pattern shared by both temples. Capture it alongside
    // depth and normals in the same draw, leaving other SKUs single-target.
    let temple;
    if (back && rearTint) {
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
            return back ? captureFor(m) : m;
        });
        const proxy = new mesh.constructor(mesh.geometry, Array.isArray(mesh.material) ? slots : slots[0]);
        proxy.matrixAutoUpdate = false;
        pass.add(proxy);
        pairs.push({
            mesh, proxy, back: proxy.material,
            framed: materials.map(m => frames.has(m) ? m : undefined)
        });
    }
    if (!pairs.length) {
        temple?.dispose();
        back?.dispose();
        return;
    }

    const options = {
        type: HalfFloatType, minFilter: LinearFilter, magFilter: LinearFilter
    };
    const target = capture.rear ? new WebGLRenderTarget(1, 1, {...options, count: rearTint ? 2 : 1}) : null;
    // Two front-face layers. The transmission buffer omits every transmissive
    // mesh, so the second layer is what the near temple can see through itself.
    const nearTarget = capture.beyond ? new WebGLRenderTarget(1, 1, options) : null;
    const beyondTarget = capture.beyond ? new WebGLRenderTarget(1, 1, options) : null;
    const peelSize = new Vector2(1, 1);
    const colorVertex = `
        varying float depth;
        #ifdef USE_MAP
            varying vec2 vUv;
        #endif
        void main() {
            #ifdef USE_MAP
                vUv = uv;
            #endif
            vec4 p = modelViewMatrix * vec4(position, 1.0);
            depth = -p.z;
            gl_Position = projectionMatrix * p;
        }`;
    const colorFragment = `
        uniform vec3 faceColor;
        varying float depth;
        #ifdef USE_MAP
            varying vec2 vUv;
            uniform sampler2D map;
        #endif
        #ifdef PEEL
            uniform sampler2D nearFront;
            uniform vec2 peelSize;
        #endif
        void main() {
            #ifdef PEEL
                float nearest = texture2D(nearFront, gl_FragCoord.xy / peelSize).a;
                // Half-float depth is coarser than a millimetre at typical range.
                if (nearest > 0.0 && depth < nearest + 0.002) discard;
            #endif
            vec3 tint = faceColor;
            #ifdef USE_MAP
                tint *= texture2D(map, vUv).rgb;
            #endif
            gl_FragColor = vec4(tint, depth);
        }`;
    const colorMaterials = new Map();
    function colorFor(m) {
        if (!colorMaterials.has(m)) {
            const near = new ShaderMaterial({
                side: FrontSide, toneMapped: false,
                vertexShader: colorVertex, fragmentShader: colorFragment,
                uniforms: {faceColor: {value: m.color}}
            });
            if (m.map) {
                near.defines.USE_MAP = 1;
                near.uniforms.map = {value: m.map};
            }
            const peel = near.clone();
            peel.defines.PEEL = 1;
            peel.uniforms.nearFront = {value: nearTarget.texture};
            peel.uniforms.peelSize = {value: peelSize};
            if (m.map) peel.uniforms.map = {value: m.map};
            colorMaterials.set(m, {near, peel});
        }
        return colorMaterials.get(m);
    }
    const colorSlots = (materials, kind) => materials.map(m => m && colorFor(m)[kind]);
    if (capture.beyond) for (const pair of pairs) {
        const list = Array.isArray(pair.mesh.material);
        pair.near = list ? colorSlots(pair.framed, 'near') : colorSlots(pair.framed, 'near')[0];
        pair.peel = list ? colorSlots(pair.framed, 'peel') : colorSlots(pair.framed, 'peel')[0];
    }
    const frontTarget = capture.front ? new WebGLRenderTarget(1, 1, options) : null;
    const frontMaterial = capture.front ? back.clone() : null;
    if (frontMaterial) {
        frontMaterial.side = FrontSide;
        delete frontMaterial.defines.CAPTURE_TINT;
    }
    // A global override would erase the grooves on the internal bounce pass.
    const frontBumps = new Map();
    if (capture.front && bumps.size) {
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
        if (beyond) beyond.value = null;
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
        const width = Math.max(1, viewport.z), height = Math.max(1, viewport.w);
        target?.setSize(width, height);
        nearTarget?.setSize(width, height);
        beyondTarget?.setSize(width, height);
        peelSize.set(width, height);
        renderer.getClearColor(clearColor);
        const alpha = renderer.getClearAlpha();
        try {
            renderer.setClearColor(0, 0);
            if (target) {
                renderer.setRenderTarget(target);
                renderer.render(pass, camera);
                rear.value = target.texture;
                if (rearTint) rearTint.value = target.textures[1];
            }
            if (beyondTarget) {
                for (const pair of pairs) pair.proxy.material = pair.near;
                renderer.setRenderTarget(nearTarget);
                renderer.render(pass, camera);
                for (const pair of pairs) pair.proxy.material = pair.peel;
                renderer.setRenderTarget(beyondTarget);
                renderer.render(pass, camera);
                beyond.value = beyondTarget.texture;
                for (const pair of pairs) pair.proxy.material = pair.back;
            }
            if (frontTarget) {
                frontTarget.setSize(width, height);
                if (frontBumps.size) {
                    for (const pair of pairs) pair.proxy.material = pair.front;
                } else pass.overrideMaterial = frontMaterial;
                renderer.setRenderTarget(frontTarget);
                renderer.render(pass, camera);
                front.value = frontTarget.texture;
            }
        } finally {
            for (const pair of pairs) pair.proxy.material = pair.back;
            pass.overrideMaterial = null;
            renderer.setRenderTarget(destination);
            renderer.setClearColor(clearColor, alpha);
        }
    }
    scene.onBeforeRender = render;
    return () => {
        if (scene.onBeforeRender === render) scene.onBeforeRender = previous;
        rear.value = null;
        if (beyond) beyond.value = null;
        if (rearTint) rearTint.value = null;
        if (front) front.value = null;
        frontTarget?.dispose();
        for (const capture of frontBumps.values()) capture.dispose();
        for (const capture of bumps.values()) capture.dispose();
        for (const entry of colorMaterials.values()) {
            entry.near.dispose();
            entry.peel.dispose();
        }
        frontMaterial?.dispose();
        nearTarget?.dispose();
        beyondTarget?.dispose();
        target?.dispose();
        temple?.dispose();
        back?.dispose();
    };
}

const raySetup = /* glsl */ `
    vec3 entry = -vViewPosition;
    vec4 entryClip = projectionMatrix * vec4(entry, 1.0);
    vec2 entryUV = entryClip.xy / entryClip.w * 0.5 + 0.5;
    vec4 rear = frameRearEnabled ? textureLod(frameBack, entryUV, 0.0) : vec4(0.0);
    // One shared control. Clear acetate responds in proportion to its
    // authored tint, while dark or patterned materials use full strength.
    float density = clamp((1.0 - min(entryTint.r, min(entryTint.g, entryTint.b))) / 0.5, 0.025, 1.0);
    density *= density;
    #ifdef LUMI_TINT
        density = 1.0;
    #endif
`;

const directRay = /* glsl */ `
    // Transparent uses one unperturbed view ray.
    vec3 direction = normalize(entry);
    vec2 uv = clamp(entryUV, 0.0, 1.0);
    float straightPath = (rear.a + entry.z) / max(-direction.z, 0.001);
    bool matched = straightPath > 0.0 && straightPath < 6.0 * frameThickness &&
        dot(rear.xyz, rear.xyz) > 0.5;
    #ifdef LUMI_TINT
        #ifdef LUMI_PATTERN
            const float expectedPart = 2.0;
        #else
            const float expectedPart = 1.0;
        #endif
        matched = matched && frameRearEnabled && abs(textureLod(frameTint, uv, 0.0).a - expectedPart) < 0.05;
    #endif
    #ifdef USE_TRANSMISSION
        vec3 straightThrough = occludedFrame(textureLod(transmissionSamplerMap, uv, 0.0).rgb, uv);
    #else
        vec3 straightThrough = vec3(0.0);
    #endif
    straightThrough *= pow(sharedTransmission, density * (thicknessAttenuationEnabled && matched ? max(straightPath / frameThickness, 1.0) : 1.0));
    straightThrough *= rearColor(uv, rear, entry, direction, entryTint);
`;

const refractedRay = /* glsl */ `
    float frostAlpha = material.roughness * material.roughness;
    bool probeTransmission = useGlassTests && glassTransmissionSource == 1;
    int rearModel = useGlassTests ? glassRearModel : 0;
    bool entryReflection = useGlassTests && glassEntryReflection && !forceNativeGlass;
    vec3 entryF = EnvironmentBRDF(normal, geometryViewDir, material.specularColor,
                                 material.specularF90, material.roughness);
    // Preserve the legacy response unless the complete entry interface is requested.
    if (!entryReflection) entryF *= pow(1.0 - material.roughness, 2.0);
    // Three clamps even polished physical materials to 0.0525 for its environment map.
    int frostCount = material.roughness <= 0.0525 ? 1 : (frostAlpha < 0.09 ? 4 : 10);
    // View-space linear depth is positive in front of the camera. Refine the
    // estimated exit by looking up the rear depth along the bent ray.
    vec3 insideRay = refract(normalize(entry), normal, 1.0 / material.ior);
    vec3 coneX, coneY;
    coneAxes(dot(insideRay, insideRay) > 0.5 ? normalize(insideRay) : vec3(0.0, 0.0, 1.0), coneX, coneY);
    vec3 frostSum = vec3(0.0);
    #ifdef GRAPH_GLASS_SCENE_SAMPLE
        vec3 sceneSampleSum = vec3(0.0);
    #endif
    float validCount = 0.0;
    // Keep authored roughness for radiance filtering, but test just the center ray.
    if (singleRayGlass) frostCount = 1;
    // Zero samples selects the same native fallback as a missed rear surface.
    if (forceNativeGlass) frostCount = 0;
    for (int tap = 0; tap < frostCount; ++tap) {
        vec3 ray = insideRay;
        if (tap > 0) {
            vec2 disk = frostDisk(tap);
            ray = normalize(insideRay + (coneX * disk.x + coneY * disk.y) * frostAlpha);
        }
        vec4 tapRear = rear;
        vec2 tapUV = entryUV;
        float path = 0.0;
        bool validExit = false;
        vec3 rearOutward = vec3(0.0);
        int effectiveRearModel = rearModel;
        if (rearModel == 0) {
            path = (tapRear.a + entry.z) / max(-ray.z, 0.001);
            // Reject unrelated surfaces such as the far temple visible through a rim.
            float maxPath = frameThickness * 6.0;
            validExit = path > 0.0 && path < maxPath && dot(tapRear.xyz, tapRear.xyz) > 0.5;
            for (int i = 0; i < 2 && validExit; ++i) {
                vec4 clip = projectionMatrix * vec4(entry + ray * path, 1.0);
                vec2 uv = clip.xy / clip.w * 0.5 + 0.5;
                tapUV = uv;
                tapRear = frameRearEnabled ? textureLod(frameBack, uv, 0.0) : vec4(0.0);
                float nextPath = (tapRear.a + entry.z) / max(-ray.z, 0.001);
                validExit = all(equal(uv, clamp(uv, 0.0, 1.0))) &&
                    dot(tapRear.xyz, tapRear.xyz) > 0.9 && nextPath > 0.0 && nextPath < maxPath && abs(nextPath - path) < frameThickness;
                path = nextPath;
            }
            // Keep the measured hit/depth. The parallel-surface test replaces only
            // the rear interface orientation, including its ray-facing check.
            rearOutward = parallelRearNormal ? -normalize(normal) : tapRear.xyz;
            // Probe mode never reveals the scene just because the captured rear
            // intersection failed. Use the analytic sphere for those fragments.
            if (probeTransmission && (!validExit || dot(ray, rearOutward) <= 0.0)) {
                effectiveRearModel = 1;
            }
        }
        if (effectiveRearModel != 0) {
            validExit = glassShapeExit(effectiveRearModel, normal, ray, path, rearOutward);
            vec4 clip = projectionMatrix * vec4(entry + ray * path, 1.0);
            tapUV = clip.w > 0.001 ? clip.xy / clip.w * 0.5 + 0.5 : entryUV;
        }
        if (!validExit || dot(ray, rearOutward) <= 0.0) continue;
        vec3 inward = -normalize(rearOutward);
        vec3 outsideRay = exitRefractionEnabled ? refract(ray, inward, material.ior) : ray;
        // This deliberately ignores TIR for diagnostic purposes. Only rays
        // that fail exit refraction are affected, and use transmission alone.
        bool bypassedTIR = bypassTotalInternalReflection && exitRefractionEnabled
            && dot(outsideRay, outsideRay) <= 0.5;
        if (bypassedTIR) outsideRay = ray;
        validCount += 1.0;

        // Exit Fresnel mirrors the environment off the inside wall. Internal
        // reflection traces a further bounce and, when it hits, uses the same mix.
        vec3 rearReflection = vec3(0.0);
        bool haveReflection = false;
        #ifdef EXIT_FRESNEL
            #ifdef USE_ENVMAP
                rearReflection = getIBLRadiance(-ray, inward, material.roughness);
                haveReflection = true;
            #endif
        #endif
        #ifdef FRAME_BOUNCE
            vec3 bounce = reflect(ray, inward);
            vec3 nextNormal;
            float distanceInside;
            bool bounceHit;
            if (effectiveRearModel != 0) {
                // Continue in the same local sphere/slab, not an unrelated captured shell.
                bounceHit = glassShapeExit(effectiveRearModel, rearOutward, bounce, distanceInside, nextNormal);
            } else {
                bounceHit = traceFrame(entry + ray * path, bounce, nextNormal, distanceInside);
            }
            if (bounceHit) {
                vec3 escape = refract(bounce, -nextNormal, material.ior);
                vec3 remaining = vec3(0.0);
                #ifdef USE_ENVMAP
                    remaining = getIBLRadiance(-bounce, -nextNormal, material.roughness);
                #endif
                if (dot(escape, escape) > 0.5) {
                    float cosine = clamp(dot(escape, nextNormal), 0.0, 1.0);
                    vec3 fresnel = F_Schlick(material.specularColor, 1.0, cosine);
                    vec3 escapedLight = probeTransmission
                        ? glassProbeRadiance(escape, nextNormal, material.roughness, material.ior)
                        : exitRadiance(escape, material.roughness, material.ior);
                    remaining = mix(escapedLight, remaining, fresnel);
                }
                rearReflection = remaining * volumeAttenuation(distanceInside, attenuationColor, attenuationDistance);
                haveReflection = true;
            }
        #endif
        // A zero refracted vector means total internal reflection.
        vec3 exitLight = vec3(0.0);
        if (dot(outsideRay, outsideRay) > 0.5) {
            // Sample the peeled frame at each exit. Preserve screen alignment
            // for polished shells and ease in the displacement for rough ones.
            vec2 sampleUV = mix(entryUV, tapUV, smoothstep(0.0, 0.09, frostAlpha));
            vec3 background = probeTransmission
                ? glassProbeRadiance(outsideRay, -inward, material.roughness, material.ior)
                : sceneBehind(sampleUV, material.roughness, material.ior);
            #ifdef GRAPH_GLASS_SCENE_SAMPLE
                sceneSampleSum += background;
            #endif
            background *= pow(sharedTransmission, density * (thicknessAttenuationEnabled ? max(path / frameThickness, 1.0) : 1.0));
            // Only light crossing this interface acquires the second glass tint.
            if (effectiveRearModel != 0) {
                // No measured rear surface/texture coordinates in the local proxy.
                if (rearTintEnabled) background *= material.diffuseColor;
            } else {
                background *= rearColor(tapUV, tapRear, entry, ray, material.diffuseColor);
            }
            exitLight = background;
            if (haveReflection && !bypassedTIR) {
                float cosT = clamp(dot(outsideRay, -inward), 0.0, 1.0);
                vec3 exitF = F_Schlick(material.specularColor, 1.0, cosT);
                exitLight = mix(background, rearReflection, exitF);
            }
        } else if (haveReflection) {
            exitLight = rearReflection;
        }
        frostSum += (1.0 - entryF) * exitLight * material.diffuseColor *
            volumeAttenuation(path, attenuationColor, attenuationDistance);
    }
    if (validCount > 0.0) {
        totalDiffuse = frostSum / validCount;
        if (visualizeNativeFallback) usedCustomGlass = true;
    } else if (probeTransmission && !forceNativeGlass) {
        // Degenerate proxy ray: use one-interface probe refraction rather than
        // leaking the scene through a native transmission fallback.
        vec3 direction = dot(insideRay, insideRay) > 0.5 ? normalize(insideRay) : -normalize(normal);
        vec3 probeSample = glassProbeRadiance(direction, -normalize(normal), material.roughness, material.ior);
        totalDiffuse = (1.0 - entryF) * probeSample * material.diffuseColor * pow(sharedTransmission, density);
        #ifdef GRAPH_GLASS_SCENE_SAMPLE
            sceneSampleSum = probeSample;
        #endif
        if (rearTintEnabled) totalDiffuse *= material.diffuseColor;
        totalDiffuse *= volumeAttenuation(frameThickness, attenuationColor, attenuationDistance);
        if (visualizeNativeFallback) usedCustomGlass = true;
    } else {
        #include <transmission_fragment>
        #if defined(GRAPH_GLASS_SCENE_SAMPLE) && defined(USE_TRANSMISSION)
            sceneSampleSum = graphNativeSceneSample;
        #endif
        totalDiffuse *= pow(sharedTransmission, density);
        if (visualizeNativeFallback) usedNativeGlass = true;
    }
    #ifdef USE_ENVMAP
        // Weight the entry reflection once, independently of ray count, path
        // attenuation and rear-interface outcomes. The glass tint applies once.
        if (entryReflection) totalDiffuse += entryF * material.diffuseColor *
            getIBLRadiance(geometryViewDir, normal, material.roughness);
    #endif
    #ifdef GRAPH_GLASS_SCENE_SAMPLE
        // Use the same ray weights as Glass, before shading each ray.
        if (graphShowRadiance && useGlassTests) totalDiffuse = sceneSampleSum / max(validCount, 1.0);
    #endif
`;

const glassRay = '\n    const bool useGlassTests = true;\n' + refractedRay;
export const volumeShader = raySetup + directRay + glassRay;
function volumeShaderFor(mode) {
    if (mode !== 'volume') return raySetup + glassRay;
    return volumeShader;
}

// Cycles Layer Weight Facing. cosine is abs(N·V). Blend 0.5 skips the power, matching the unpowered curve.
export const facingBlendGlsl = /* glsl */ `
float graphFacingBlend(float cosine, float blend) {
    float curved = clamp(cosine, 0.0, 1.0);
    if (blend != 0.5) {
        float exponent = blend < 0.5 ? 2.0 * blend : 0.5 / max(1.0 - blend, 1e-5);
        curved = pow(curved, exponent);
    }
    return 1.0 - curved;
}
`;

// Function arguments isolate each glass evaluation, including its fallback
// when the screen-space trace leaves the captured frame.
export const graphRays = /* glsl */ `
vec3 graphTransparent(PhysicalMaterial material, vec3 normal, vec3 entryTint) {
    ${raySetup}
    ${directRay}
    return straightThrough;
}
vec3 graphGlass(PhysicalMaterial material, vec3 normal, vec3 geometryViewDir, vec3 attenuationColor, bool useGlassTests) {
    vec3 entryTint = material.diffuseColor;
    vec3 totalDiffuse = vec3(0.0);
    ${raySetup}
    ${refractedRay}
    return totalDiffuse;
}
`;

// Insert after the Three transmission helpers, outside main().
export const volumeFunctions = /* glsl */ `
uniform highp sampler2D frameBack;
uniform highp sampler2D frameBeyond;
uniform float frameThickness;
uniform bool frameRearEnabled;
uniform bool frameFrontEnabled;

// The environment-only path still uses Beer's law and screen projection,
// but does not need Three's transmission sampler or its render pass.
#ifndef USE_TRANSMISSION
    uniform mat4 projectionMatrix;
    uniform float attenuationDistance;
    uniform vec3 attenuationColor;
    vec3 volumeAttenuation(float distanceInside, vec3 color, float distanceLimit) {
        if (isinf(distanceLimit)) return vec3(1.0);
        return exp(log(color) / distanceLimit * distanceInside);
    }
#endif

uniform bool rearTintEnabled;
uniform bool forceNativeGlass;
uniform bool thicknessAttenuationEnabled;
uniform bool frameOverlapEnabled;
uniform bool exitRefractionEnabled;
uniform bool bypassTotalInternalReflection;
uniform bool parallelRearNormal;
uniform bool singleRayGlass;
uniform bool visualizeNativeFallback;
uniform int glassTransmissionSource; // 0 = scene, 1 = environment
uniform bool graphRgbCorrection;
uniform bool glassEntryReflection;
uniform int glassRearModel; // 0 = captured, 1 = sphere, 2 = slab
// Per-fragment flags also cover graphs with more than one Glass node.
bool usedCustomGlass = false;
bool usedNativeGlass = false;
uniform float sharedTransmission;
#ifdef LUMI_TINT
uniform highp sampler2D frameTint;
#endif
vec2 frostDisk(int tap) {
    // Center, three inner samples and a staggered outer hexagon.
    if (tap == 1) return vec2(1.0, 0.0);
    if (tap == 2) return vec2(-0.5, 0.8660254);
    if (tap == 3) return vec2(-0.5, -0.8660254);
    if (tap == 4) return vec2(0.0, 1.5);
    if (tap == 5) return vec2(1.2990381, 0.75);
    if (tap == 6) return vec2(1.2990381, -0.75);
    if (tap == 7) return vec2(0.0, -1.5);
    if (tap == 8) return vec2(-1.2990381, -0.75);
    if (tap == 9) return vec2(-1.2990381, 0.75);
    return vec2(0.0);
}
void coneAxes(vec3 dir, out vec3 x, out vec3 y) {
    vec3 up = abs(dir.y) > 0.9 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
    x = normalize(cross(up, dir));
    y = cross(dir, x);
}
// Analytic local thickness proxy, tangent to the entry surface. All distances
// are in view-space metres, matching the captured depth. The sphere uses the
// nominal thickness as diameter; the slab uses it as plane separation.
bool glassShapeExit(int model, vec3 outward, vec3 ray, out float path, out vec3 exitNormal) {
    vec3 N = normalize(outward);
    float cosine = dot(-N, ray);
    path = 0.0;
    exitNormal = -N;
    if (cosine <= 0.0001) return false;
    if (model == 1) {
        path = frameThickness * cosine;
        exitNormal = normalize(N + 2.0 * cosine * ray);
    } else {
        // Cap the diagnostic slab path at the existing six-thickness limit.
        path = frameThickness / max(cosine, 1.0 / 6.0);
    }
    return path > 0.0;
}

// IOR-dependent apparent roughness, inspired by EEVEE's probe refraction.
// For the dominant direction, softly bias the exit ray towards the normal.
vec3 glassProbeRadiance(vec3 exitRay, vec3 outward, float roughness, float ior) {
    #ifdef USE_ENVMAP
        float blur = roughness * sqrt(clamp(1.0 - 1.0 / max(ior, 1.0), 0.0, 1.0));
        float m = blur * blur;
        float smoothness = 1.0 - m;
        float weight = smoothness * (sqrt(smoothness) + m);
        vec3 direction = normalize(mix(normalize(outward), normalize(exitRay), weight));
        // Equal view and normal arguments sample precisely this direction.
        return getIBLRadiance(direction, direction, blur);
    #else
        return vec3(0.0);
    #endif
}
vec3 rearColor(vec2 uv, vec4 surface, vec3 entry, vec3 ray, vec3 constantTint) {
    // Keep the material ID buffer active for independent thickness attenuation.
    if (!rearTintEnabled || !frameRearEnabled) return vec3(1.0);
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

vec3 occludedFrame(vec3 background, vec2 uv) {
    if (!frameOverlapEnabled) return background;
    // frameBeyond is the next front face behind the nearest one. Its rgb is that
    // surface's tint, so the near shell shows another sheet of plastic over the page.
    vec4 next = textureLod(frameBeyond, clamp(uv, 0.0, 1.0), 0.0);
    if (next.a <= 0.0) return background;
    return background * next.rgb;
}
// Estimate the destination only for the chromatic residual. Do not use
// refracted/blurred Glass radiance for the straight-through closure.
vec3 graphStraightBackground(vec3 viewPosition) {
    #ifdef USE_TRANSMISSION
        if (glassTransmissionSource == 0) {
            vec4 clip = projectionMatrix * vec4(viewPosition,1.0);
            vec2 uv = clamp(0.5 + 0.5 * clip.xy / clip.w,0.0,1.0);
            return textureLod(transmissionSamplerMap,uv,0.0).rgb;
        }
    #endif
    #ifdef USE_ENVMAP
        vec3 ray = normalize(viewPosition);
        return getIBLRadiance(ray,ray,0.0);
    #else
        return vec3(0.0);
    #endif
}
vec3 sceneBehind(vec2 uv, float blur, float rayIOR) {
    float alpha = blur * blur;
    float iorScale = max(clamp(rayIOR * 2.0 - 2.0, 0.0, 1.0), 1e-4);
    #ifdef USE_TRANSMISSION
        vec3 background = getTransmissionSample(clamp(uv, 0.0, 1.0), min(alpha / iorScale, 1.0), rayIOR).rgb;
    #else
        vec3 background = vec3(0.0);
    #endif
    return occludedFrame(background, uv);
}
vec3 exitRadiance(vec3 outsideRay, float blur, float rayIOR) {
    // Project the outgoing direction onto the distant skybox. Fade to
    // the environment outside the visible transmission buffer.
    vec4 aim = projectionMatrix * vec4(outsideRay, 0.0);
    vec2 uv = aim.xy / max(aim.w, 0.001) * 0.5 + 0.5;
    vec2 edge = min(uv, 1.0 - uv);
    float visible = step(0.001, aim.w) * smoothstep(0.0, 0.04, min(edge.x, edge.y));
    // Cycles shades refraction with the squared slider. Three's transmission
    // lookup then multiplies by clamp(ior * 2 - 2, 0, 1), so cancel that scale.
    // The environment sample below keeps the unsquared slider.
    float alpha = blur * blur;
    float iorScale = max(clamp(rayIOR * 2.0 - 2.0, 0.0, 1.0), 1e-4);
    #ifdef USE_TRANSMISSION
        vec3 background = getTransmissionSample(clamp(uv, 0.0, 1.0), min(alpha / iorScale, 1.0), rayIOR).rgb;
    #else
        vec3 background = vec3(0.0);
    #endif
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
    if (!frameFrontEnabled) return false;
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

export function installVolume(material, volume, program) {
    const {scale, pattern, captureTint, key, tint, combine, uniforms, requirements, declarations = ''} = program;
    volume.frames.add(material);
    for (const kind of ['rear', 'front', 'beyond']) volume.capture[kind] ||= requirements[kind];
    if (!requirements.scene) volume.sceneFree.add(material);
    if (captureTint) {
        if (requirements.rear) volume.rearTint ??= {value: null};
        material.defines.LUMI_TINT = 1;
        if (pattern) material.defines.LUMI_PATTERN = 1;
    }
    const nativeBlend = program.transparentMode === 'native';
    const dithered = program.transparentMode === 'dithered';
    const visualization = volume.diagnostics.transparentVisualization ?? 'final';
    const radiance = visualization === 'radiance';
    const glassSceneSample = program.hasGlass && visualization === 'glass-scene-sample';
    const straightBackgroundSample = program.hasGlass && nativeBlend && visualization === 'straight-background-sample';
    const rgbCorrectionContribution = program.hasGlass && nativeBlend && visualization === 'rgb-correction-contribution';
    const frontBlendSource = program.hasGlass && nativeBlend && visualization === 'front-blend-source';
    const opacityPreview = nativeBlend && visualization === 'graph-opacity';
    const debugUsesCorrection = rgbCorrectionContribution || frontBlendSource;
    const debugUsesOpacity = opacityPreview || debugUsesCorrection;
    const unblended = radiance || glassSceneSample || straightBackgroundSample || debugUsesOpacity;
    if (glassSceneSample) material.defines.GRAPH_GLASS_SCENE_SAMPLE = 1;
    const showRadiance = {value: true};
    // Retain transmission capture for Glass, but composite Transparent against
    // the actual framebuffer. Draw both faces and test against opaque depth.
    if (nativeBlend) {
        material.userData.graphRgbBlend = true;
        material.transparent = true;
        material.depthWrite = !!volume.diagnostics.nativeDepthWrite;
        material.depthTest = true;
        material.side = DoubleSide;
        material.blending = CustomBlending;
        material.blendEquation = material.blendEquationAlpha = AddEquation;
        material.blendSrc = material.blendSrcAlpha = OneFactor;
        material.blendDst = material.blendDstAlpha = OneMinusSrcAlphaFactor;
        material.premultipliedAlpha = false;
    } else if (dithered) {
        // Accepted fragments write color and depth; discarded ones write neither.
        material.alphaHash = true;
        material.transparent = false;
        material.depthWrite = true;
        material.depthTest = true;
        material.side = DoubleSide;
        material.blending = NoBlending;
    }
    if (unblended) material.userData.graphRgbBlend = true;
    const doubleSided = material.side === DoubleSide;
    const excludeCaptureBackfaces = doubleSided && !!volume.diagnostics.excludeGlassCaptureBackfaces;
    const skipMainFrontFaces = program.hasGlass && nativeBlend && visualization === 'final' &&
        !!volume.diagnostics.skipMainFrontFaces;
    const distinguishPass = unblended || excludeCaptureBackfaces || skipMainFrontFaces;
    if (distinguishPass) {
        // Three draws transmission-buffer backfaces as BackSide. In the main
        // pass the callback runs before Three splits DoubleSide into two draws.
        material.onBeforeRender = () => { showRadiance.value = !doubleSided || material.side !== BackSide; };
    }
    material.transmission = 1;
    material.thickness = 0.003 / scale;
    material.attenuationDistance = 0.003;
    material.customProgramCacheKey = () => key
        + (volume.front ? '-bounce' : '-direct')
        + (volume.exitFresnel ? '-exit' : '')
        + (excludeCaptureBackfaces ? '-exclude-capture-backfaces' : '')
        + (skipMainFrontFaces ? '-skip-main-front' : '');
    material.onBeforeCompile = shader => {
        Object.assign(shader.uniforms, uniforms);
        if (distinguishPass) {
            shader.uniforms.graphShowRadiance = showRadiance;
            shader.fragmentShader = 'uniform bool graphShowRadiance;\n' + shader.fragmentShader;
        }
        if (excludeCaptureBackfaces || skipMainFrontFaces) {
            const captureFilter = excludeCaptureBackfaces ? 'if (!graphShowRadiance) discard;\n' : '';
            // A Three BackSide draw reverses the GPU's face winding, so its
            // back fragments can also have gl_FrontFacing == true.
            const mainFilter = skipMainFrontFaces ? `#ifndef FLIP_SIDED
                if (graphShowRadiance && gl_FrontFacing) discard;
                #endif
                ` : '';
            shader.fragmentShader = shader.fragmentShader.replace('#include <clipping_planes_fragment>',
                captureFilter + mainFilter + '#include <clipping_planes_fragment>');
        }
        if (glassSceneSample) shader.fragmentShader = 'vec3 graphNativeSceneSample;\n' + shader.fragmentShader;
        const transmissionHelpers = glassSceneSample
            ? transmissionPars.replace('vec3 attenuatedColor =', 'graphNativeSceneSample = transmittedLight.rgb;\nvec3 attenuatedColor =')
            : '#include <transmission_pars_fragment>';
        program.prepare?.(shader);
        shader.uniforms.frameBack = volume.rear;
        shader.uniforms.frameRearEnabled = {value: requirements.rear};
        shader.uniforms.frameFrontEnabled = {value: requirements.front};
        if (material.transmission === 0) {
            // Three only refreshes these uniforms for transmissive materials.
            shader.uniforms.attenuationColor = {value: material.attenuationColor};
            shader.uniforms.attenuationDistance = {value: material.attenuationDistance};
        }
        shader.uniforms.frameBeyond = volume.beyond;
        shader.uniforms.forceNativeGlass = {value: volume.diagnostics.forceNativeGlass ?? false};
        shader.uniforms.thicknessAttenuationEnabled = {value: volume.diagnostics.thicknessAttenuation ?? true};
        shader.uniforms.frameOverlapEnabled = {value: requirements.beyond};
        shader.uniforms.exitRefractionEnabled = {value: volume.diagnostics.exitRefraction ?? true};
        shader.uniforms.bypassTotalInternalReflection = {value: volume.diagnostics.bypassTIR ?? false};
        shader.uniforms.parallelRearNormal = {value: volume.diagnostics.parallelRearNormal ?? false};
        shader.uniforms.singleRayGlass = {value: volume.diagnostics.singleRayGlass ?? false};
        shader.uniforms.graphRgbCorrection = {value: volume.diagnostics.rgbTransmissionCorrection ?? true};
        shader.uniforms.glassTransmissionSource = {value: volume.diagnostics.glassTransmissionSource === 'environment' ? 1 : 0};
        shader.uniforms.glassEntryReflection = {value: volume.diagnostics.glassEntryReflection ?? false};
        shader.uniforms.glassRearModel = {value: volume.diagnostics.glassRearModel === 'sphere' ? 1 :
            volume.diagnostics.glassRearModel === 'slab' ? 2 : 0};
        shader.uniforms.visualizeNativeFallback = {value: !!volume.diagnostics.visualizeNativeFallback
            && !volume.diagnostics.disabledBsdfs?.includes('Glass')};
        shader.uniforms.rearTintEnabled = volume.rearTintEnabled;
        shader.uniforms.sharedTransmission = volume.sharedTransmission;
        if (captureTint) shader.uniforms.frameTint = volume.rearTint ?? {value: null};
        shader.uniforms.frameThickness = {value: 0.003};
        if (volume.front) shader.uniforms.frameFront = volume.front;
        shader.fragmentShader = shader.fragmentShader.replace(
            '#include <lights_physical_fragment>',
            `#include <lights_physical_fragment>
            float glassWeight = 1.0 - clamp(abs(dot(normal, normalize(vViewPosition))), 0.0, 1.0);
            ${material.clearcoat ? 'material.clearcoat *= glassWeight;' : ''}`
        ).replace(
            '#include <transmission_fragment>',
            program.evaluate ?? `vec3 entryTint = ${tint};
            ${volumeShaderFor(program.transparentMode)}
            ${combine}
            #ifdef USE_TRANSMISSION
                material.transmissionAlpha = 1.0;
            #endif`
        ).replace(
            // Insert helpers last. They contain their own transmission fallback.
            '#include <transmission_pars_fragment>',
            transmissionHelpers + '\n' + (volume.front ? '#define FRAME_BOUNCE\n' : '') +
                (volume.exitFresnel ? '#define EXIT_FRESNEL\n' : '') +
                declarations + '\n' + volumeFunctions + (program.functions ?? '')
        ).replace(
            // Use display-space colors after ordinary lighting/tone mapping.
            // Materials that never evaluate a Glass node retain their output.
            '#include <dithering_fragment>',
            `#include <dithering_fragment>
            if (visualizeNativeFallback && (usedNativeGlass || usedCustomGlass)) {
                gl_FragColor.rgb = usedNativeGlass
                    ? (usedCustomGlass ? vec3(1.0, 0.8, 0.1) : vec3(1.0, 0.13, 0.15))
                    : vec3(0.1, 0.85, 0.25);
            }`
        );
        // totalDiffuse holds the graph result before Three applies native clearcoat.
        // Show the linear source term before opacity normalization and destination blending.
        const debugColor = opacityPreview ? 'vec3(graphOpacity)' :
            frontBlendSource ? 'outgoingLight + graphRgbContribution' :
            rgbCorrectionContribution ? 'graphRgbContribution' :
            straightBackgroundSample ? 'graphStraightBackground(-vViewPosition)' :
            glassSceneSample ? 'totalDiffuse' : 'outgoingLight';
        const debugOutput = `gl_FragColor = vec4(max(${debugColor}, vec3(0.0)), 1.0);`;
        const output = final => unblended ? `if (graphShowRadiance) { ${debugOutput} } else {\n${final}\n}` : final;
        if (unblended) {
            shader.uniforms.visualizeNativeFallback.value = false;
            if (!nativeBlend && !dithered) {
                shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>',
                    output('#include <opaque_fragment>'));
            }
        }
        if (nativeBlend || dithered) {
            // Both modes reduce RGB transmittance only at the output boundary.
            const opacity = `#ifdef USE_CLEARCOAT
                    graphTransmittance *= (1.0 - material.clearcoat * Fcc);
                #endif
                float graphOpacity = 1.0 - clamp(dot(graphTransmittance, vec3(1.0/3.0)), 0.0, 1.0);`;
            if (dithered) {
                // Move Three's alpha hash after graph opacity evaluation, retaining
                // its object-position hash. Normalize accepted radiance before tone mapping.
                shader.fragmentShader = shader.fragmentShader
                    .replace('#include <alphahash_fragment>', '')
                    .replace('#include <opaque_fragment>', output(`${opacity}
                        diffuseColor.a = graphOpacity;
                        #include <alphahash_fragment>
                        gl_FragColor = vec4(outgoingLight / max(graphOpacity, 1e-6), 1.0);`));
            } else {
                // Backfaces can be drawn into Three's transmission buffer.
                // Keep those draws unchanged when visualizing the front surface.
                const debugValue = visualization === 'transmittance'
                    ? 'clamp(graphTransmittance, 0.0, 1.0)' : null;
                const rgbOpacity = `
                    // Hardware alpha blend can carry one scalar transmittance.
                    // Keep its minimum channel on the actual framebuffer and
                    // add only the missing chromatic contribution from the
                    // already-captured opaque scene or the HDR probe.
                    vec3 graphT = clamp(graphTransmittance,0.0,1.0);
                    float graphMinT = min(graphT.r,min(graphT.g,graphT.b));
                    vec3 graphResidual = graphT - vec3(graphMinT);
                    bool graphHasCorrection = graphRgbCorrection && max(graphResidual.r,max(graphResidual.g,graphResidual.b)) > 1e-4;
                    if (graphHasCorrection) graphOpacity = 1.0 - graphMinT;
                `;
                const correction = `
                    vec3 graphRgbContribution = vec3(0.0);
                    if (graphHasCorrection)
                        graphRgbContribution = graphResidual * graphStraightBackground(-vViewPosition);
                `;
                // Map unassociated radiance, then associate once in display space;
                // exact only for neutral T in a linear, non-tone-mapped target.
                shader.fragmentShader = shader.fragmentShader.replace(
                    '#include <opaque_fragment>',
                    `${opacity}
                    ${debugValue ? `vec3 graphDebugValue = ${debugValue};` : ''}
                    ${debugUsesOpacity ? rgbOpacity : ''}
                    ${debugUsesCorrection ? correction : ''}
                    ${output(`
                    ${debugUsesOpacity ? '' : rgbOpacity}
                    ${debugUsesCorrection ? '' : correction}
                    outgoingLight += graphRgbContribution;
                    gl_FragColor = vec4(graphOpacity > 1e-6 ? outgoingLight / graphOpacity : outgoingLight, graphOpacity);
                    ${debugValue ? 'if (gl_FrontFacing) gl_FragColor = vec4(graphDebugValue, 1.0);' : ''}`)}`
                ).replace(
                    '#include <premultiplied_alpha_fragment>',
                    `if (${unblended ? '!graphShowRadiance && ' : ''}${debugValue ? '!gl_FrontFacing && ' : ''}graphOpacity > 1e-6) gl_FragColor.rgb *= graphOpacity;`
                );
            }
        }
    };
}
