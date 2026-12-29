import { FrontSide } from 'three/src/constants.js';
import { Vector3 } from 'three/src/math/Vector3.js';

// LENSES covers the faces, while Lense_Refract covers the bevel. Use the
// nominal transmission on the faces and shade only the front surface.
export function gradientCoating(material, p, sharedTransmission, radiance = false) {
    material.side = FrontSide;
    material.transparent = true;
    material.depthWrite = false;
    material.customProgramCacheKey = () => 'gradient-coating' + (radiance ? '-radiance' : '');
    material.onBeforeCompile = shader => {
        shader.uniforms.sharedTransmission = sharedTransmission;
        for (const [key, value] of Object.entries(p)) {
            shader.uniforms['coat_' + key] = {value: Array.isArray(value) ? new Vector3(...value) : value};
        }
        shader.vertexShader = `
            varying float lensHeight;
            uniform float coat_minY, coat_maxY;
        ` + shader.vertexShader.replace('#include <begin_vertex>', `
            #include <begin_vertex>
            lensHeight = clamp((position.y - coat_minY) / (coat_maxY - coat_minY), 0.0, 1.0);
        `);
        shader.fragmentShader = `
            varying float lensHeight;
            uniform float sharedTransmission;
            uniform vec3 coat_top, coat_bottom;
            uniform float coat_offset, coat_slope, coat_gloss, coat_reflection, coat_highlight;
        ` + shader.fragmentShader.replace('#include <opaque_fragment>', `
            float ramp = clamp(coat_offset + coat_slope * lensHeight, 0.0, 1.0);
            vec3 tint = mix(coat_top, coat_bottom, ramp);
            float edge = 1.0 - clamp(abs(dot(normal, geometryViewDir)), 0.0, 1.0);
            float outer = coat_reflection * (0.02 + 0.12 * (0.0625 + 0.9375 * pow(edge, 5.0)));
            vec3 env = vec3(0.0);
            #ifdef USE_ENVMAP
                env = getIBLRadiance(geometryViewDir, normal, 0.0);
            #endif
            // Straight alpha approximates colored transmittance. Leave the
            // neutral part to the background and add only chroma and gloss.
            float neutral = min(tint.r, min(tint.g, tint.b));
            diffuseColor.a = 1.0 - sharedTransmission * neutral * (1.0 - coat_gloss) * (1.0 - outer);
            vec3 inner = mix(sharedTransmission * (tint - vec3(neutral)), tint * env, coat_gloss);
            ${radiance ? 'gl_FragColor = vec4(mix(inner, coat_highlight * env, outer), 1.0);'
                : 'outgoingLight = mix(inner, coat_highlight * env, outer) / max(diffuseColor.a, 0.0001);\n#include <opaque_fragment>'}
        `);
    };
}

export function clearPad(material, p, radiance = false) {
    material.transparent = true;
    material.depthWrite = false;
    material.color.setRGB(...p.color);
    material.ior = p.ior;
    material.roughness = p.roughness;
    material.customProgramCacheKey = () => 'clear-pad' + (radiance ? '-radiance' : '');
    material.onBeforeCompile = shader => {
        shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', `
            float edge = 1.0 - clamp(abs(dot(normal, geometryViewDir)), 0.0, 1.0);
            float f0 = pow((material.ior - 1.0) / (material.ior + 1.0), 2.0);
            diffuseColor.a = mix(f0, 1.0, pow(edge, 5.0));
            outgoingLight = vec3(0.0);
            #ifdef USE_ENVMAP
                outgoingLight = diffuseColor.rgb * getIBLRadiance(geometryViewDir, normal, material.roughness);
            #endif
            ${radiance ? 'gl_FragColor = vec4(outgoingLight * diffuseColor.a, 1.0);' : '#include <opaque_fragment>'}
        `);
    };
}

const coating = /* glsl */ `
vec3 eyewearCoating(float c) {
    // Dielectric Fresnel is the coordinate into the Blender LENSES color ramp.
    const float eta2 = 1.25 * 1.25;
    float t = sqrt(eta2 - 1.0 + c*c);
    float s = (c-t) / (c+t);
    float p = (eta2*c-t) / (eta2*c+t);
    float f = 0.5 * (s*s + p*p);
    vec3 rgb = vec3(0.0, 0.19549, 0.2);
    rgb = mix(rgb, vec3(0.08972, 0.23309, 0.31148), clamp((f-0.00455)/0.01136, 0.0, 1.0));
    rgb = mix(rgb, vec3(0.26826, 0.28873, 0.46472), clamp((f-0.01591)/0.175, 0.0, 1.0));
    rgb = mix(rgb, vec3(0.68239, 0.39247, 0.7), clamp((f-0.19091)/0.21818, 0.0, 1.0));
    rgb = mix(rgb, vec3(0.7, 0.45361, 0.61299), clamp((f-0.40909)/0.45, 0.0, 1.0));
    return mix(vec3(max(rgb.r, max(rgb.g, rgb.b))), rgb, 0.5);
}
`;

const reflection = /* glsl */ `
    float cosine = clamp(abs(dot(normal, geometryViewDir)), 0.0, 1.0);
    float facing = 1.0 - cosine;
    vec3 reflected = vec3(0.0);
    #ifdef USE_ENVMAP
        reflected = getIBLRadiance(geometryViewDir, normal, 0.0);
    #endif
`;

const lens = /* glsl */ `
    // Clear coatings have little absorption. Use their normal-incidence
    // opacity as the response exponent and preserve reflected radiance.
    float coatingAlpha = 0.025 + 0.25 * facing;
    diffuseColor.a = 1.0 - (1.0 - coatingAlpha) * pow(sharedTransmission, 0.025);
    outgoingLight = reflected * eyewearCoating(cosine) * (coatingAlpha / diffuseColor.a);
`;

export function coatLens(material, volume, radiance = false) {
    material.transparent = true;
    material.depthWrite = false;
    material.customProgramCacheKey = () => 'eyewear-lens' + (radiance ? '-radiance' : '');
    material.onBeforeCompile = shader => {
        // Keep Three's normal handling, filtered environment, tone mapping and output encoding.
        shader.uniforms.sharedTransmission = volume.sharedTransmission;
        shader.fragmentShader = 'uniform float sharedTransmission;\n' + coating + shader.fragmentShader.replace(
            '#include <opaque_fragment>',
            reflection + (radiance
                ? 'gl_FragColor = vec4(reflected * eyewearCoating(cosine) * (0.025 + 0.25 * facing), 1.0);'
                : lens + '\n#include <opaque_fragment>')
        );
    };
}
