import { graphMaterial } from './rendering/material.js';
import { captureFrameSurfaces } from './rendering/volume.js';
// Match the Three.js revision inside the vendored model-viewer bundle (r174).
import { MeshPhysicalMaterial } from 'three/src/materials/MeshPhysicalMaterial.js';

export { embeddedGraphs, modelScale } from './graph/embedded.js';

// Viewer calibration only, independent of the artist's emission and surface tint.
const sharedTransmission = {value: 0.25};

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
    let needsLinearBlend = false;
    function restore() {
        release?.();
        release = undefined;
        needsLinearBlend = false;
        for (const { mesh, original } of meshes) mesh.material = original;
        for (const variants of replacements.values()) {
            for (const variant of variants.values()) variant.dispose();
        }
        replacements.clear();
    }
    return {
        restore,
        get needsLinearBlend() { return needsLinearBlend; },
        setRearTint(enabled) {
            rearTintEnabled.value = enabled;
        },
        apply(mode = 'graph', internalReflection = false, exitFresnel = false, diagnostics = {}) {
            restore();
            if (mode !== 'graph') return mode === 'original';
            const volume = { sharedTransmission, rearTintEnabled, frames: new Set(), capture: {rear: false, front: false, beyond: false}, sceneFree: new Set(), rear: {value: null},
                beyond: {value: null},
                front: internalReflection ? {value: null} : null, exitFresnel: !!exitFresnel, diagnostics };
            for (const { mesh, original } of meshes) {
                const swap = source => {
                    const entry = resolve?.(mesh, source);
                    if (!entry) return source;
                    if (!replacements.has(source)) replacements.set(source, new Map());
                    const variants = replacements.get(source);
                    if (!variants.has(entry)) {
                        variants.set(entry, graphMaterial(source, entry, scale, Physical ?? MeshPhysicalMaterial, volume));
                    }
                    const result = variants.get(entry);
                    needsLinearBlend ||= !!(result.userData.graphRgbBlend || result.transparent);
                    return result;
                };
                mesh.material = Array.isArray(original) ? original.map(swap) : swap(original);
            }
            // Three creates its own scene transmission buffer whenever *any*
            // transmissive draw exists. Only remove the transmission flag when
            // no material in the scene needs that buffer. Otherwise retain the
            // existing render queues and DoubleSide back-face capture behavior.
            let sceneTransmissionNeeded = false;
            const check = object => {
                if ([object.material].flat().some(m => m?.transmission > 0 && !volume.sceneFree.has(m))) {
                    sceneTransmissionNeeded = true;
                }
            };
            root.traverse(check);
            scene?.traverse(check);
            if (!sceneTransmissionNeeded) {
                for (const material of volume.sceneFree) material.transmission = 0;
            }
            if (scene && Object.values(volume.capture).some(Boolean)) {
                release = captureFrameSurfaces(scene, meshes, volume);
            }
            if (replacements.size) return true;
            restore();
            return false;
        }
    };
}
