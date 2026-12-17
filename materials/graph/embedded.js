import overrides from '../graph-overrides.json' with { type: 'json' };

// Unitless Blender exports are several units wide. A finished frame is about
// 124 mm across, so scale those to metres. glTF is Y-up, and the temple-to-temple
// width is X. Files that are already near real size are left unchanged.
const FRAME_WIDTH = 0.124;
const REAL_FRAME_LIMIT = 0.25;
export function modelScale(json) {
    let min = Infinity, max = -Infinity;
    for (const mesh of json?.meshes ?? []) {
        for (const primitive of mesh.primitives ?? []) {
            const box = json.accessors?.[primitive.attributes?.POSITION];
            if (!box?.min || !box?.max) continue;
            min = Math.min(min, box.min[0]);
            max = Math.max(max, box.max[0]);
        }
    }
    const width = max - min;
    if (!Number.isFinite(width) || width <= REAL_FRAME_LIMIT) return 1;
    return FRAME_WIDTH / width;
}

// Overrides use Blender material names because primitive order can differ across exports.
function overrideGraphs(json, override) {
    const bindings = [];
    const used = new Set();
    json.meshes.forEach(({primitives}, mesh) => {
        primitives.forEach(({material}, primitive) => {
            const graph = json.materials?.[material]?.name;
            if (!Object.hasOwn(override.materials, graph)) return;
            bindings.push({mesh, primitive, graph});
            used.add(graph);
        });
    });
    if (used.size === Object.keys(override.materials).length) return {...override, bindings};
}

export async function embeddedGraphs({parser, correlatedSceneGraph} = {}, sku) {
    const json = parser?.json;
    const override = json && Object.hasOwn(overrides, sku) ? overrideGraphs(json, overrides[sku]) : undefined;
    const data = override ?? json?.asset?.extras?.lkEyewear;
    if (!data) return;
    if (data.schemaMajor !== 1) throw Error('Unsupported eyewear schema ' + data.schemaMajor);

    const entries = new Map();
    const bindings = new Map();
    for (const {mesh, primitive, graph} of data.bindings) {
        const key = mesh + '/' + primitive;
        if (!Number.isInteger(mesh) || !Number.isInteger(primitive) ||
            !json.meshes[mesh]?.primitives[primitive] || bindings.has(key) ||
            !Object.hasOwn(data.materials, graph)) throw Error('Invalid eyewear binding ' + key);
        if (!entries.has(graph)) {
            const definition = data.materials[graph];
            const textures = Object.create(null);
            for (const [slot, spec] of Object.entries(definition.textures ?? {})) {
                const {textureIndex, texCoord = 0, colorSpace} = spec;
                if (!Number.isInteger(textureIndex) || !json.textures?.[textureIndex] ||
                    !Number.isInteger(texCoord) || texCoord < 0 || texCoord > 3 || !['linear', 'srgb'].includes(colorSpace)) {
                    throw Error('Unsupported eyewear texture ' + slot);
                }
                textures[slot] = await parser.getDependency('texture', textureIndex);
                if (!textures[slot]?.isTexture) throw Error('Missing eyewear texture ' + slot);
            }
            entries.set(graph, {graph: definition, textures});
        }
        const entry = entries.get(graph);
        for (const spec of Object.values(entry.graph.textures ?? {})) {
            const uv = spec.texCoord ?? 0;
            if (uv > 0 && !Object.hasOwn(json.meshes[mesh].primitives[primitive].attributes ?? {}, 'TEXCOORD_' + uv))
                throw Error('Missing texture UV' + uv);
        }
        bindings.set(key, entry);
    }
    return mesh => {
        // model-viewer drops primitive indices from the cloned correlation
        // map, but preserves the loader's original association in userData.
        const ref = mesh.userData.associations ?? correlatedSceneGraph?.threeObjectMap.get(mesh);
        return bindings.get(ref?.meshes + '/' + ref?.primitives);
    };
}
