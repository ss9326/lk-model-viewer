import { FrontSide, RepeatWrapping, CustomBlending, AddEquation, ZeroFactor, SrcColorFactor, OneFactor } from 'three/src/constants.js';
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
    const radiance = volume.diagnostics?.transparentVisualization === 'radiance';
    const diagnostics = (plan.glass || plan.transparent) ? (volume.diagnostics ?? {}) :
        radiance && plan.volume ? {transparentVisualization: 'radiance'} : {};
    const p = plan.root.inputs;
    const m = new Physical();
    const maps = materialTextures(m, source, graph, textures, plan);
    const texture = plan.image && maps[plan.image.source];
    m.name = source.name;
    m.side = source.side;
    m.shadowSide = source.shadowSide;
    if (plan.native) return nativePrincipled(m, plan, maps, scale, radiance);
    if (plan.standalone) switch (plan.root.type) {
        case 'GradientCoating':
            gradientCoating(m, p, volume.sharedTransmission, radiance);
            return m;
        case 'ClearPad':
            clearPad(m, p, radiance);
            return m;
        case 'CoatedLens':
            coatLens(m, volume, radiance);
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
            if (radiance && m.transparent) {
                m.onBeforeCompile = shader => {
                    shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>',
                        'gl_FragColor = vec4(outgoingLight * diffuseColor.a, 1.0);');
                };
            }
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
    const visualization = radiance ? 'radiance' : diagnostics.transparentVisualization ?? 'final';
    const key = JSON.stringify(['graph', program.declarations, program.tint, program.combine, program.transparentMode, visualization]);
    if (!plan.volume) {
        if (plan.pureTransparent) {
            // dst.rgb *= transmittance.rgb; leave destination alpha unchanged.
            // The factor is not radiance and must not be tone mapped.
            m.userData.graphRgbBlend = true;
            m.transparent = true;
            m.depthWrite = diagnostics.nativeDepthWrite ?? true;
            m.depthTest = true;
            m.blending = CustomBlending;
            m.blendEquation = m.blendEquationAlpha = AddEquation;
            m.blendSrc = ZeroFactor;
            m.blendDst = SrcColorFactor;
            m.blendSrcAlpha = ZeroFactor;
            m.blendDstAlpha = OneFactor;
            m.toneMapped = false;
            // Preview the graph value as an unblended color, keeping the same
            // queue and HDR presentation so it can be compared to Filament.
            if (visualization === 'radiance' || visualization === 'transmittance') {
                m.blendSrc = OneFactor;
                m.blendDst = ZeroFactor;
                m.blendSrcAlpha = OneFactor;
                m.blendDstAlpha = ZeroFactor;
                m.toneMapped = true;
            }
        }
        m.customProgramCacheKey = () => key;
        m.onBeforeCompile = shader => {
            program.prepare(shader);
            Object.assign(shader.uniforms, program.uniforms);
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <transmission_pars_fragment>', () => program.declarations + '\n' + program.functions)
                .replace('#include <transmission_fragment>', () => program.evaluate);
            if (plan.pureTransparent) shader.fragmentShader = shader.fragmentShader
                .replace('#include <opaque_fragment>', visualization === 'radiance'
                    ? 'gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);'
                    : 'gl_FragColor = vec4(clamp(graphTransmittance, 0.0, 1.0), 1.0);');
        };
        return m;
    }
    installVolume(m, volume, {
        ...program, scale, hasGlass: !!plan.glass, requirements: volumeRequirements(plan, volume.diagnostics, program.transparentMode, !!volume.front),
        pattern: !plan.independent && !!texture,
        captureTint: !plan.independent && (!!texture || transparent?.captureTint),
        // Structural key covers emitted code, never uniform values or SKU names.
        key
    });
    return m;
}
