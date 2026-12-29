import { types } from './nodes.js';
import { parseGraph, composites } from './parser.js';

// Select the rendering strategy for a validated graph.
export function compileGraph(graph) {
    const {root, order} = parseGraph(graph);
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
    const principled = all('Principled');
    // A single Principled surface (or white Transparent alpha mix) can retain Three's
    // complete native lighting pipeline, without allocating volume-capture targets.
    const whiteClear = n => n.type === 'Transparent' && Array.isArray(n.inputs.color) &&
        n.inputs.color.every(x => x === 1) && Array.isArray(n.inputs.rearColor) &&
        n.inputs.rearColor.every(x => x === 1);
    const nativeRoot = root.type === 'Principled' ? root : root.type === 'Mix' &&
        (root.inputs.a.type === 'Principled' && whiteClear(root.inputs.b) ? root.inputs.a :
         root.inputs.b.type === 'Principled' && whiteClear(root.inputs.a) ? root.inputs.b : null);
    const nativeNormal = nativeRoot?.inputs?.normal;
    const nativeNormalImage = nativeNormal?.inputs.color ?? nativeNormal?.inputs.height?.image ??
        nativeNormal?.inputs.height?.inputs?.color;
    const directNormal = !!nativeNormal && (
        ['NormalMap','BumpNormal'].includes(nativeNormal.type) && nativeNormalImage?.type === 'Image' && nativeNormalImage.inputs.wrap !== 'CLIP' &&
        !nativeNormal.inputs.normal && typeof nativeNormal.inputs.strength === 'number' &&
        (nativeNormal.type !== 'BumpNormal' || (nativeNormal.inputs.height.type === 'Channel' &&
        nativeNormal.inputs.height.channel === 'r' && typeof nativeNormal.inputs.distance === 'number')));
    const native = nativeRoot && !order.some(n =>
        ['Facing','Fresnel','FresnelLevels','LayerFresnel'].includes(n.type)) &&
        ['ior','transmission','coat','coatRoughness','specular'].every(k => typeof nativeRoot.inputs[k] === 'number')
        ? {node: nativeRoot, mix: root.type === 'Mix' ? root : null, normalImage: directNormal ? nativeNormalImage : null} : null;
    // A graph containing only Transparent closures is an RGB filter, not a volume.
    const pureTransparent = clears.length > 0 && order.every(n =>
        types[n.type][0] !== 'surface' || ['Transparent', 'Mix', 'Add', 'Bump'].includes(n.type));
    const volume = !pureTransparent && !native && !!(glasses.length || clears.length || all('Diffuse').some(n => n.inputs.opacity !== 1) ||
        principled.some(n => n.inputs.transmission !== 0 || n.inputs.alpha !== 1));
    const dynamic = order.some(n => n.inputs.normal || Object.entries(n.inputs).some(
        ([key, value]) => ['positive', 'unit', 'ior'].includes(types[n.type][1][key]) && value?.type
    ));
    const standalone = composites.includes(root.type) ||
        (['Glossy', 'Diffuse'].includes(root.type) && Array.isArray(root.inputs.color) && !dynamic && !images.length);
    // Three's built-in lighting path is exact for the original single-volume
    // graphs. Only use it when every texture consumer shares that same sample.
    const sharedMap = !images.length || (images.length === 1 && transparent &&
        image.scale.every(x => x === 1) && image.offset.every(x => x === 0) && image.rotation === 0 && image.wrap === 'REPEAT' && image.texCoord === 0 &&
        [glass?.color, transparent.color, transparent.rearColor, emission?.color]
            .filter(Boolean).every(v => v === images[0]) &&
        !order.some(n => n.type === 'Glossy' && n.inputs.color.type));
    const independent = !standalone && (!glass || glasses.length > 1 || clears.length > 1 ||
        emissions.length > 1 || !sharedMap || dynamic ||
        order.some(n => !['Image','Facing','FresnelLevels','Transparent','Glass','Glossy','Emission','Mix','Bump'].includes(n.type) ||
            n.inputs.factor?.type === 'Channel'));
    return {root, order, images, pureTransparent, volume, standalone, independent, native, glass, transparent, emission, image, bump};
}
