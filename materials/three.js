import { expressions } from './expressions.js';
import { gradientCoating, clearPad } from './coating.js';
import { FrontSide, RepeatWrapping, SRGBColorSpace, NoColorSpace } from 'three/src/constants.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { compileGraph } from './compiler.js';

// Renderer-wide calibration, independent of Blender-authored inputs.
const bumpGain = 6;

// Emit each reachable operation once. Node indices are assigned in dependency
// order, so user-supplied names never enter GLSL or program cache keys.
export function emitFrame(plan, source, scale) {
    if (plan.independent) return expressions(plan, source, scale, bumpGain);
    const uniforms = {};
    const lines = [];
    const name = n => 'surfaceNode' + n.index;
    function param(value) {
        const key = 'graphParam' + Object.keys(uniforms).length;
        uniforms[key] = {value: Array.isArray(value) ? new Vector3(...value) : value};
        return key;
    }
    const color = v => v.type === 'Image' ? 'diffuseColor.rgb' : param(v);
    const tint = plan.transparent ? color(plan.transparent.rearColor) : 'material.diffuseColor';
    for (const n of plan.order) {
        const p = n.inputs;
        const id = name(n);
        switch (n.type) {
            case 'Image': break; // Three samples UV0 into diffuseColor.
            case 'Bump':
                lines.push(`vec3 ${id} = ${name(p.surface)};`);
                break;
            case 'Facing':
                lines.push(`float ${id} = glassWeight;`);
                break;
            case 'FresnelLevels':
                lines.push(`float ${id} = mix(${param(p.low)}, ${param(p.high)},
                    mix(${param(p.f0)}, 1.0, pow(graphFacing, 5.0)));`);
                break;
            case 'Transparent':
                lines.push(`vec3 ${id} = straightThrough * ${color(p.color)};`);
                break;
            case 'Glass':
                lines.push(`vec3 ${id} = totalDiffuse + totalSpecular;`);
                break;
            case 'Emission':
                lines.push(`vec3 ${id} = totalEmissiveRadiance;`);
                break;
            case 'Glossy':
                lines.push(`vec3 ${id} = vec3(0.0);
                    #ifdef USE_ENVMAP
                        ${id} = ${param(p.color)} * getIBLRadiance(geometryViewDir, normal, ${param(p.roughness)});
                    #endif`);
                break;
            case 'Mix':
                lines.push(`vec3 ${id} = mix(${name(p.a)}, ${name(p.b)},
                    ${typeof p.factor === 'number' ? param(p.factor) : name(p.factor)});`);
                break;
            default: throw Error('Unsupported frame node ' + n.type);
        }
    }
    const declarations = Object.entries(uniforms).map(([key, u]) =>
        'uniform ' + (u.value.isVector3 ? 'vec3' : 'float') + ' ' + key + ';').join('\n');
    const combine = `
        float graphFacing = 1.0 - clamp(abs(dot(normal, geometryViewDir)), 0.0, 1.0);
        ${lines.join('\n')}
        totalDiffuse = ${name(plan.root)};
        totalSpecular = vec3(0.0);
        totalEmissiveRadiance = vec3(0.0);`;
    return {uniforms, declarations, tint, combine};
}

const plans = new WeakMap();
export function graphMaterial(source, {graph, textures}, scale, Physical, volume, coatLens, installVolume) {
    if (!plans.has(graph)) plans.set(graph, compileGraph(graph));
    const plan = plans.get(graph);
    const p = plan.root.inputs;
    const m = new Physical();
    // Clone parser-owned textures so Graph never mutates Original's samplers.
    const maps = Object.create(source);
    for (const [slot, texture] of Object.entries(textures ?? {})) {
        const map = texture.clone();
        map.colorSpace = graph.textures[slot].colorSpace === 'srgb' ? SRGBColorSpace : NoColorSpace;
        maps[slot] = map;
        m.addEventListener('dispose', () => map.dispose());
    }
    if (plan.images.some(n => !maps[n.inputs.source]?.isTexture) || (plan.bump && !textures?.bumpMap)) {
        m.dispose();
        throw Error('Missing graph texture for ' + source.name);
    }
    const texture = plan.image && maps[plan.image.source];
    m.name = source.name;
    m.side = source.side;
    m.shadowSide = source.shadowSide;
    if (plan.standalone) switch (plan.root.type) {
        case 'GradientCoating':
            gradientCoating(m, p, volume.sharedTransmission);
            return m;
        case 'ClearPad':
            clearPad(m, p);
            return m;
        case 'CoatedLens':
            coatLens(m, volume);
            return m;
        case 'Metal':
            m.metalness = 1;
            m.roughness = p.roughness;
            m.color.setRGB(...p.color);
            return m;
        case 'Diffuse':
            m.color.setRGB(...p.color);
            m.specularIntensity = 0;
            m.opacity = p.opacity;
            m.transparent = p.opacity < 1;
            m.depthWrite = !m.transparent;
            return m;
    }

    const {glass, transparent, emission} = plan;
    if (!plan.independent) {
        m.ior = glass.ior;
        m.roughness = glass.roughness;
        m.clearcoat = glass.clearcoat;
        m.clearcoatRoughness = glass.coatRoughness;
        m.attenuationColor.setRGB(...glass.attenuation);
        if (texture) m.map = texture;
        else m.color.setRGB(...glass.color);
        if (emission) {
            if (texture) m.emissiveMap = texture;
            m.emissive.setRGB(...(texture ? [1, 1, 1] : emission.color)).multiplyScalar(emission.strength);
        }
    }
    if (plan.bump) {
        const map = maps.bumpMap;
        // GLB UVs use a top-left origin. The temple UVs tile beyond [0,1].
        map.flipY = false;
        map.wrapS = map.wrapT = RepeatWrapping;
        m.bumpMap = map;
        // Three r174 normalizes the view-space derivatives in perturbNormalArb.
        // Its bump gain is dimensionless, unlike the graphBump height in metres.
        m.bumpScale = plan.bump.distance * plan.bump.strength * bumpGain;
    }
    // A double-sided transmissive material would shade the exit twice.
    if (scale !== 1 && plan.volume) m.side = FrontSide;
    const program = emitFrame(plan, maps, scale);
    const key = JSON.stringify(['graph', program.declarations, program.tint, program.combine]);
    if (!plan.volume) {
        m.customProgramCacheKey = () => key;
        m.onBeforeCompile = shader => {
            program.prepare(shader);
            Object.assign(shader.uniforms, program.uniforms);
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <transmission_pars_fragment>', () => program.declarations + '\n' + program.functions)
                .replace('#include <transmission_fragment>', () => program.evaluate);
        };
        return m;
    }
    installVolume(m, volume, {
        ...program, scale, pattern: !plan.independent && !!texture,
        captureTint: !plan.independent && (!!texture || transparent?.captureTint),
        // Structural key covers emitted code, never uniform values or SKU names.
        key
    });
    return m;
}
