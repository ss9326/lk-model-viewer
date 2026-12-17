// Validate reachable sockets and produce a typed, dependency-ordered DAG.
// No renderer objects or shader source are accepted from graph data.
const types = {
    Facing: ['float', {}],
    FresnelLevels: ['float', {f0: 'unit', low: 'unit', high: 'unit'}],
    Image: ['color', {source: 'texture', scale: 'vec2', offset: 'vec2'}],
    BumpNormal: ['normal', {height: 'float', distance: 'positive', strength: 'unit'}],
    Transparent: ['surface', {color: 'color', rearColor: 'color', captureTint: 'bool'}],
    Glass: ['surface', {color: 'color', ior: 'ior', roughness: 'unit',
        attenuation: 'rgb', clearcoat: 'unit', coatRoughness: 'unit'}],
    Glossy: ['surface', {color: 'color', roughness: 'unit'}],
    Emission: ['surface', {color: 'color', strength: 'positive'}],
    Mix: ['surface', {factor: 'float', a: 'surface', b: 'surface'}],
    Bump: ['surface', {surface: 'surface', distance: 'positive', strength: 'unit'}],
    GradientCoating: ['surface', {top: 'rgb', bottom: 'rgb', minY: 'number', maxY: 'number',
        offset: 'number', slope: 'number', gloss: 'unit', reflection: 'unit', highlight: 'unit'}],
    ClearPad: ['surface', {ior: 'ior', color: 'rgb', roughness: 'unit'}],
    CoatedLens: ['surface', {}],
    Metal: ['surface', {color: 'color', roughness: 'unit'}],
    Diffuse: ['surface', {color: 'color', opacity: 'unit'}]
};
for (const type of ['Glass', 'Glossy', 'Metal', 'Diffuse', 'Facing']) {
    types[type][1].normal = 'normal';
}
const defaults = {
    Image: {scale: [1, 1], offset: [0, 0]},
    Diffuse: {opacity: 1},
    Glass: {attenuation: [1, 1, 1], clearcoat: 0, coatRoughness: 0},
    Transparent: {captureTint: false}
};
const positive = v => Number.isFinite(v) && v >= 0;
const unit = v => positive(v) && v <= 1;
const rgb = v => Array.isArray(v) && v.length === 3 && v.every(positive);
const literal = {
    number: Number.isFinite, unit, float: unit, positive, rgb, color: rgb, bool: v => typeof v === 'boolean',
    ior: v => Number.isFinite(v) && v >= 1, texture: v => ['map', 'emissiveMap', 'bumpMap', 'normalMap', 'roughnessMap', 'metalnessMap', 'alphaMap'].includes(v),
    vec2: v => Array.isArray(v) && v.length === 2 && v.every(Number.isFinite)
};

export function compileGraph(graph) {
    if (graph.version !== 1 || !graph.nodes) throw Error('Unsupported material graph');
    const order = [], done = new Map(), visiting = new Set();
    function visit(ref, expected, path) {
        if (literal[expected]?.(ref)) return ref;
        const id = ref?.node;
        if (typeof id !== 'string' || !Object.hasOwn(graph.nodes, id)) {
            throw Error('Missing or invalid ' + expected + ' at ' + path);
        }
        if (visiting.has(id)) throw Error('Cycle at ' + id);
        const {type, inputs = {}} = graph.nodes[id];
        if (!Object.hasOwn(types, type)) throw Error('Unknown node ' + type);
        const [primary, sockets] = types[type];
        const channel = ref.output ?? primary;
        const component = type === 'Image' && ['r', 'g', 'b', 'alpha'].includes(channel);
        if (!component && channel !== primary) throw Error('Unknown output ' + type + '.' + channel);
        const output = component ? 'float' : primary;
        const numeric = output === 'float' && ['unit', 'positive'].includes(expected) &&
            !['Bump', 'ClearPad', 'GradientCoating'].includes(path.split('.')[0]);
        if (!numeric && output !== expected) throw Error('Expected ' + expected + ' at ' + path);
        // Keep a single sampled Image even when several channels are consumed.
        const select = node => component ? {type: 'Channel', image: node, channel} : node;
        if (done.has(id)) return select(done.get(id));
        visiting.add(id);
        for (const key of Object.keys(inputs)) {
            if (!Object.hasOwn(sockets, key)) throw Error('Unknown socket ' + type + '.' + key);
        }
        const values = {...defaults[type], ...inputs};
        const args = {};
        for (const [name, kind] of Object.entries(sockets)) {
            if (kind === 'normal' && values[name] === undefined) continue;
            args[name] = visit(values[name], kind, type + '.' + name);
        }
        const node = {type, inputs: args, index: order.length};
        visiting.delete(id);
        done.set(id, node);
        order.push(node);
        return select(node);
    }
    const root = visit(graph.surface, 'surface', 'surface');
    const composites = ['CoatedLens', 'GradientCoating', 'ClearPad'];
    if (order.some(n => n !== root && (composites.includes(n.type) || n.type === 'Bump'))) {
        throw Error('Whole-material node inside Mix. Use BumpNormal for a normal socket.');
    }
    const all = type => order.filter(n => n.type === type);
    const images = all('Image');
    const glasses = all('Glass');
    const clears = all('Transparent');
    const emissions = all('Emission');
    const glass = glasses[0]?.inputs;
    const transparent = clears[0]?.inputs;
    const emission = emissions[0]?.inputs;
    const image = images[0]?.inputs;
    const bump = root.type === 'Bump' ? root.inputs : undefined;
    const volume = !!(glasses.length || clears.length || all('Diffuse').some(n => n.inputs.opacity !== 1));
    const dynamic = order.some(n => n.inputs.normal || Object.entries(n.inputs).some(
        ([key, value]) => ['positive', 'unit'].includes(types[n.type][1][key]) && value?.type
    ));
    const standalone = composites.includes(root.type) ||
        (['Metal', 'Diffuse'].includes(root.type) && !dynamic && !images.length);
    // Three's built-in lighting path is exact for the original single-volume
    // graphs. Only use it when every texture consumer shares that same sample.
    const sharedMap = !images.length || (images.length === 1 && transparent &&
        image.scale.every(x => x === 1) && image.offset.every(x => x === 0) &&
        [glass?.color, transparent.color, transparent.rearColor, emission?.color]
            .filter(Boolean).every(v => v === images[0]) &&
        !order.some(n => n.type === 'Glossy' && n.inputs.color.type));
    const independent = !standalone && (!glass || glasses.length > 1 || clears.length > 1 ||
        emissions.length > 1 || !sharedMap || dynamic ||
        order.some(n => ['Metal', 'Diffuse', 'BumpNormal'].includes(n.type) ||
            n.inputs.factor?.type === 'Channel'));
    return {root, order, images, volume, standalone, independent, glass, transparent, emission, image, bump};
}
