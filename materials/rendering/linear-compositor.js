// Graph-only presentation pass. Blend scene radiance in RGBA16F, then apply
// the same Three tone mapper/output transform once to the composed pixel.
import {
    ACESFilmicToneMapping, LinearToneMapping, HalfFloatType, LinearFilter, NoBlending,
    DataTexture, FloatType, RGBAFormat, DataUtils,
    WebGLRenderTarget, ShaderMaterial, Mesh, PlaneGeometry, Scene, Camera,
    Vector4, LinearSRGBColorSpace,
} from 'three';

const inputInverse = [1.76474097,-.67577768,-.08896329,-.14702785,1.16025151,-.01322366,-.03633683,-.16243644,1.19877327];
const outputInverse = [.64303825,.31118675,.04577546,.05926869,.93143649,.00929492,.00596190,.06392902,.93011838];
const multiply = (m,c) => [0,1,2].map(i => m[i*3]*c[0]+m[i*3+1]*c[1]+m[i*3+2]*c[2]);
const linear = x => (x/=255) <= .04045 ? x/12.92 : ((x+.055)/1.055)**2.4;

// Invert Three r174 ACES (same fit as ViewerSkyboxColor on Android).
export function acesSkyRadiance(rgb, exposure = 1) {
    const fitted = multiply(outputInverse, rgb.map(linear));
    const input = fitted.map(y => {
        const a=1-.983729*y, b=.0245786-.432951*y, c=-.000090537-.238081*y;
        return (-b+Math.sqrt(Math.max(b*b-4*a*c,0)))/(2*a);
    });
    return multiply(inputInverse,input).map(x => Math.min(48,Math.max(0,x*.6/Math.max(exposure,1e-6))));
}

export function linearSkyRadiance(rgb, exposure = 1) {
    return rgb.map(x => linear(x)/Math.max(exposure,1e-6));
}

// The three uniform JPEGs bundled with the viewer have these exact source
// RGB values. Lighting uses the original independent HDR, never this override.
const uniformSkyboxes = {
    'bg_offwhite.jpg':[248,249,254], 'bg_grey.jpg':[221,221,221], 'bg_beige.jpg':[250,240,230],
};

export function createLinearGraphComposer(element, preserveSkybox = () => true, reportStatus = () => {}, reportProbe = () => {}) {
    let renderer, scene, target, lastStatus, probePoint;
    const status = message => {
        if (lastStatus !== message) { lastStatus=message; reportStatus(message); }
    };
    const probe = message => {
        if (probePoint) { probePoint=undefined; reportProbe(message); }
    };
    const viewport = new Vector4(), savedViewport = new Vector4(), savedScissor = new Vector4();
    const resolve = new Scene(), camera = new Camera();
    // Emit the compensated sky radiance in a fragment shader rather than
    // depending on the clear-color path to preserve values greater than 1.
    const sky = new DataTexture(new Float32Array([0,0,0,1]),1,1,RGBAFormat,FloatType);
    sky.colorSpace=LinearSRGBColorSpace;
    const material = new ShaderMaterial({
        uniforms: { source: {value:null} },
        depthTest:false, depthWrite:false, blending:NoBlending,
        vertexShader: 'varying vec2 texUV; void main(){texUV=uv;gl_Position=vec4(position.xy,0.0,1.0);}',
        fragmentShader: `
            uniform sampler2D source;
            varying vec2 texUV;
            void main() {
                gl_FragColor = texture2D(source,texUV);
                float coverage=gl_FragColor.a;
                if(coverage>1e-6) gl_FragColor.rgb/=coverage;
                #include <tonemapping_fragment>
                #include <colorspace_fragment>
                if(coverage>1e-6) gl_FragColor.rgb*=coverage;
            }`
    });
    const quad = new Mesh(new PlaneGeometry(2,2), material);
    quad.frustumCulled=false;
    resolve.add(quad);
    return {
        setRenderer(value) { renderer=value; },
        setMainScene(value) { scene=value; },
        setMainCamera() {}, setSize() {}, beforeRender() {},
        requestProbe(x=0,y=0) { probePoint=[x,y]; },
        render() {
            // Explicitly report fallback, rather than interpreting a checked
            // checkbox as proof that the HDR compositor actually ran.
            renderer.toneMapping=scene.toneMapping;
            renderer.autoClear=true;
            const aces=scene.toneMapping===ACESFilmicToneMapping;
            const linearTone=scene.toneMapping===LinearToneMapping;
            const floatSupported=renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float');
            if (!(aces||linearTone) || !floatSupported) {
                const reason=!(aces||linearTone) ? 'unsupported tone mapper' : 'no float render target';
                status('Display-space fallback: '+reason);
                probe('No HDR target: '+reason);
                renderer.render(scene,scene.camera);
                return;
            }
            renderer.getCurrentViewport(viewport);
            if (!viewport.z || !viewport.w) return;
            renderer.getViewport(savedViewport);
            renderer.getScissor(savedScissor);
            const scissorTest=renderer.getScissorTest(), destination=renderer.getRenderTarget();
            if (!target) {
                target=new WebGLRenderTarget(viewport.z,viewport.w,{
                    type:HalfFloatType, minFilter:LinearFilter, magFilter:LinearFilter, depthBuffer:true,
                    colorSpace:LinearSRGBColorSpace,
                });
                material.uniforms.source.value=target.texture;
            } else target.setSize(viewport.z,viewport.w);
            const originalBackground=scene.background;
            const originalIntensity=scene.backgroundIntensity;
            const name=element.skyboxImage?.split('/').pop();
            const rgb=uniformSkyboxes[name];
            const compensated=!!(rgb && originalBackground && preserveSkybox());
            if (rgb && originalBackground) {
                const expected=compensated ? (aces ? acesSkyRadiance : linearSkyRadiance)(rgb,renderer.toneMappingExposure) : rgb.map(linear);
                if (expected.some((v,i)=>Math.fround(v)!==sky.image.data[i]) || sky.version===0) {
                    sky.image.data.set(expected);
                    sky.needsUpdate=true;
                }
                scene.background=sky;
                scene.backgroundIntensity=1;
            }
            status('HDR active · '+(aces?'ACES':'Linear')+(compensated?' · compensated sky':' · uncompensated sky'));
            try {
                renderer.setRenderTarget(target);
                renderer.setScissorTest(false);
                renderer.render(scene,scene.camera);
                if (probePoint) {
                    const [u,v]=probePoint;
                    const pixelIndex=(p, size) => Math.max(0,Math.min(size-1,Math.floor(p*size)));
                    const x=pixelIndex(u,target.width), y=pixelIndex(v,target.height);
                    const pixel=new Uint16Array(4).fill(0x7e00); // half-float NaN if readback fails
                    try {
                        renderer.readRenderTargetPixels(target,x,target.height-1-y,1,1,pixel);
                        const measured=Array.from(pixel,DataUtils.fromHalfFloat);
                        const fmt=values=>values.map(v=>v.toFixed(3)).join(', ');
                        probe(measured.every(Number.isFinite) ?
                            `Linear RGBA at (${x}, ${y}) of ${target.width}×${target.height}: ${fmt(measured)}` :
                            'HDR pixel readback unavailable');
                    } catch (error) { probe('HDR readback failed: '+error.message); }
                }
            } finally {
                scene.background=originalBackground;
                scene.backgroundIntensity=originalIntensity;
                renderer.setRenderTarget(destination);
                renderer.setViewport(savedViewport);
                renderer.setScissor(savedScissor);
                renderer.setScissorTest(scissorTest);
            }
            renderer.render(resolve,camera);
        },
        dispose() {
            target?.dispose();
            sky.dispose();
            material.dispose();
            quad.geometry.dispose();
        }
    };
}
