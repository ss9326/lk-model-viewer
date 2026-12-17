import { RepeatWrapping, ClampToEdgeWrapping, MirroredRepeatWrapping, NearestFilter, NearestMipmapNearestFilter, LinearFilter, LinearMipmapLinearFilter, SRGBColorSpace, NoColorSpace } from 'three/src/constants.js';

export function configureSampler(map, p) {
    map.wrapS = map.wrapT = {REPEAT: RepeatWrapping, EXTEND: ClampToEdgeWrapping,
        CLIP: ClampToEdgeWrapping, MIRROR: MirroredRepeatWrapping}[p.wrap];
    map.magFilter = p.filter === 'Closest' ? NearestFilter : LinearFilter;
    map.minFilter = p.filter === 'Closest' ? NearestMipmapNearestFilter : LinearMipmapLinearFilter;
    map.needsUpdate = true;
}

export function materialTextures(m, source, graph, textures, plan) {
    // Clone parser-owned textures so Graph never mutates Original's samplers.
    const maps = Object.create(source);
    for (const [slot, texture] of Object.entries(textures ?? {})) {
        const map = texture.clone();
        map.colorSpace = graph.textures[slot].colorSpace === 'srgb' ? SRGBColorSpace : NoColorSpace;
        maps[slot] = map;
        m.addEventListener('dispose', () => map.dispose());
    }
    if (plan.images.some(n => !maps[n.inputs.source]?.isTexture ||
        (textures?.[n.inputs.source] && (graph.textures?.[n.inputs.source]?.texCoord ?? 0) !== n.inputs.texCoord)) ||
        (plan.bump && !textures?.bumpMap)) {
        m.dispose();
        throw Error('Missing graph texture for ' + source.name);
    }
    for (const n of plan.images) if (Object.hasOwn(maps, n.inputs.source)) configureSampler(maps[n.inputs.source], n.inputs);
    return maps;
}
