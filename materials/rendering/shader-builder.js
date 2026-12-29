import { facingBlendGlsl } from './volume.js';
import { expressions } from './expressions.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { isBsdfDisabled, transparentMode } from '../diagnostics.js';

// Renderer-wide calibration, independent of Blender-authored inputs.
export const bumpGain = 10;

// Emit each reachable operation once. Node indices are assigned in dependency
// order, so user-supplied names never enter GLSL or program cache keys.
export function emitFrame(plan, source, scale, diagnostics = {}) {
    // Leave lenses, metal and other graphs without glass or pure transparency unchanged.
    if (!plan.glass && !plan.transparent) {
        diagnostics = {transparentVisualization: diagnostics.transparentVisualization};
    }
    if (plan.independent) return expressions(plan, source, scale, bumpGain, diagnostics);
    const mode = transparentMode(plan, diagnostics);
    const radiance = diagnostics.transparentVisualization === 'radiance';
    const glassSceneSample = plan.glass && diagnostics.transparentVisualization === 'glass-scene-sample';
    const uniforms = {};
    const lines = [];
    const curved = plan.order.some(n => n.type === 'Facing' && n.inputs.blend !== 0.5);
    const name = n => 'surfaceNode' + n.index;
    const trans = n => 'transmittanceNode' + n.index;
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
            case 'Facing': {
                const front = p.blend === 0.5 ? 'graphFacing'
                    : `graphFacingBlend(1.0 - graphFacing, ${param(p.blend)})`;
                lines.push(`float ${id} = ${front};`);
                break;
            }
            case 'FresnelLevels':
                lines.push(`float ${id} = mix(${param(p.low)}, ${param(p.high)},
                    mix(${param(p.f0)}, 1.0, pow(graphFacing, 5.0)));`);
                break;
            case 'Transparent':
                if (mode !== 'volume') {
                    lines.push(`vec3 ${id} = vec3(0.0);`);
                    lines.push(`vec3 ${trans(n)} = ${color(p.color)};`);
                } else {
                    const transmitted = `straightThrough * ${color(p.color)}`;
                    lines.push(`vec3 ${id} = ${radiance ? 'graphShowRadiance ? vec3(0.0) : ' : ''}${transmitted};`);
                }
                break;
            case 'Glass':
                // The transmitted color is the glass. Three's probe highlight stays
                // white after tone mapping even when only a few percent of it remains.
                lines.push(`vec3 ${id} = totalDiffuse;`);
                break;
            case 'Emission':
                lines.push(`vec3 ${id} = totalEmissiveRadiance;`);
                break;
            case 'Glossy':
                lines.push(`vec3 ${id} = vec3(0.0);
                    #ifdef USE_ENVMAP
                        ${id} = ${param(p.color)} * getIBLRadiance(geometryViewDir, normal, ${param(diagnostics.glossyRoughness ?? p.roughness)});
                    #endif`);
                break;
            case 'Mix': {
                const factor = typeof p.factor === 'number' ? param(p.factor) : name(p.factor);
                lines.push(`vec3 ${id} = mix(${name(p.a)}, ${name(p.b)},
                    ${factor});`);
                if (mode !== 'volume') lines.push(`vec3 ${trans(n)} = mix(${trans(p.a)}, ${trans(p.b)}, ${factor});`);
                break;
            }
            default: throw Error('Unsupported frame node ' + n.type);
        }
        if (mode !== 'volume') {
            if (n.type === 'Bump') lines.push(`vec3 ${trans(n)} = ${trans(p.surface)};`);
            else if (['Glass', 'Emission', 'Glossy'].includes(n.type)) lines.push(`vec3 ${trans(n)} = vec3(0.0);`);
        }
        if (glassSceneSample && ['Transparent', 'Glossy', 'Emission'].includes(n.type)) {
            lines.push(`if (graphShowRadiance) ${id} = vec3(0.0);`);
        }
        if (isBsdfDisabled(plan, diagnostics, n)) lines.push(`${id} = vec3(0.0);`);
    }
    const declarations = [Object.entries(uniforms).map(([key, u]) =>
        'uniform ' + (u.value.isVector3 ? 'vec3' : 'float') + ' ' + key + ';').join('\n'),
        curved ? facingBlendGlsl : ''].filter(Boolean).join('\n');
    const combine = `
        float graphFacing = 1.0 - clamp(abs(dot(normal, geometryViewDir)), 0.0, 1.0);
        ${lines.join('\n')}
        totalDiffuse = ${name(plan.root)};
        totalSpecular = vec3(0.0);
        totalEmissiveRadiance = vec3(0.0);
        ${mode !== 'volume' ? `vec3 graphTransmittance = ${trans(plan.root)};` : ''}`;
    return {uniforms, declarations, tint, combine, transparentMode: mode};
}
