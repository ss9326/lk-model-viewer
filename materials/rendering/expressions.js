import { Vector2 } from 'three/src/math/Vector2.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { facingBlendGlsl, graphRays } from './volume.js';
import { isBsdfDisabled, transparentMode } from '../diagnostics.js';

const valueHelpers = /* glsl */ `
vec3 graphRgbToHsv(vec3 c) {
    float mx = max(max(c.r, c.g), c.b), mn = min(min(c.r, c.g), c.b), d = mx - mn;
    float h = 0.0;
    if (d > 1e-6) {
        if (mx == c.r) h = (c.g - c.b) / d;
        else if (mx == c.g) h = 2.0 + (c.b - c.r) / d;
        else h = 4.0 + (c.r - c.g) / d;
    }
    return vec3(fract(h / 6.0), mx > 1e-6 ? d / mx : 0.0, mx);
}
vec3 graphHsvToRgb(vec3 c) {
    vec3 ramp = clamp(abs(fract(c.x + vec3(0.0, 2.0/3.0, 1.0/3.0))*6.0 - 3.0)-1.0, 0.0, 1.0);
    return c.z * mix(vec3(1.0), ramp, c.y);
}
float graphDielectric(float c, float eta) {
    c = clamp(abs(c), 0.0, 1.0);
    float t2 = 1.0 - (1.0-c*c)/(eta*eta);
    if (t2 <= 0.0) return 1.0;
    float t = sqrt(t2);
    float r = (c - eta*t) / max(c + eta*t, 1e-6);
    float p = (eta*c - t) / max(eta*c + t, 1e-6);
    return 0.5*(r*r+p*p);
}
`;
const mathOps = {
    ADD: (a,b) => `(${a} + ${b})`, SUBTRACT: (a,b) => `(${a} - ${b})`,
    MULTIPLY: (a,b) => `(${a} * ${b})`, DIVIDE: (a,b) => `(${b} == 0.0 ? 0.0 : ${a} / ${b})`,
    POWER: (a,b) => `(${a} < 0.0 && fract(${b}) != 0.0 ? 0.0 : pow(abs(${a}), ${b}) * (${a} < 0.0 && mod(abs(${b}),2.0) == 1.0 ? -1.0 : 1.0))`,
    MINIMUM: (a,b) => `min(${a}, ${b})`, MAXIMUM: (a,b) => `max(${a}, ${b})`,
    GREATER_THAN: (a,b) => `float(${a} > ${b})`, LESS_THAN: (a,b) => `float(${a} < ${b})`,
    ABSOLUTE: a => `abs(${a})`, SINE: a => `sin(${a})`, COSINE: a => `cos(${a})`, SQRT: a => `sqrt(max(${a},0.0))`
};

const lighting = /* glsl */ `
vec3 graphReflection(vec3 v, vec3 n, float rough) {
    #ifdef USE_ENVMAP
        return getIBLRadiance(v, n, rough);
    #else
        return vec3(0.0);
    #endif
}
vec3 graphDiffuse(vec3 n) {
    vec3 light = ambientLightColor;
    #ifdef USE_ENVMAP
        light += getIBLIrradiance(n);
    #endif
    return light * RECIPROCAL_PI;
}
vec3 graphNormalMap(vec3 n, vec3 mapNormal, vec2 uv) {
    vec3 dp1 = dFdx(-vViewPosition), dp2 = dFdy(-vViewPosition);
    vec2 duv1 = dFdx(uv), duv2 = dFdy(uv);
    vec3 t = cross(dp2, n)*duv1.x + cross(n, dp1)*duv2.x;
    vec3 b = cross(dp2, n)*duv1.y + cross(n, dp1)*duv2.y;
    float magnitude = max(dot(t,t), dot(b,b));
    if (magnitude < 1e-14) return n;
    return normalize(mat3(t*inversesqrt(magnitude), b*inversesqrt(magnitude), n)*mapNormal);
}
vec3 graphBump(vec3 n, float height) {
    vec3 dx = dFdx(-vViewPosition), dy = dFdy(-vViewPosition);
    vec3 x = cross(dy, n), y = cross(n, dx);
    float det = dot(dx, x);
    if (abs(det) < 1e-14) return n;
    return normalize(n - (dFdx(height) * x + dFdy(height) * y) / det);
}
`;

// General graphs share capture textures, but each surface owns its parameters.
// All view-space lighting is evaluated before Three applies tone mapping.
export function expressions(plan, source = {}, scale = 1, bumpGain = 1, diagnostics = {}, native = false) {
    const mode = native ? 'volume' : transparentMode(plan, diagnostics);
    const radiance = plan.volume && diagnostics.transparentVisualization === 'radiance';
    const glassSceneSample = plan.glass && diagnostics.transparentVisualization === 'glass-scene-sample';
    const through = expression => radiance ? `(graphShowRadiance ? vec3(0.0) : ${expression})` : expression;
    const uniforms = {}, declarations = [], lines = [], normalLines = [];
    function param(v, type = 'float') {
        if (v?.type === 'Channel') return 'sample' + v.image.index + '.' + (v.channel === 'alpha' ? 'a' : v.channel);
        if (type !== 'sampler2D' && v?.type) return name(v);
        const id = 'graphParam' + declarations.length;
        if (Array.isArray(v)) {
            type = 'vec' + v.length;
            v = v.length === 2 ? new Vector2(...v) : new Vector3(...v);
        }
        declarations.push(`uniform ${type} ${id};`);
        uniforms[id] = {value: v};
        return id;
    }
    const name = n => 'surfaceNode' + n.index;
    const trans = n => 'transmittanceNode' + n.index;
    const samplers = new Map();
    const uvChannels = new Set();
    const curved = plan.order.some(n => n.type === 'Facing' && n.inputs.blend !== 0.5);
    for (const n of plan.order) {
        const p = n.inputs, id = name(n), normal = p.normal ? name(p.normal) : 'normal';
        const facing = `(1.0 - clamp(abs(dot(${normal}, geometryViewDir)), 0.0, 1.0))`;
        const isNormal = ['NormalMap','BumpNormal'].includes(n.type);
        const emit = (expr, type = 'vec3') => (native && isNormal ? normalLines : lines).push(`${type} ${id} = ${expr};`);
        if (native && (['Principled','Transparent','Mix'].includes(n.type) || (isNormal && plan.native.normalImage))) continue;
        switch (n.type) {
            case 'Image': {
                if (!samplers.has(p.source)) samplers.set(p.source, param(source[p.source], 'sampler2D'));
                const uv = 'graphTexUV' + n.index;
                const rotation = p.rotation;
                uvChannels.add(p.texCoord);
                const meshUV = p.texCoord === 0 ? 'graphUV' : 'graphUV'+p.texCoord;
                const transformed = rotation === 0 ? `${meshUV} * ${param(p.scale)} + ${param(p.offset)}` :
                    `mat2(${param(Math.cos(rotation))}, ${param(Math.sin(rotation))}, ${param(-Math.sin(rotation))}, ${param(Math.cos(rotation))}) * (${meshUV} * ${param(p.scale)}) + ${param(p.offset)}`;
                lines.push(`vec2 ${uv} = ${transformed};`);
                lines.push(`vec4 sample${n.index} = texture2D(${samplers.get(p.source)}, ${uv});`);
                if (p.wrap === 'CLIP') lines.push(`if (any(lessThan(${uv}, vec2(0.0))) || any(greaterThan(${uv}, vec2(1.0)))) sample${n.index} = vec4(0.0);`);
                emit(`sample${n.index}.rgb`);
                break;
            }
            case 'BumpNormal':
                emit(`graphBump(${normal}, ${param(p.height)} * ${param(p.distance)} * ${param(p.strength)} * ${param(scale * bumpGain)})`);
                break;
            case 'NormalMap':
                emit(`graphNormalMap(${normal}, normalize(vec3((2.0 * ${param(p.color)}.xy - 1.0) * ${param(p.strength)}, 2.0 * ${param(p.color)}.z - 1.0)), ${p.color.type === 'Image' ? 'graphTexUV'+p.color.index : 'graphUV'})`); break;
            case 'Math': {
                const expr = mathOps[p.operation](param(p.a), param(p.b));
                emit(p.clamp ? `clamp(${expr}, 0.0, 1.0)` : expr, 'float'); break;
            }
            case 'Luminance': emit(`dot(${param(p.color)}, vec3(0.2126,0.7152,0.0722))`, 'float'); break;
            case 'Splat': emit(`vec3(${param(p.value)})`); break;
            case 'SeparateColor': emit(`${param(p.color)}.${p.channel}`,'float'); break;
            case 'Invert': emit(`mix(${param(p.color)}, vec3(1.0)-${param(p.color)}, clamp(${param(p.factor)},0.0,1.0))`); break;
            case 'Fresnel': emit(`graphDielectric(1.0 - ${facing}, gl_FrontFacing ? ${param(p.ior)} : 1.0/${param(p.ior)})`, 'float'); break;
            case 'LayerFresnel': emit(`graphDielectric(1.0 - ${facing}, 1.0 / max(1.0 - ${param(p.blend)}, 1e-5))`, 'float'); break;
            case 'HueSaturation': {
                const hsv = 'graphHsv'+n.index;
                lines.push(`vec3 ${hsv} = graphRgbToHsv(${param(p.color)});`);
                lines.push(`${hsv} = vec3(fract(${hsv}.x + ${param(p.hue)} - 0.5), clamp(${hsv}.y * ${param(p.saturation)},0.0,1.0), ${hsv}.z * ${param(p.value)});`);
                emit(`mix(${param(p.color)}, graphHsvToRgb(${hsv}), clamp(${param(p.factor)},0.0,1.0))`); break;
            }
            case 'ColorMix': {
                const a = param(p.a), b = param(p.b), f = param(p.factor);
                const expr = {MIX:b, MULTIPLY:`(${a}*${b})`, ADD:`(${a}+${b})`, SUBTRACT:`(${a}-${b})`,
                    SCREEN:`(vec3(1.0)-(vec3(1.0)-${a})*(vec3(1.0)-${b}))`,
                    COLOR:`graphHsvToRgb(vec3(graphRgbToHsv(${b}).xy,graphRgbToHsv(${a}).z))`}[p.operation];
                const mixed = `mix(${a}, ${expr}, clamp(${f},0.0,1.0))`;
                emit(p.clamp ? `clamp(${mixed},0.0,1.0)` : mixed); break;
            }
            case 'ColorRamp': {
                const f = param(p.factor), ts = p.stops.map(([x,c]) => [param(x),param(c)]);
                emit(ts[0][1]);
                for (let i=1; i<ts.length; i++) {
                    const [lo,a] = ts[i-1], [hi,b] = ts[i];
                    const t = `clamp((${f}-${lo})/max(${hi}-${lo},1e-6),0.0,1.0)`;
                    let result = p.interpolation === 'CONSTANT' ? `mix(${a},${b},step(${hi},${f}))` :
                        `mix(${a},${b},${p.interpolation === 'EASE' ? `smoothstep(0.0,1.0,${t})` : t})`;
                    if (p.interpolation === 'CARDINAL' || p.interpolation === 'B_SPLINE') {
                        const c0 = ts[Math.max(0,i-2)][1], c3 = ts[Math.min(ts.length-1,i+1)][1];
                        result = p.interpolation === 'CARDINAL'
                            ? `(0.5*((2.0*${a})+(-${c0}+${b})*${t}+(2.0*${c0}-5.0*${a}+4.0*${b}-${c3})*${t}*${t}+(-${c0}+3.0*${a}-3.0*${b}+${c3})*${t}*${t}*${t}))`
                            : `((pow(1.0-${t},3.0)*${c0}+(3.0*${t}*${t}*${t}-6.0*${t}*${t}+4.0)*${a}+(-3.0*${t}*${t}*${t}+3.0*${t}*${t}+3.0*${t}+1.0)*${b}+${t}*${t}*${t}*${c3})/6.0)`;
                    }
                    lines.push(`if (${f} >= ${lo}) ${id} = ${result};`);
                }
                lines.push(`if (${f} >= ${ts.at(-1)[0]}) ${id} = ${ts.at(-1)[1]};`);
                break;
            }
            case 'Facing': emit(p.blend === 0.5 ? facing
                : `graphFacingBlend(clamp(abs(dot(${normal}, geometryViewDir)), 0.0, 1.0), ${param(p.blend)})`, 'float'); break;
            case 'FresnelLevels':
                emit(`mix(${param(p.low)}, ${param(p.high)}, mix(${param(p.f0)}, 1.0, pow(${facing}, 5.0)))`, 'float');
                break;
            case 'Mix': {
                const factor = param(p.factor);
                emit(`mix(${name(p.a)}, ${name(p.b)}, clamp(${factor},0.0,1.0))`);
                if (mode !== 'volume') lines.push(`vec3 ${trans(n)} = mix(${trans(p.a)}, ${trans(p.b)}, clamp(${factor},0.0,1.0));`);
                break;
            }
            case 'Add': emit(`${name(p.a)} + ${name(p.b)}`); break;
            case 'Translucent': emit(`${param(p.color)} * graphDiffuse(-${normal})`); break;
            case 'Principled': {
                const base = param(p.baseColor), rough = `clamp(${param(p.roughness)},0.0525,1.0)`, metal = `clamp(${param(p.metallic)},0.0,1.0)`;
                const ior = param(p.ior), spec = param(p.specular), trans = param(p.transmission);
                const f0 = `pow((${ior}-1.0)/(${ior}+1.0),2.0)*2.0*${spec}`;
                const fr = `mix(mix(vec3(${f0}),${base},${metal}),vec3(1.0),pow(${facing},5.0))`;
                emit(`${base} * graphDiffuse(${normal}) * (1.0-${metal}) * (vec3(1.0)-${fr}) * (1.0-${trans}) + graphReflection(geometryViewDir,${normal},${rough}) * ${fr}`);
                if (p.transmission !== 0) {
                    const g = 'pbrGlass'+n.index;
                    lines.push(`PhysicalMaterial ${g} = material; ${g}.ior = ${ior}; ${g}.roughness = ${rough}; ${g}.diffuseColor = ${base}; ${g}.specularColor = vec3(${f0});`);
                    lines.push(`${id} += graphGlass(${g},${normal},geometryViewDir,vec3(1.0),false) * (1.0-${metal}) * ${trans};`);
                }
                if (p.coat !== 0) lines.push(`${id} = mix(${id}, graphReflection(geometryViewDir,${normal},${param(p.coatRoughness)}), ${param(p.coat)}*mix(0.04,1.0,pow(${facing},5.0)));`);
                lines.push(`${id} += ${param(p.emission)} * ${param(p.emissionStrength)};`);
                if (p.alpha !== 1) lines.push(`${id} = mix(${through(`graphTransparent(material,${normal},vec3(1.0))`)},${id},clamp(${param(p.alpha)},0.0,1.0));`);
                break;
            }
            case 'Emission': emit(`${param(p.color)} * ${param(p.strength)}`); break;
            case 'Transparent':
                if (mode !== 'volume') {
                    emit('vec3(0.0)');
                    lines.push(`vec3 ${trans(n)} = ${param(p.color)};`);
                } else emit(through(`graphTransparent(material, normal, ${param(p.rearColor)}) * ${param(p.color)}`));
                break;
            case 'Glossy':
                emit(`${param(p.color)} * graphReflection(geometryViewDir, ${normal}, ${param(diagnostics.glossyRoughness ?? p.roughness)})`);
                break;
            case 'Diffuse': {
                const lit = `${param(p.color)} * graphDiffuse(${normal})`;
                emit(p.opacity === 1 ? lit : `mix(${through('graphTransparent(material, normal, vec3(1.0))')}, ${lit}, ${param(p.opacity)})`);
                break;
            }
            case 'Glass': {
                const g = 'glass' + n.index;
                lines.push(`PhysicalMaterial ${g} = material;
                    ${g}.ior = ${param(p.ior)};
                    ${g}.roughness = max(0.0525, ${param(diagnostics.glassRoughness ?? p.roughness)});
                    ${g}.diffuseColor = ${param(p.color)};
                    ${g}.specularColor = vec3(pow((${g}.ior - 1.0) / (${g}.ior + 1.0), 2.0));`);
                emit(`graphGlass(${g}, ${normal}, geometryViewDir, ${param(p.attenuation)}, true)`);
                if (p.clearcoat !== 0) lines.push(`${glassSceneSample ? 'if (!graphShowRadiance) ' : ''}${id} = mix(${id}, graphReflection(geometryViewDir, ${normal}, ${param(p.coatRoughness)}),
                    ${param(p.clearcoat)} * mix(0.04, 1.0, pow(${facing}, 5.0)));`);
                break;
            }
            case 'Bump': emit(name(p.surface)); break;
            default: throw Error('Unsupported surface expression ' + n.type);
        }
        if (mode !== 'volume') {
            if (n.type === 'Add') lines.push(`vec3 ${trans(n)} = ${trans(p.a)} + ${trans(p.b)};`);
            else if (n.type === 'Bump') lines.push(`vec3 ${trans(n)} = ${trans(p.surface)};`);
            else if (['Glass', 'Glossy', 'Emission', 'Diffuse', 'Principled', 'Translucent'].includes(n.type)) {
                lines.push(`vec3 ${trans(n)} = vec3(0.0);`);
            }
        }
        if (glassSceneSample && ['Transparent', 'Glossy', 'Emission', 'Diffuse', 'Principled', 'Translucent'].includes(n.type)) {
            lines.push(`if (graphShowRadiance) ${id} = vec3(0.0);`);
        }
        if (isBsdfDisabled(plan, diagnostics, n)) {
            lines.push(`${id} = vec3(0.0);`);
            if (mode !== 'volume' && n.type === 'Transparent') lines.push(`${trans(n)} = vec3(0.0);`);
        }
    }
    let nativeExpressions;
    if (native) {
        const p = plan.native.node.inputs, mix = plan.native.mix;
        let alpha = param(p.alpha);
        if (mix) {
            const f = `clamp(${param(mix.inputs.factor)},0.0,1.0)`;
            alpha = `(${alpha} * ${mix.inputs.a === plan.native.node ? `(1.0-${f})` : f})`;
        }
        nativeExpressions = {color: param(p.baseColor), alpha, roughness: param(p.roughness),
            metallic: param(p.metallic), emission: `${param(p.emission)} * ${param(p.emissionStrength)}`};
    }
    if ((!native || !plan.native.normalImage) && plan.order.some(n => n.type === 'NormalMap' && n.inputs.color.type !== 'Image')) uvChannels.add(0);
    const channels = [...uvChannels].sort();
    const varying = channels.map(i => `varying vec2 graphUV${i || ''};\n`).join('');
    const attributes = channels.filter(i => i > 0).map(i => `#ifndef USE_UV${i}\nattribute vec2 uv${i};\n#endif\n`).join('');
    const assignUV = channels.map(i => `graphUV${i || ''} = uv${i || ''};`).join('\n');
    const combine = lines.join('\n') + `
        totalDiffuse = ${name(plan.root)};
        totalSpecular = vec3(0.0);
        totalEmissiveRadiance = vec3(0.0);
        ${mode !== 'volume' ? `vec3 graphTransmittance = ${trans(plan.root)};` : ''}`;
    return {
        uniforms, transparentMode: mode, declarations: varying + declarations.join('\n'), combine, nativeExpressions, valueLines: lines.join('\n'), normalLines: normalLines.join('\n'),
        functions: (curved ? facingBlendGlsl : '') + valueHelpers + (native && !normalLines.length ? '' : lighting) + (plan.volume ? graphRays : ''),
        evaluate: combine + (plan.volume ? '\n#ifdef USE_TRANSMISSION\nmaterial.transmissionAlpha = 1.0;\n#endif' : ''),
        prepare(shader) {
            if (varying) shader.vertexShader = attributes + varying + shader.vertexShader.replace('#include <begin_vertex>',
                '#include <begin_vertex>\n' + assignUV);
        }
    };
}
