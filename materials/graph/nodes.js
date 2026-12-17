// Supported graph node types, socket defaults and literal validation.
export const types = {
    Math: ['float', {operation: 'mathOp', a: 'scalar', b: 'scalar', clamp: 'bool'}],
    Fresnel: ['float', {ior: 'ior'}],
    LayerFresnel: ['float', {blend: 'unit'}],
    Luminance: ['float', {color: 'color'}],
    Splat: ['color', {value: 'scalar'}],
    SeparateColor: ['float', {color: 'color', channel: 'channel'}],
    Invert: ['color', {color: 'color', factor: 'float'}],
    ColorRamp: ['color', {factor: 'scalar', stops: 'stops', interpolation: 'interpolation'}],
    HueSaturation: ['color', {color: 'color', hue: 'scalar', saturation: 'scalar', value: 'scalar', factor: 'float'}],
    ColorMix: ['color', {operation: 'colorOp', a: 'color', b: 'color', factor: 'float', clamp: 'bool'}],
    NormalMap: ['normal', {color: 'color', strength: 'positive'}],
    Principled: ['surface', {baseColor: 'color', metallic: 'unit', roughness: 'unit',
        ior: 'ior', alpha: 'unit', emission: 'color', emissionStrength: 'positive',
        transmission: 'unit', coat: 'unit', coatRoughness: 'unit', specular: 'unit'}],
    Add: ['surface', {a: 'surface', b: 'surface'}],
    Translucent: ['surface', {color: 'color'}],
    Facing: ['float', {blend: 'unit'}],
    FresnelLevels: ['float', {f0: 'unit', low: 'unit', high: 'unit'}],
    Image: ['color', {source: 'texture', scale: 'vec2', offset: 'vec2', rotation: 'number', wrap: 'wrap', filter: 'filter', texCoord: 'texCoord'}],
    BumpNormal: ['normal', {height: 'scalar', distance: 'positive', strength: 'unit'}],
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
    Diffuse: ['surface', {color: 'color', opacity: 'unit'}]
};
for (const type of ['Glass', 'Glossy', 'Diffuse', 'Facing', 'Fresnel', 'LayerFresnel', 'Principled', 'Translucent', 'BumpNormal']) {
    types[type][1].normal = 'normal';
}
export const defaults = {
    Image: {scale: [1, 1], offset: [0, 0], rotation: 0, wrap: 'REPEAT', filter: 'Linear', texCoord: 0},
    Math: {b: 0, clamp: false},
    ColorMix: {clamp: false},
    Fresnel: {ior: 1.45}, LayerFresnel: {blend: 0.5},
    HueSaturation: {hue: 0.5, saturation: 1, value: 1, factor: 1},
    Invert: {factor: 1}, NormalMap: {strength: 1},
    Principled: {baseColor: [0.8, 0.8, 0.8], metallic: 0, roughness: 0.5, ior: 1.45,
        alpha: 1, emission: [0, 0, 0], emissionStrength: 1, transmission: 0,
        coat: 0, coatRoughness: 0, specular: 0.5},
    Diffuse: {opacity: 1},
    Glass: {attenuation: [1, 1, 1], clearcoat: 0, coatRoughness: 0},
    Transparent: {captureTint: false},
    Facing: {blend: 0.5}
};
const positive = v => Number.isFinite(v) && v >= 0;
const unit = v => positive(v) && v <= 1;
const rgb = v => Array.isArray(v) && v.length === 3 && v.every(positive);
export const literal = {
    number: Number.isFinite, scalar: Number.isFinite, unit, float: unit, positive, rgb, color: rgb, bool: v => typeof v === 'boolean',
    ior: v => Number.isFinite(v) && v >= 1, texture: v => typeof v === 'string' && /^(map|emissiveMap|bumpMap|normalMap|roughnessMap|metalnessMap|alphaMap|texture[0-9]+)$/.test(v),
    mathOp: v => ['ADD','SUBTRACT','MULTIPLY','DIVIDE','POWER','MINIMUM','MAXIMUM','GREATER_THAN','LESS_THAN','ABSOLUTE','SINE','COSINE','SQRT'].includes(v),
    colorOp: v => ['MIX','MULTIPLY','ADD','SUBTRACT','SCREEN','COLOR'].includes(v),
    channel: v => ['r','g','b'].includes(v),
    wrap: v => ['REPEAT','EXTEND','CLIP','MIRROR'].includes(v),
    filter: v => ['Linear','Closest'].includes(v),
    texCoord: v => Number.isInteger(v) && v >= 0 && v <= 3,
    interpolation: v => ['LINEAR','CONSTANT','EASE','CARDINAL','B_SPLINE'].includes(v),
    stops: v => Array.isArray(v) && v.length >= 1 && v.length <= 32 && v.every((stop,i) =>
        Array.isArray(stop) && stop.length === 2 && unit(stop[0]) && rgb(stop[1]) && (!i || stop[0] >= v[i-1][0])),
    vec2: v => Array.isArray(v) && v.length === 2 && v.every(Number.isFinite)
};

