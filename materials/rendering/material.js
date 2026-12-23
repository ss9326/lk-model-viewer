import { FrontSide, RepeatWrapping } from 'three/src/constants.js';
import { compileGraph } from '../graph/compiler.js';
import { isBsdfDiagnostic } from '../diagnostics.js';
import { emitFrame, bumpGain } from './shader-builder.js';
import { gradientCoating, clearPad, coatLens } from './coating.js';
import { installVolume, volumeRequirements } from './volume.js';
import { materialTextures } from './textures.js';
import { nativePrincipled } from './native.js';

const plans = new WeakMap();
export function graphMaterial(source, {graph, textures}, scale, Physical, volume) {
    if (!plans.has(graph)) plans.set(graph, compileGraph(graph));
    const plan = plans.get(graph);
    const diagnostics = plan.glass ? (volume.diagnostics ?? {}) : {};
    const p = plan.root.inputs;
    const m = new Physical();
    const maps = materialTextures(m, source, graph, textures, plan);
    const texture = plan.image && maps[plan.image.source];
    m.name = source.name;
    m.side = source.side;
    m.shadowSide = source.shadowSide;
    if (plan.native) return nativePrincipled(m, plan, maps, scale);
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
        case 'Glossy':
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
        m.roughness = diagnostics.glassRoughness ?? glass.roughness;
        // Isolated outputs expose the node contribution before Three adds its
        // separate native clearcoat layer. The full graph keeps that layer.
        m.clearcoat = isBsdfDiagnostic(plan, diagnostics) ? 0 : glass.clearcoat;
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
    const program = emitFrame(plan, maps, scale, diagnostics);
    const key = JSON.stringify(['graph', program.declarations, program.tint, program.combine, program.transparentMode]);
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
        ...program, scale, requirements: volumeRequirements(plan, volume.diagnostics, program.transparentMode, !!volume.front),
        pattern: !plan.independent && !!texture,
        captureTint: !plan.independent && (!!texture || transparent?.captureTint),
        // Structural key covers emitted code, never uniform values or SKU names.
        key
    });
    return m;
}
