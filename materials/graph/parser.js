import { types, defaults, literal } from './nodes.js';

export const composites = ['CoatedLens', 'GradientCoating', 'ClearPad'];

// Validate reachable sockets and produce a typed, dependency-ordered DAG.
// No renderer objects or shader source are accepted from graph data.
export function parseGraph(graph) {
    if (graph.version !== 1 || !graph.nodes) throw Error('Unsupported material graph');
    const order = [], done = new Map(), visiting = new Set();
    function visit(ref, expected, path) {
        if (literal[expected]?.(ref)) return ref;
        const id = ref?.node;
        if (typeof id !== 'string' || !Object.hasOwn(graph.nodes, id)) {
            throw Error('Missing or invalid ' + expected + ' at ' + path);
        }
        if (visiting.has(id)) throw Error('Cycle at ' + id);
        const {type: sourceType, inputs = {}} = graph.nodes[id];
        // Legacy v1 exports named root Glossy BSDF Metal. Normalize at the boundary.
        const type = sourceType === 'Metal' ? 'Glossy' : sourceType;
        if (!Object.hasOwn(types, type)) throw Error('Unknown node ' + type);
        const [primary, sockets] = types[type];
        const channel = ref.output ?? primary;
        const component = type === 'Image' && ['r', 'g', 'b', 'alpha'].includes(channel);
        if (!component && channel !== primary) throw Error('Unknown output ' + type + '.' + channel);
        const output = component ? 'float' : primary;
        const numeric = output === 'float' && ['unit', 'positive', 'scalar', 'ior'].includes(expected) &&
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
    if (order.some(n => n !== root && (composites.includes(n.type) || n.type === 'Bump'))) {
        throw Error('Whole-material node inside Mix. Use BumpNormal for a normal socket.');
    }
    return {root, order};
}
