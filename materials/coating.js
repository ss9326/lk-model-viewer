import { FrontSide } from 'three/src/constants.js';
import { Vector3 } from 'three/src/math/Vector3.js';

// LENSES covers the faces, while Lense_Refract covers the bevel. Use the
// nominal transmission on the faces and shade only the front surface.
export function gradientCoating(material, p, sharedTransmission) {
    material.side = FrontSide;
    material.transparent = true;
    material.depthWrite = false;
    material.customProgramCacheKey = () => 'gradient-coating';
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
            outgoingLight = mix(inner, coat_highlight * env, outer) / max(diffuseColor.a, 0.0001);
            #include <opaque_fragment>
        `);
    };
}

export function clearPad(material, p) {
    material.transparent = true;
    material.depthWrite = false;
    material.color.setRGB(...p.color);
    material.ior = p.ior;
    material.roughness = p.roughness;
    material.customProgramCacheKey = () => 'clear-pad';
    material.onBeforeCompile = shader => {
        shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', `
            float edge = 1.0 - clamp(abs(dot(normal, geometryViewDir)), 0.0, 1.0);
            float f0 = pow((material.ior - 1.0) / (material.ior + 1.0), 2.0);
            diffuseColor.a = mix(f0, 1.0, pow(edge, 5.0));
            outgoingLight = vec3(0.0);
            #ifdef USE_ENVMAP
                outgoingLight = diffuseColor.rgb * getIBLRadiance(geometryViewDir, normal, material.roughness);
            #endif
            #include <opaque_fragment>
        `);
    };
}
