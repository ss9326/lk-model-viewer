// Legacy unitless models use a 124 mm reference width. This affects framing
// in both Original and Graph, independently of graph availability.
const widths = new Map([['246707', 5.108], ['246450', 9.0632], ['247173', 5.0752]]);
export function modelScale(name) {
    return widths.has(name) ? 0.124 / widths.get(name) : 1;
}

export async function embeddedGraphs({parser, correlatedSceneGraph} = {}) {
    const json = parser?.json;
    const data = json?.asset?.extras?.lkEyewear;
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
                    texCoord !== 0 || !['linear', 'srgb'].includes(colorSpace)) {
                    throw Error('Unsupported eyewear texture ' + slot);
                }
                textures[slot] = await parser.getDependency('texture', textureIndex);
                if (!textures[slot]?.isTexture) throw Error('Missing eyewear texture ' + slot);
            }
            entries.set(graph, {graph: definition, textures});
        }
        bindings.set(key, entries.get(graph));
    }
    return mesh => {
        // model-viewer drops primitive indices from the cloned correlation
        // map, but preserves the loader's original association in userData.
        const ref = mesh.userData.associations ?? correlatedSceneGraph?.threeObjectMap.get(mesh);
        return bindings.get(ref?.meshes + '/' + ref?.primitives);
    };
}
