import { NoColorSpace } from 'three/src/constants.js';
import { expressions } from './expressions.js';
import { bumpGain } from './shader-builder.js';
import { configureSampler } from './textures.js';

export function nativePrincipled(m, plan, maps, scale, radiance = false) {
    const {node, mix, normalImage} = plan.native, p = node.inputs;
    m.ior = p.ior;
    m.transmission = p.transmission;
    m.clearcoat = p.coat;
    m.clearcoatRoughness = p.coatRoughness;
    m.specularIntensity = p.specular * 2;
    m.roughness = typeof p.roughness === 'number' ? p.roughness : 1;
    m.metalness = typeof p.metallic === 'number' ? p.metallic : 1;
    if (Array.isArray(p.baseColor)) m.color.setRGB(...p.baseColor);
    if (Array.isArray(p.emission)) m.emissive.setRGB(...p.emission);
    m.emissiveIntensity = typeof p.emissionStrength === 'number' ? p.emissionStrength : 1;
    let alpha = typeof p.alpha === 'number' ? p.alpha : 1;
    if (mix && typeof mix.inputs.factor === 'number') alpha *= mix.inputs.a === node ? 1 - mix.inputs.factor : mix.inputs.factor;
    m.opacity = alpha;
    m.transparent = !!(alpha < 1 || typeof p.alpha !== 'number' || (mix && typeof mix.inputs.factor !== 'number'));
    m.depthWrite = !m.transparent;
    if (normalImage) {
        const im = normalImage.inputs, original = maps[im.source], texture = original.clone();
        const c = Math.cos(im.rotation), s = Math.sin(im.rotation);
        texture.channel = im.texCoord;
        texture.matrixAutoUpdate = false;
        texture.matrix.set(c*im.scale[0], -s*im.scale[1], im.offset[0],
            s*im.scale[0], c*im.scale[1], im.offset[1], 0, 0, 1);
        configureSampler(texture, im);
        m.addEventListener('dispose', () => texture.dispose());
        const n = p.normal.inputs;
        if (p.normal.type === 'NormalMap') {
            texture.colorSpace = NoColorSpace;
            m.normalMap = texture; m.normalScale.set(n.strength, n.strength);
        } else {
            m.bumpMap = texture; m.bumpScale = n.strength * n.distance * bumpGain;
        }
    }
    const dynamic = !Array.isArray(p.baseColor) || !Array.isArray(p.emission) ||
        ['alpha','roughness','metallic','emissionStrength'].some(k => typeof p[k] !== 'number') ||
        (mix && typeof mix.inputs.factor !== 'number') || (p.normal && !normalImage);
    const showRadiance = radiance && (m.transparent || m.transmission > 0);
    const writeRadiance = shader => {
        shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>',
            'gl_FragColor = vec4(outgoingLight * diffuseColor.a, 1.0);');
    };
    if (!dynamic) {
        if (showRadiance) m.onBeforeCompile = writeRadiance;
        return m;
    }
    const program = expressions(plan, maps, scale, bumpGain, {}, true);
    const v = program.nativeExpressions;
    m.customProgramCacheKey = () => JSON.stringify(['native-principled', program.declarations, program.valueLines, program.normalLines, v, showRadiance]);
    m.onBeforeCompile = shader => {
        if (showRadiance) writeRadiance(shader);
        program.prepare(shader);
        Object.assign(shader.uniforms, program.uniforms);
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <transmission_pars_fragment>', x => x + '\n' + program.declarations + '\n' + program.functions)
            .replace('#include <color_fragment>', x => x + '\n' + program.valueLines +
                `\ndiffuseColor.rgb = ${v.color};\ndiffuseColor.a = clamp(${v.alpha},0.0,1.0);`)
            .replace('#include <roughnessmap_fragment>', x => x + `\nroughnessFactor = clamp(${v.roughness},0.0,1.0);`)
            .replace('#include <metalnessmap_fragment>', x => x + `\nmetalnessFactor = clamp(${v.metallic},0.0,1.0);`)
            .replace('#include <emissivemap_fragment>', x => x + `\ntotalEmissiveRadiance = ${v.emission};`);
        if (program.normalLines) shader.fragmentShader = shader.fragmentShader.replace('#include <normal_fragment_maps>', x =>
            x + '\n' + program.normalLines + `\nnormal = surfaceNode${p.normal.index};`);
    };
    return m;
}
