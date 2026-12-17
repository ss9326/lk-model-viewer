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
        apply(mode = 'graph', internalReflection = false, exitFresnel = false, diagnostics = {}) {
            restore();
            if (mode !== 'graph') return mode === 'original';
            const volume = { sharedTransmission, rearTintEnabled, frames: new Set(), rear: {value: null},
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
