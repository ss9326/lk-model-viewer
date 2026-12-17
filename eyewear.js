import { graphMaterial } from './materials/three.js';
import { captureFrameSurfaces, volumeFunctions, volumeShader } from './frame-volume.js';
// Match the Three.js revision inside the vendored model-viewer bundle (r174).
import { MeshPhysicalMaterial } from 'three/src/materials/MeshPhysicalMaterial.js';

const coating = /* glsl */ `
vec3 eyewearCoating(float c) {
    // Dielectric Fresnel is the coordinate into the Blender LENSES color ramp.
    const float eta2 = 1.25 * 1.25;
    float t = sqrt(eta2 - 1.0 + c*c);
    float s = (c-t) / (c+t);
    float p = (eta2*c-t) / (eta2*c+t);
    float f = 0.5 * (s*s + p*p);
    vec3 rgb = vec3(0.0, 0.19549, 0.2);
    rgb = mix(rgb, vec3(0.08972, 0.23309, 0.31148), clamp((f-0.00455)/0.01136, 0.0, 1.0));
    rgb = mix(rgb, vec3(0.26826, 0.28873, 0.46472), clamp((f-0.01591)/0.175, 0.0, 1.0));
    rgb = mix(rgb, vec3(0.68239, 0.39247, 0.7), clamp((f-0.19091)/0.21818, 0.0, 1.0));
    rgb = mix(rgb, vec3(0.7, 0.45361, 0.61299), clamp((f-0.40909)/0.45, 0.0, 1.0));
    return mix(vec3(max(rgb.r, max(rgb.g, rgb.b))), rgb, 0.5);
}
`;

const reflection = /* glsl */ `
    float cosine = clamp(abs(dot(normal, geometryViewDir)), 0.0, 1.0);
    float facing = 1.0 - cosine;
    vec3 reflected = vec3(0.0);
    #ifdef USE_ENVMAP
        reflected = getIBLRadiance(geometryViewDir, normal, 0.0);
    #endif
`;

const lens = /* glsl */ `
    // Clear coatings have little absorption. Use their normal-incidence
    // opacity as the response exponent and preserve reflected radiance.
    float coatingAlpha = 0.025 + 0.25 * facing;
    diffuseColor.a = 1.0 - (1.0 - coatingAlpha) * pow(sharedTransmission, 0.025);
    outgoingLight = reflected * eyewearCoating(cosine) * (coatingAlpha / diffuseColor.a);
`;

function coatLens(material, volume) {
    material.transparent = true;
    material.depthWrite = false;
    material.customProgramCacheKey = () => 'eyewear-lens';
    material.onBeforeCompile = shader => {
        // Keep Three's normal handling, filtered environment, tone mapping and output encoding.
        shader.uniforms.sharedTransmission = volume.sharedTransmission;
        shader.fragmentShader = 'uniform float sharedTransmission;\n' + coating + shader.fragmentShader.replace(
            '#include <opaque_fragment>',
            reflection + lens + '\n#include <opaque_fragment>'
        );
    };
}

// Viewer calibration only, independent of the artist's emission and surface tint.
const sharedTransmission = {value: 0.25};
function installVolume(material, volume, program) {
    const {scale, pattern, captureTint, key, tint, combine, uniforms, declarations = ''} = program;
    volume.frames.add(material);
    if (captureTint) {
        volume.rearTint ??= {value: null};
        material.defines.LUMI_TINT = 1;
        if (pattern) material.defines.LUMI_PATTERN = 1;
    }
    material.transmission = 1;
    material.thickness = 0.003 / scale;
    material.attenuationDistance = 0.003;
    material.customProgramCacheKey = () => key + (volume.front ? '-bounce' : '-direct');
    material.onBeforeCompile = shader => {
        Object.assign(shader.uniforms, uniforms);
        program.prepare?.(shader);
        shader.uniforms.frameBack = volume.rear;
        shader.uniforms.rearTintEnabled = volume.rearTintEnabled;
        shader.uniforms.sharedTransmission = volume.sharedTransmission;
        if (captureTint) shader.uniforms.frameTint = volume.rearTint;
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
            ${volumeShader}
            ${combine}
            material.transmissionAlpha = 1.0;`
        ).replace(
            // Insert helpers last. They contain their own transmission fallback.
            '#include <transmission_pars_fragment>',
            '#include <transmission_pars_fragment>\n' + (volume.front ? '#define FRAME_BOUNCE\n' : '') +
                declarations + '\n' + volumeFunctions + (program.functions ?? '')
        );
    };
}

// Keep exact material references so switching back also restores the GLB maps and extensions.
export function bindModel(root, resolve, scene, scale = 1) {
    const meshes = [];
    let Physical;
    root.traverse(mesh => {
        if (!mesh.isMesh) return;
        const original = mesh.material;
        meshes.push({ mesh, original });
        for (const material of [original].flat()) {
            if (material.isMeshPhysicalMaterial) Physical = material.constructor;
        }
    });
    const rearTintEnabled = {value: true};
    const replacements = new Map();
    let release;
    function restore() {
        release?.();
        release = undefined;
        for (const { mesh, original } of meshes) mesh.material = original;
        for (const variants of replacements.values()) {
            for (const variant of variants.values()) variant.dispose();
        }
        replacements.clear();
    }
    return {
        restore,
        setRearTint(enabled) {
            rearTintEnabled.value = enabled;
        },
        apply(mode = 'graph', internalReflection = false) {
            restore();
            if (mode !== 'graph') return mode === 'original';
            const volume = { sharedTransmission, rearTintEnabled, frames: new Set(), rear: {value: null}, front: internalReflection ? {value: null} : null };
            for (const { mesh, original } of meshes) {
                const swap = source => {
                    const entry = resolve?.(mesh, source);
                    if (!entry) return source;
                    if (!replacements.has(source)) replacements.set(source, new Map());
                    const variants = replacements.get(source);
                    if (!variants.has(entry)) {
                        variants.set(entry, graphMaterial(source, entry, scale, Physical ?? MeshPhysicalMaterial, volume, coatLens, installVolume));
                    }
                    return variants.get(entry);
                };
                mesh.material = Array.isArray(original) ? original.map(swap) : swap(original);
            }
            if (scene && volume.frames.size) {
                release = captureFrameSurfaces(scene, meshes, volume);
            }
            if (replacements.size) return true;
            restore();
            return false;
        }
    };
}
