import { Vector2 } from 'three/src/math/Vector2.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { graphRays } from '../frame-volume.js';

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
export function expressions(plan, source = {}, scale = 1, bumpGain = 1) {
    const uniforms = {}, declarations = [], lines = [];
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
    const samplers = new Map();
    for (const n of plan.order) {
        const p = n.inputs, id = name(n), normal = p.normal ? name(p.normal) : 'normal';
        const facing = `(1.0 - clamp(abs(dot(${normal}, geometryViewDir)), 0.0, 1.0))`;
        const emit = (expr, type = 'vec3') => lines.push(`${type} ${id} = ${expr};`);
        switch (n.type) {
            case 'Image': {
                if (!samplers.has(p.source)) samplers.set(p.source, param(source[p.source], 'sampler2D'));
                lines.push(`vec4 sample${n.index} = texture2D(${samplers.get(p.source)}, graphUV * ${param(p.scale)} + ${param(p.offset)});`);
                emit(`sample${n.index}.rgb`);
                break;
            }
            case 'BumpNormal':
                emit(`graphBump(normal, ${param(p.height)} * ${param(p.distance)} * ${param(p.strength)} * ${param(scale * bumpGain)})`);
                break;
            case 'Facing': emit(facing, 'float'); break;
            case 'FresnelLevels':
                emit(`mix(${param(p.low)}, ${param(p.high)}, mix(${param(p.f0)}, 1.0, pow(${facing}, 5.0)))`, 'float');
                break;
            case 'Mix': emit(`mix(${name(p.a)}, ${name(p.b)}, ${param(p.factor)})`); break;
            case 'Emission': emit(`${param(p.color)} * ${param(p.strength)}`); break;
            case 'Transparent': emit(`graphTransparent(material, normal, ${param(p.rearColor)}) * ${param(p.color)}`); break;
            case 'Glossy':
            case 'Metal':
                emit(`${param(p.color)} * graphReflection(geometryViewDir, ${normal}, ${param(p.roughness)})`);
                break;
            case 'Diffuse': {
                const lit = `${param(p.color)} * graphDiffuse(${normal})`;
                emit(p.opacity === 1 ? lit : `mix(graphTransparent(material, normal, vec3(1.0)), ${lit}, ${param(p.opacity)})`);
                break;
            }
            case 'Glass': {
                const g = 'glass' + n.index;
                lines.push(`PhysicalMaterial ${g} = material;
                    ${g}.ior = ${param(p.ior)};
                    ${g}.roughness = max(0.0525, ${param(p.roughness)});
                    ${g}.diffuseColor = ${param(p.color)};
                    ${g}.specularColor = vec3(pow((${g}.ior - 1.0) / (${g}.ior + 1.0), 2.0));`);
                emit(`graphGlass(${g}, ${normal}, geometryViewDir, ${param(p.attenuation)}) +
                    graphReflection(geometryViewDir, ${normal}, ${g}.roughness) *
                    EnvironmentBRDF(${normal}, geometryViewDir, ${g}.specularColor, 1.0, ${g}.roughness)`);
                if (p.clearcoat !== 0) lines.push(`${id} = mix(${id}, graphReflection(geometryViewDir, ${normal}, ${param(p.coatRoughness)}),
                    ${param(p.clearcoat)} * mix(0.04, 1.0, pow(${facing}, 5.0)));`);
                break;
            }
            case 'Bump': emit(name(p.surface)); break;
            default: throw Error('Unsupported surface expression ' + n.type);
        }
    }
    const varying = samplers.size ? 'varying vec2 graphUV;\n' : '';
    const combine = lines.join('\n') + `
        totalDiffuse = ${name(plan.root)};
        totalSpecular = vec3(0.0);
        totalEmissiveRadiance = vec3(0.0);`;
    return {
        uniforms, declarations: varying + declarations.join('\n'), combine,
        functions: lighting + (plan.volume ? graphRays : ''),
        evaluate: combine + (plan.volume ? '\nmaterial.transmissionAlpha = 1.0;' : ''),
        prepare(shader) {
            if (varying) shader.vertexShader = varying + shader.vertexShader.replace('#include <begin_vertex>',
                '#include <begin_vertex>\ngraphUV = uv;');
        }
    };
}
