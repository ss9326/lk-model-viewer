import { compileGraph } from './materials/graph/compiler.js';
import { embeddedGraphs, modelScale, bindModel } from './materials/index.js';
import { emitFrame } from './materials/rendering/shader-builder.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MeshStandardMaterial, MeshPhysicalMaterial, Texture, Group, Mesh, ShaderLib, Scene, PerspectiveCamera, FrontSide, BackSide, DoubleSide, CustomBlending, NoBlending, OneFactor, OneMinusSrcAlphaFactor, RepeatWrapping, SrcColorFactor, ZeroFactor } from 'three';
import { createFpsSampler } from './fps.js';
import { reframeLoadedAsset } from './camera-framing.js';

// References are data, so these fixtures can round-trip through JSON.
// A bare reference selects the primary output. Colors are linear RGB.
function builder() {
    const nodes = {};
    return {
        node(type, inputs = {}) {
            const node = 'n' + Object.keys(nodes).length;
            nodes[node] = {type, inputs};
            return {node};
        },
        socket(ref, output) { return {node: ref.node, output}; },
        output(surface) { return {version: 1, nodes, surface}; }
    };
}

function glbParser(sku) {
    const glb = readFileSync(new URL('./public/static/image/sku_' + sku + '.glb', import.meta.url));
    const json = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString());
    return {json, getDependency(kind, index) {
        assert.equal(kind, 'texture');
        const image = json.images[json.textures[index].source];
        const offset = 20 + glb.readUInt32LE(12) + 8 + json.bufferViews[image.bufferView].byteOffset;
        if (image.mimeType === 'image/png') assert.equal(glb.readUInt32BE(offset), 0x89504e47);
        else assert.equal(glb.readUInt16BE(offset), 0xffd8);
        return new Texture();
    }};
}

const frameGraph = glbParser('241189').json.asset.extras.lkEyewear.materials.m1;
async function fixture(sku) {
    const parser = glbParser(sku);
    const {json} = parser;
    const root = new Group();
    root.resolve = await embeddedGraphs({parser}, sku);
    root.scaleFactor = modelScale(json);
    for (const { name, alphaMode, extensions, emissiveTexture } of json.materials) {
        const Material = extensions?.KHR_materials_ior ? MeshPhysicalMaterial : MeshStandardMaterial;
        const material = new Material({ name, transparent: alphaMode === 'BLEND' });
        if (emissiveTexture) material.emissiveMap = new Texture();
        const mesh = new Mesh(undefined, material);
        mesh.userData.associations = {meshes: 0, primitives: json.meshes[0].primitives.findIndex(p => p.material === root.children.length)};
        root.add(mesh);
    }
    return root;
}

function shaderFor(material) {
    const shader = { uniforms: {}, vertexShader: ShaderLib.physical.vertexShader, fragmentShader: ShaderLib.physical.fragmentShader };
    material.onBeforeCompile(shader);
    return shader;
}

function fragment(material) {
    return shaderFor(material).fragmentShader;
}

test('241189 switches frame shaders, retains the coating and restores exact GLB materials', async () => {
    const root = await fixture('241189');
    const original = root.children.map(mesh => mesh.material);
    const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
    const frame = () => root.children.find(m => m.material.name === 'GLTF_Frame').material;
    const lens = () => root.children.find(m => m.material.name === 'GLTF_Eye_Lens').material;
    assert.ok(binding.apply());
    assert.equal(frame().transmission, 1);
    assert.ok(Math.abs(frame().ior - (1.45)) < 1e-5);
    const graph = fragment(frame());
    assert.match(graph, /float glassWeight = 1.0 - clamp\(abs\(dot\(normal,/);
    assert.match(graph, /material.clearcoat \*= glassWeight/);
    assert.match(graph, /vec2 uv = clamp\(entryUV/);
    assert.match(graph, /textureLod\(transmissionSamplerMap, uv, 0.0\)/);
    assert.ok(Math.abs(frame().emissive.b - (0.3)) < 1e-5);
    assert.match(fragment(lens()), /eyewearCoating\(cosine\)/);
    const coating = fragment(lens());
    let disposed = false;
    frame().addEventListener('dispose', () => { disposed = true; });
    binding.apply('graph', true);
    assert.ok(disposed);
    assert.equal(frame().transmission, 1);
    assert.match(fragment(frame()), /surfaceNode/);
    assert.equal(fragment(lens()), coating);
    binding.apply('original');
    root.children.forEach((mesh, i) => assert.equal(mesh.material, original[i]));
});

test('unsupported SKU restores the original GLB by default', async () => {
    const root = await fixture('206272');
    const originals = root.children.map(mesh => mesh.material);
    assert.equal(bindModel(root, root.resolve, undefined, root.scaleFactor).apply(), false);
    root.children.forEach((mesh, i) => assert.equal(mesh.material, originals[i]));
});

test('unrecognized materials and shared array slots survive repeated comparisons', () => {
    const plain = new MeshStandardMaterial();
    const frame = new MeshStandardMaterial({name: 'GLTF_Frame', transparent: true});
    const original = [plain, frame, frame];
    const mesh = new Mesh(undefined, original);
    const entry = {graph: frameGraph};
    const binding = bindModel(mesh, (_, source) => source === frame ? entry : undefined);
    for (const bounce of [false, true, false]) {
        binding.apply('graph', bounce);
        assert.equal(mesh.material[0], plain);
        assert.equal(mesh.material[1], mesh.material[2]);
        assert.notEqual(mesh.material[1], frame);
    }
    binding.restore();
    assert.equal(mesh.material, original);
    assert.equal(bindModel(new Mesh(undefined, plain)).apply('graph'), false);
});

test('Graph captures only the frame, resizes with the viewport and releases the pass', async () => {
    const root = await fixture('241189');
    const scene = new Scene();
    scene.add(root);
    const previous = scene.onBeforeRender;
    const binding = bindModel(root, root.resolve, scene, root.scaleFactor);
    binding.apply('graph');
    const frame = root.children.find(m => m.material.name === 'GLTF_Frame');
    const shader = { uniforms: {}, vertexShader: ShaderLib.physical.vertexShader, fragmentShader: ShaderLib.physical.fragmentShader };
    frame.material.onBeforeCompile(shader);
    assert.match(shader.fragmentShader, /refract\(ray, inward, material.ior\)/);
    assert.match(shader.fragmentShader, /volumeAttenuation\(path,/);
    const camera = new PerspectiveCamera();
    const destination = {};
    let width = 800, active, target, back;
    const renderer = {
        extensions: { has: () => true },
        getCurrentViewport: v => v.set(0, 0, width, 600),
        getClearColor() {}, getClearAlpha: () => 1, setClearColor() {},
        setRenderTarget: t => { active = t; },
        render(pass, cam) {
            assert.equal(cam, camera);
            assert.equal(pass.children.length, 1);
            const proxy = pass.children[0];
            assert.equal(proxy.geometry, frame.geometry);
            assert.deepEqual(proxy.matrix.elements, frame.matrixWorld.elements);
            if (proxy.material.side !== BackSide) return;
            target = active;
            back = proxy.material;
        }
    };
    const draw = () => scene.onBeforeRender(renderer, scene, camera, destination);
    root.position.x = 0.03;
    scene.updateMatrixWorld();
    draw();
    assert.equal(active, destination);
    assert.equal(back.side, BackSide);
    assert.equal(shader.uniforms.frameBack.value, target.texture);
    assert.equal(target.width, 800);
    width = 420;
    draw();
    assert.equal(target.width, 420);
    let disposed = 0;
    for (const resource of [target, back]) resource.addEventListener('dispose', () => disposed++);
    renderer.extensions.has = () => false;
    draw();
    assert.equal(shader.uniforms.frameBack.value, null);
    binding.apply('original');
    assert.equal(disposed, 2);
    assert.equal(scene.onBeforeRender, previous);
    binding.apply('graph');
    binding.restore();
    assert.equal(scene.onBeforeRender, previous);
});

test('Internal reflection captures both sides only while enabled', async () => {
    const scene = new Scene();
    const root = await fixture('241189');
    scene.add(root);
    const binding = bindModel(root, root.resolve, scene, root.scaleFactor);
    const frame = root.children.find(m => m.material.name === 'GLTF_Frame');
    const passes = [];
    let active;
    const renderer = {
        extensions: { has: () => true },
        getCurrentViewport: v => v.set(0, 0, 640, 480),
        getClearColor() {}, getClearAlpha: () => 1, setClearColor() {},
        setRenderTarget: t => { active = t; },
        render(pass) {
            passes.push({target: active, material: pass.overrideMaterial ?? pass.children[0].material});
        }
    };
    binding.apply('graph', true);
    const key = frame.material.customProgramCacheKey();
    const shader = { uniforms: {}, vertexShader: ShaderLib.physical.vertexShader, fragmentShader: ShaderLib.physical.fragmentShader };
    frame.material.onBeforeCompile(shader);
    assert.match(shader.fragmentShader, /#define FRAME_BOUNCE/);
    assert.doesNotMatch(shader.fragmentShader, /#define EXIT_FRESNEL/);
    scene.onBeforeRender(renderer, scene, new PerspectiveCamera(), null);
    assert.deepEqual(passes.map(p => p.material.side), [BackSide, FrontSide, FrontSide, FrontSide]);
    assert.equal(shader.uniforms.frameBack.value, passes[0].target.texture);
    assert.equal(shader.uniforms.frameBeyond.value, passes[2].target.texture);
    assert.equal(shader.uniforms.frameFront.value, passes[3].target.texture);
    let disposed = 0;
    for (const {target, material} of passes) {
        target.addEventListener('dispose', () => disposed++);
        material.addEventListener('dispose', () => disposed++);
    }
    binding.apply('graph', false);
    assert.equal(disposed, 8);
    assert.equal(shader.uniforms.frameFront.value, null);
    assert.notEqual(frame.material.customProgramCacheKey(), key);
    assert.doesNotMatch(fragment(frame.material), /#define FRAME_BOUNCE/);
    assert.doesNotMatch(fragment(frame.material), /#define EXIT_FRESNEL/);
    binding.apply('graph', false, true);
    assert.doesNotMatch(fragment(frame.material), /#define FRAME_BOUNCE/);
    assert.match(fragment(frame.material), /#define EXIT_FRESNEL/);
    assert.match(fragment(frame.material), /getIBLRadiance\(-ray, inward/);
    passes.length = 0;
    scene.onBeforeRender(renderer, scene, new PerspectiveCamera(), null);
    assert.deepEqual(passes.map(p => p.material.side), [BackSide, FrontSide, FrontSide]);
    binding.restore();
});

test('246707 applies independent front and temple settings only to that SKU', async () => {
    const root = await fixture('246707');
    const originals = root.children.map(m => m.material);
    const byName = name => root.children.find(m => m.material.name === name).material;
    const texture = byName('Colored Glass (Lumi).001').emissiveMap;
    assert.ok(texture);
    assert.equal(bindModel(root).apply('graph'), false);
    const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
    assert.ok(binding.apply('graph', true));
    const front = byName('Colored Glass (Lumi)');
    const temple = byName('Colored Glass (Lumi).001');
    assert.ok(Math.abs(front.color.r - (0.09084)) < 1e-5);
    assert.equal(front.map, null);
    assert.notEqual(temple.map, texture);
    assert.equal(temple.map.colorSpace, "srgb");
    assert.equal(temple.emissiveMap, temple.map);
    assert.ok(Object.values(shaderFor(front).uniforms).some(u => Math.abs(u.value?.y - 0.39276) < 1e-5));
    assert.ok(Object.values(shaderFor(temple).uniforms).some(u => Math.abs(u.value - 0.31623) < 1e-5));
    assert.match(fragment(byName('LENSES')), /eyewearCoating\(cosine\)/);
    assert.ok(Math.abs(byName('Metal').roughness - (0.44721)) < 1e-5);
    assert.equal(byName('LOGO').metalness, 0);
    for (const m of [front, temple]) {
        assert.ok(m.thickness > 0.12 && m.thickness < 0.13);
        assert.match(fragment(m), /#define FRAME_BOUNCE/);
    }
    binding.apply('original');
    root.children.forEach((m, i) => assert.equal(m.material, originals[i]));
});

test('246707 Graph captures the rear pattern separately and releases it on mode change', async () => {
    const scene = new Scene();
    const root = await fixture('246707');
    scene.add(root);
    const binding = bindModel(root, root.resolve, scene, root.scaleFactor);
    binding.apply('graph', true);
    const [frame, temple] = root.children.map(m => m.material).filter(m => m.transmission);
    assert.equal(frame.defines.LUMI_TINT, 1);
    assert.equal(frame.defines.LUMI_PATTERN, undefined);
    assert.equal(temple.defines.LUMI_PATTERN, 1);
    const shader = { uniforms: {}, vertexShader: ShaderLib.physical.vertexShader, fragmentShader: ShaderLib.physical.fragmentShader };
    temple.onBeforeCompile(shader);
    assert.match(shader.fragmentShader, /straightThrough \*= rearColor\(uv, rear/);
    assert.match(shader.fragmentShader, /vec3 straightThrough = occludedFrame/);
    assert.match(shader.fragmentShader, /sceneBehind\(sampleUV/);
    assert.match(shader.fragmentShader, /frostSum \/ validCount/);
    assert.match(shader.fragmentShader, /background \*= rearColor\(tapUV/);
    const targets = [];
    const renderer = {
        extensions: { has: () => true },
        getCurrentViewport: v => v.set(0, 0, 640, 480),
        getClearColor() {}, getClearAlpha: () => 1, setClearColor() {},
        setRenderTarget(t) { if (t) targets.push(t); },
        render(pass) {
            if (pass.overrideMaterial) {
                assert.equal(pass.overrideMaterial.defines.CAPTURE_TINT, undefined);
                return;
            }
            if (pass.children[0].material.side !== BackSide) return;
            const [plain, patterned] = pass.children.map(m => m.material);
            assert.equal(plain.defines.TEMPLE_TINT, undefined);
            assert.equal(patterned.uniforms.templeMap.value, temple.map);
        }
    };
    scene.onBeforeRender(renderer, scene, new PerspectiveCamera(), null);
    assert.deepEqual(targets.map(t => t.textures.length), [2, 1, 1, 1]);
    assert.equal(shader.uniforms.frameTint.value, targets[0].textures[1]);
    binding.apply('original');
    assert.equal(shader.uniforms.frameTint.value, null);
    binding.restore();
});

test('246707 fixed transmission applies to the Graph frame, temples and lenses and survives bounce changes', async () => {
    const root = await fixture('246707');
    const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
    const uniforms = name => {
        const shader = { uniforms: {}, vertexShader: ShaderLib.physical.vertexShader, fragmentShader: ShaderLib.physical.fragmentShader };
        root.children.find(m => m.material.name === name).material.onBeforeCompile(shader);
        return shader.uniforms;
    };
    binding.apply('graph');
    const control = uniforms('Colored Glass (Lumi)').sharedTransmission;
    assert.equal(control.value, 0.25);
    assert.equal(uniforms('Colored Glass (Lumi).001').sharedTransmission, control);
    assert.equal(uniforms('LENSES').sharedTransmission, control);
    binding.apply('graph', true);
    assert.equal(uniforms('Colored Glass (Lumi)').sharedTransmission.value, 0.25);
    binding.apply('original');
    assert.equal(uniforms('Colored Glass (Lumi)').sharedTransmission, undefined);
    binding.restore();
});

test('246707 rear tint toggles both surfaces independently of transmission and bounce', async () => {
    const root = await fixture('246707');
    const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
    const compile = name => {
        const shader = { uniforms: {}, vertexShader: ShaderLib.physical.vertexShader, fragmentShader: ShaderLib.physical.fragmentShader };
        root.children.find(m => m.material.name === name).material.onBeforeCompile(shader);
        return shader.uniforms;
    };
    binding.apply('graph');
    const front = compile('Colored Glass (Lumi)');
    const temple = compile('Colored Glass (Lumi).001');
    assert.equal(front.rearTintEnabled.value, true);
    assert.equal(temple.rearTintEnabled, front.rearTintEnabled);
    binding.setRearTint(false);
    assert.equal(temple.rearTintEnabled.value, false);
    assert.equal(front.sharedTransmission.value, 0.25);
    binding.apply('graph', true);
    assert.equal(compile('Colored Glass (Lumi)').rearTintEnabled.value, false);
    binding.setRearTint(true);
    assert.equal(compile('Colored Glass (Lumi).001').rearTintEnabled.value, true);
    binding.apply('original');
    assert.equal(compile('Colored Glass (Lumi)').rearTintEnabled, undefined);
    binding.restore();
});

test('241189 Graph uses the global rear tint without a pattern buffer', async () => {
    const sku = '241189';
    const root = await fixture(sku);
    const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
    binding.setRearTint(false);
    for (const bounce of [false, true]) {
        binding.apply('graph', bounce);
        const frames = root.children.filter(m => m.material.transmission === 1 &&
            ['GLTF_Frame', 'GLTF_Temple'].includes(m.material.name));
        assert.ok(frames.length);
        for (const {material} of frames) {
            const shader = {uniforms: {}, fragmentShader: ShaderLib.physical.fragmentShader};
            material.onBeforeCompile(shader);
            assert.equal(shader.uniforms.frameTint, undefined);
            assert.equal(shader.uniforms.rearTintEnabled.value, bounce);
            assert.match(shader.fragmentShader, /vec3 entryTint = graphParam\d+;/);
            assert.match(shader.fragmentShader, /straightThrough \*= rearColor/);
            assert.match(shader.fragmentShader, /background \*= rearColor/);
        }
        binding.setRearTint(true);
    }
});

test('graphs survive serialization and reject cycles, type errors and unknown nodes', () => {
    const graph = JSON.parse(JSON.stringify(frameGraph));
    const input = graph.nodes[graph.surface.node].inputs;
    assert.ok(Math.abs(compileGraph(graph).glass.ior - (1.45)) < 1e-5);
    input.factor = input.a;
    assert.throws(() => compileGraph(graph), /Expected float/);
    input.factor = 0.2;
    input.a = graph.surface;
    assert.throws(() => compileGraph(graph), /Cycle/);
    input.a = {node: 'missing'};
    assert.throws(() => compileGraph(graph), /Missing/);
    graph.nodes.missing = {type: 'Mystery'};
    assert.throws(() => compileGraph(graph), /Unknown node/);
});

test('changing a weight updates uniforms, switching the mix inputs changes code', () => {
    const graph = structuredClone(frameGraph);
    const p = graph.nodes[graph.nodes[graph.surface.node].inputs.a.node].inputs;
    const original = emitFrame(compileGraph(graph));
    p.factor = 0.42;
    const variant = emitFrame(compileGraph(graph));
    assert.equal(variant.combine, original.combine);
    assert.notDeepEqual(variant.uniforms, original.uniforms);
    [p.a, p.b] = [p.b, p.a];
    assert.notEqual(emitFrame(compileGraph(graph)).combine, original.combine);
});

for (const sku of ['241189', '246707']) {
    test(sku + ' Graph replaces all materials and shares live settings', async () => {
        const root = await fixture(sku);
        const scene = new Scene();
        const previous = scene.onBeforeRender;
        const binding = bindModel(root, root.resolve, scene, root.scaleFactor);
        const materials = () => root.children.map(m => m.material);
        const originals = materials();
        binding.setRearTint(false);
        assert.ok(binding.apply('graph', true));
        materials().forEach((m, i) => {
            assert.notEqual(m, originals[i]);
            if (!m.transmission) return;
            const shader = shaderFor(m);
            assert.match(shader.fragmentShader, /vec3 surfaceNode/);
            assert.match(shader.fragmentShader, /#define FRAME_BOUNCE/);
            assert.doesNotMatch(shader.fragmentShader, /undefined|NaN/);
            assert.equal(shader.uniforms.rearTintEnabled.value, false);
            if (m.name === 'Colored Glass (Lumi)') assert.equal(shader.uniforms.sharedTransmission.value, 0.25);
        });
        const frame = materials().find(m => m.transmission);
        const shader = shaderFor(frame);
        binding.setRearTint(true);
        assert.equal(shader.uniforms.rearTintEnabled.value, true);
        binding.apply('graph', false);
        const direct = materials().find(m => m.transmission);
        assert.notEqual(direct.customProgramCacheKey(), frame.customProgramCacheKey());
        assert.equal(shaderFor(direct).uniforms.frameFront, undefined);
        binding.restore();
        assert.equal(scene.onBeforeRender, previous);
        materials().forEach((m, i) => assert.equal(m, originals[i]));
    });
}

for (const sku of ['246450', '247173']) {
    test(sku + ' binds every GLB material and restores the originals', async () => {
        const root = await fixture(sku);
        const originals = root.children.map(mesh => mesh.material);
        const scene = new Scene();
        const before = scene.onBeforeRender;
        const binding = bindModel(root, root.resolve, scene, root.scaleFactor);
        const byName = name => root.children.find(mesh => mesh.material.name === name).material;
        for (const bounce of [true, false]) {
            assert.ok(binding.apply('graph', bounce));
            assert.notEqual(scene.onBeforeRender, before);
            root.children.forEach(({material}, i) => {
                assert.notEqual(material, originals[i]);
                const graph = root.resolve(root.children[i]).graph;
                compileGraph(JSON.parse(JSON.stringify(graph)));
                const shader = shaderFor(material);
                assert.doesNotMatch(shader.fragmentShader, /undefined|NaN/);
                if (material.transmission) {
                    assert.equal(!!shader.uniforms.frameFront, bounce);
                    assert.equal(material.side, FrontSide);
                    assert.equal(material.thickness, 0.003 / root.scaleFactor);
                }
            });
            let disposed = false;
            if (sku === '246450') {
                const coating = shaderFor(byName('LENSES'));
                assert.match(coating.vertexShader, /lensHeight = clamp/);
                assert.ok(Math.abs(coating.uniforms.coat_slope.value - (-0.6)) < 1e-5);
                assert.equal(byName('Lense_Refract').transmission, 1);
                assert.ok(Math.abs(byName('LOGO_Trans').opacity - (0.2)) < 1e-5);
                assert.equal(byName('Nose_Pad').ior, 2);
                assert.equal(byName('Metal ').metalness, 1);
                assert.match(fragment(byName('Colored Glass')), /vec3 surfaceNode\d+ = totalDiffuse;/);
                assert.doesNotMatch(fragment(byName('Colored Glass')), /totalSpecular \*/);
            } else {
                const bump = byName('Colored Glass bump');
                assert.equal(Object.hasOwn(root.resolve(root.children[3]).graph, 'bumpGain'), false);
                assert.equal(bump.bumpMap.flipY, false);
                assert.equal(bump.bumpMap.wrapS, RepeatWrapping);
                assert.equal(bump.bumpMap.wrapT, RepeatWrapping);
                assert.ok(Math.abs(bump.bumpScale - 0.6) < 1e-6);
                assert.match(fragment(bump), /#include <normal_fragment_maps>/);
                assert.equal(byName('Colored Glass').bumpMap, null);
                bump.bumpMap.addEventListener('dispose', () => { disposed = true; });
                assert.match(fragment(byName('LENSES')), /eyewearCoating/);
            }
            binding.apply('original');
            if (sku === '247173') assert.ok(disposed);
            assert.equal(scene.onBeforeRender, before);
            root.children.forEach((mesh, i) => assert.equal(mesh.material, originals[i]));
        }
    });
}

for (const sku of ['241189', '246707', '246450', '247173']) {
    test(sku + ' shares transmission across lens and frame in Graph', async () => {
        const root = await fixture(sku);
        const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
        binding.apply('graph');
        const control = () => {
            const materials = root.children.map(mesh => mesh.material);
            const lens = materials.find(m => ['LENSES', 'GLTF_Eye_Lens'].includes(m.name));
            const face = shaderFor(lens);
            const shared = face.uniforms.sharedTransmission;
            assert.ok(shared);
            assert.match(face.fragmentShader, /uniform float sharedTransmission/);
            if (sku === '246450') assert.match(face.fragmentShader, /1.0 - sharedTransmission \* neutral/);
            for (const material of materials) {
                if (material === lens) continue;
                const shader = shaderFor(material);
                if (material.transmission) {
                    assert.equal(shader.uniforms.sharedTransmission, shared);
                    assert.match(shader.fragmentShader, /straightThrough \*= pow\(sharedTransmission/);
                    assert.match(shader.fragmentShader, /for \(int tap = 0; tap < frostCount; \+\+tap\)/);
                    assert.match(shader.fragmentShader, /background \*= pow\(sharedTransmission/);
                    assert.match(shader.fragmentShader, /getTransmissionSample\(clamp\(uv, 0\.0, 1\.0\), min\(alpha \/ iorScale, 1\.0\), rayIOR\)/);
                    assert.match(shader.fragmentShader, /getIBLRadiance\(outsideRay, outsideRay, blur\)/);
                } else {
                    assert.equal(shader.uniforms.sharedTransmission, undefined);
                }
            }
            return shared;
        };
        const live = control();
        assert.equal(live.value, 0.25);
        binding.apply('graph', true);
        assert.equal(control().value, 0.25);
        binding.restore();
    });
}

test('two glass rays, independent normals, channels and shared texture samples', () => {
    const {node, socket, output} = builder();
    const tex = node('Image', {source: 'map'});
    const tint = node('Image', {source: 'emissiveMap', scale: [2, 1]});
    const normal = node('BumpNormal', {height: socket(tex, 'r'), strength: 1, distance: 0.01});
    const a = node('Glass', {color: tex, normal, ior: 1.4, roughness: 0});
    const b = node('Glass', {color: tint, ior: 1.6, roughness: socket(tex, 'g')});
    const graph = output(node('Mix', {a, b, factor: socket(tex, 'alpha')}));
    const mesh = new Mesh(undefined, new MeshStandardMaterial({map: new Texture(), emissiveMap: new Texture()}));
    mesh.material.name = 'fixture';
    const binding = bindModel(mesh, () => ({graph: structuredClone(graph)}));
    try {
        assert.ok(binding.apply('graph', true));
        const {uniforms, fragmentShader: src, vertexShader} = shaderFor(mesh.material);
        assert.equal(Object.values(uniforms).filter(u => u.value?.isTexture).length, 2);
        assert.equal(src.match(/= texture2D\(graphParam/g).length, 2);
        assert.ok(Object.values(uniforms).some(u => u.value === 6), 'global gain reaches BumpNormal');
        assert.equal(src.match(/= graphGlass\(/g).length, 2);
        assert.match(src, /graphGlass\(glass\d+, surfaceNode/);
        assert.match(src, /graphGlass\(glass\d+, normal/);
        assert.match(src, /sample0\.a/);
        assert.match(vertexShader, /graphUV = uv/);
        assert.doesNotMatch(src, /undefined/);
        assert.ok(src.indexOf('#include <transmission_fragment>') < src.indexOf('void main()'));
        assert.ok(src.indexOf('totalDiffuse = surfaceNode') > src.indexOf('void main()'));
    } finally {
        binding.restore();
    }
});

test('mixed opaque surfaces skip volume passes and support multiple emissions', () => {
    const {node, output} = builder();
    const mix = (a, b) => node('Mix', {a, b, factor: 0.5});
    const red = node('Emission', {color: [1,0,0], strength: 2});
    const blue = node('Emission', {color: [0,0,1], strength: 3});
    const metal = node('Glossy', {color: [1,1,1], roughness: 0.2});
    const diffuse = node('Diffuse', {color: [1,1,1]});
    const plan = compileGraph(output(mix(mix(red, blue), mix(metal, diffuse))));
    assert.equal(plan.volume, false);
    const shader = emitFrame(plan);
    assert.doesNotMatch(shader.functions, /frameBack/);
    assert.match(shader.combine, /graphDiffuse/);
    assert.match(shader.combine, /graphReflection/);
    assert.equal(shader.combine.match(/graphParam\d+ \* graphParam/g).length, 2);
});

test('facing blend defaults to 0.5 and curves only the mix factor', () => {
    function frame(blend) {
        const {node, output} = builder();
        const facing = node('Facing', blend === undefined ? {} : {blend});
        const body = node('Mix', {
            a: node('Transparent', {color: [1, 1, 1], rearColor: [1, 1, 1]}),
            b: node('Glass', {color: [0.2, 0.3, 0.8], ior: 1.45, roughness: 0}),
            factor: facing
        });
        const graph = output(node('Mix', {
            a: body,
            b: node('Glossy', {color: [0.8, 0.8, 0.8], roughness: 0}),
            factor: node('FresnelLevels', {f0: 0.04, low: 0.02, high: 0.14})
        }));
        const plan = compileGraph(graph);
        return {plan, program: emitFrame(plan)};
    }
    const plain = frame();
    assert.match(plain.program.combine, /getIBLRadiance\(geometryViewDir, normal, graphParam/);
    assert.equal(plain.plan.order.find(n => n.type === 'Facing').inputs.blend, 0.5);
    assert.match(plain.program.combine, /float surfaceNode\d+ = graphFacing;/);
    assert.match(plain.program.combine, /pow\(graphFacing, 5\.0\)/);
    assert.doesNotMatch(plain.program.declarations, /graphFacingBlend/);
    assert.throws(() => frame(1.5), /Facing\.blend/);

    const curved = frame(0.25);
    assert.equal(curved.plan.order.find(n => n.type === 'Facing').inputs.blend, 0.25);
    assert.match(curved.program.combine, /float surfaceNode\d+ = graphFacingBlend\(1\.0 - graphFacing, graphParam\d+\);/);
    assert.match(curved.program.combine, /pow\(graphFacing, 5\.0\)/);
    assert.match(curved.program.declarations, /if \(blend != 0\.5\)/);
    assert.equal(Object.values(curved.program.uniforms).filter(u => u.value === 0.25).length, 1);

    const {node, output} = builder();
    const glossy = color => node('Glossy', {color, roughness: 0});
    const independent = emitFrame(compileGraph(output(node('Mix', {
        a: glossy([1, 0, 0]), b: glossy([0, 0, 1]), factor: node('Facing', {blend: 0.8})
    }))));
    assert.match(independent.functions, /float graphFacingBlend/);
    assert.match(independent.combine, /graphFacingBlend\(clamp\(abs\(dot\(normal, geometryViewDir\)\)/);
    assert.doesNotMatch(independent.combine, /glassRear|glassWeight/);
});

test('transparent branches mix independent RGB filter colors without rear capture', () => {
    const {node, output} = builder();
    const clear = color => node('Transparent', {color, rearColor: color});
    const graph = output(node('Mix', {a: clear([1,0,0]), b: clear([0,1,0]), factor: 0.5}));
    const plan = compileGraph(graph);
    assert.equal(plan.pureTransparent,true);
    assert.equal(plan.volume,false);
    const program = emitFrame(plan);
    assert.doesNotMatch(program.functions, /graphTransparent\(/);
    assert.match(program.combine, /mix\(transmittanceNode0, transmittanceNode1,/);
    assert.equal(Object.values(program.uniforms).filter(({value}) => value.isVector3).length, 2);
});

test('rejects invalid output names and color connections to normal sockets', () => {
    const {node, output, socket} = builder();
    const tex = node('Image', {source: 'map'});
    assert.throws(() => compileGraph(output(node('Diffuse', {color: socket(tex, 'bad')}))), /Unknown output/);
    assert.throws(() => compileGraph(output(node('Diffuse', {color: tex, normal: tex}))), /Expected normal/);
});

test('247173 keeps the inner grooves in rear refraction and front bounce captures', async () => {
    const root = await fixture('247173');
    const scene = new Scene();
    const binding = bindModel(root, root.resolve, scene, root.scaleFactor);
    for (const bounce of [false, true]) {
        binding.apply('graph', bounce);
        const frame = root.children.filter(m => m.material.transmission);
        const index = frame.findIndex(m => m.material.name === 'Colored Glass bump');
        const source = frame[index].material;
        const sides = [];
        const renderer = {
            extensions: {has: () => true},
            getCurrentViewport: v => v.set(0, 0, 640, 480),
            getClearColor() {}, getClearAlpha: () => 1, setClearColor() {}, setRenderTarget() {},
            render(pass) {
                const capture = pass.overrideMaterial ?? pass.children[index].material;
                sides.push(capture.side);
                if (!capture.fragmentShader.includes('perturbNormalArb')) return;
                assert.equal(capture.defines.USE_BUMPMAP, 1);
                assert.equal(capture.uniforms.bumpMap.value, source.bumpMap);
                assert.equal(capture.uniforms.bumpScale.value, source.bumpScale);
                assert.match(capture.fragmentShader, /perturbNormalArb\(surfacePosition/);
                assert.equal(pass.children.find((_, i) => i !== index).material.uniforms.bumpMap, undefined);
            }
        };
        for (let i = 0; i < 2; i++) scene.onBeforeRender(renderer, scene, new PerspectiveCamera(), null);
        const layer = [BackSide, FrontSide, FrontSide];
        assert.deepEqual(sides, bounce ? [...layer, FrontSide, ...layer, FrontSide] : [...layer, ...layer]);
    }
    binding.restore();
});

test('rejects unsupported schemas and invalid primitive references', async () => {
    const parser = glbParser('241189');
    const data = parser.json.asset.extras.lkEyewear;
    data.schemaMajor = 2;
    await assert.rejects(embeddedGraphs({parser}), /Unsupported eyewear schema/);
    data.schemaMajor = 1;
    data.bindings[0].primitive = 99;
    await assert.rejects(embeddedGraphs({parser}), /Invalid eyewear binding/);
});

test('shared GLB material can drive different primitive graphs without SKU or names', async () => {
    const parser = glbParser('241189');
    delete parser.json.asset.extras.lkEyewear.sku;
    parser.json.meshes[0].primitives[1].material = 0;
    const root = new Group();
    const shared = new MeshStandardMaterial();
    for (const primitives of [0, 1]) {
        const mesh = new Mesh(undefined, shared);
        mesh.userData.associations = {meshes: 0, primitives};
        root.add(mesh);
    }
    const binding = bindModel(root, await embeddedGraphs({parser}));
    assert.ok(binding.apply());
    assert.equal(root.children[0].material.metalness, 1);
    assert.equal(root.children[1].material.transmission, 1);
    binding.restore();
    for (const mesh of root.children) assert.equal(mesh.material, shared);
});

test('real GLTFLoader primitive associations survive model-viewer scene cloning', async () => {
    const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
    const glb = readFileSync(new URL('./public/static/image/sku_246450.glb', import.meta.url));
    const {parser, scene} = await new GLTFLoader().parseAsync(Uint8Array.from(glb).buffer, '');
    // The vendored model-viewer copies these before cloning the cached scene.
    for (const [object, associations] of parser.associations) object.userData.associations = associations;
    const clone = scene.clone();
    const resolve = await embeddedGraphs({parser});
    let count = 0;
    clone.traverse(mesh => {
        if (mesh.isMesh && resolve(mesh)) count++;
    });
    assert.equal(count, 7);
});

test('frame width comes from the GLB bounds', () => {
    assert.ok(Math.abs(modelScale(glbParser('226588').json) - 0.124 / 5.02053) < 1e-4);
    assert.ok(Math.abs(modelScale(glbParser('246707').json) - 0.124 / 5.108) < 1e-4);
    assert.equal(modelScale(glbParser('241189').json), 1);
    assert.equal(modelScale({}), 1);
});

test('226588 uses Blender overrides without extras and restores all original materials', async () => {
    const root = await fixture('226588');
    const originals = root.children.map(mesh => mesh.material);
    const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
    assert.ok(binding.apply('graph', true));
    root.children.forEach((mesh, i) => assert.notEqual(mesh.material, originals[i]));
    const frame = root.children.find(mesh => mesh.material.name === 'Transluscent');
    const graph = root.resolve(frame).graph;
    const nodes = Object.values(graph.nodes);
    const facing = nodes.filter(n => n.type === 'Facing');
    assert.equal(facing.length, 1);
    // Artists can tune the override during visual tests. Verify the loader
    // preserves its current authored values instead of pinning a prior tuning.
    const overrides = JSON.parse(readFileSync(new URL('./materials/graph-overrides.json', import.meta.url)));
    assert.deepEqual(graph, overrides['226588'].materials.Transluscent);
    assert.match(fragment(frame.material), /surfaceNode/);
    assert.ok(Math.abs(frame.material.thickness * root.scaleFactor - 0.003) < 1e-6);
    binding.apply('original');
    root.children.forEach((mesh, i) => assert.equal(mesh.material, originals[i]));
});

test('226588 volume controls are independent and restore default transmission', async () => {
    const root = await fixture('226588');
    const frame = root.children.find(mesh => mesh.material.name === 'Transluscent');
    const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
    for (const options of [{forceNativeGlass: true}, {thicknessAttenuation: false},
        {frameOverlap: false}, {forceNativeGlass: true, thicknessAttenuation: false, frameOverlap: false}, {}]) {
        binding.apply('graph', false, false, options);
        const {uniforms, fragmentShader: src} = shaderFor(frame.material);
        assert.equal(uniforms.forceNativeGlass.value, options.forceNativeGlass ?? false);
        assert.equal(uniforms.thicknessAttenuationEnabled.value, options.thicknessAttenuation ?? true);
        assert.equal(uniforms.frameOverlapEnabled.value, options.frameOverlap ?? true);
        assert.equal(uniforms.sharedTransmission.value, 0.25);
        assert.equal(uniforms.frameThickness.value, 0.003);
        assert.match(src, /if \(forceNativeGlass\) frostCount = 0;\s+for \(int tap/);
        assert.match(src, /if \(validCount > 0.0\)[^}]+} else if \(probeTransmission && !forceNativeGlass\) \{[^}]+} else \{\s+#include <transmission_fragment>/);
        assert.match(src, /if \(!frameOverlapEnabled\) return background;/);
        assert.match(src, /thicknessAttenuationEnabled && matched \? max\(straightPath/);
        assert.match(src, /thicknessAttenuationEnabled \? max\(path \/ frameThickness, 1.0\) : 1.0/);
    }
    binding.restore();
});

test('Glass ray tests affect only their own uniforms and preserve authored roughness and geometry', async () => {
    for (const sku of ['226588', '241189']) {
        const root = await fixture(sku);
        const frame = root.children.find(mesh => Object.values(root.resolve(mesh)?.graph.nodes ?? {}).some(n => n.type === 'Glass'));
        const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
        binding.apply('graph', true, true);
        const baseline = shaderFor(frame.material);
        const defaults = {
            exitRefractionEnabled: true, bypassTotalInternalReflection: false,
            parallelRearNormal: false, singleRayGlass: false, visualizeNativeFallback: false
        };
        const roughness = frame.material.roughness;
        const key = frame.material.customProgramCacheKey();
        const tests = [
            [{exitRefraction: false}, {exitRefractionEnabled: false}],
            [{bypassTIR: true}, {bypassTotalInternalReflection: true}],
            [{parallelRearNormal: true}, {parallelRearNormal: true}],
            [{singleRayGlass: true}, {singleRayGlass: true}],
            [{visualizeNativeFallback: true}, {visualizeNativeFallback: true}],
            [{visualizeNativeFallback: true, forceNativeGlass: true, singleRayGlass: true},
                {visualizeNativeFallback: true, singleRayGlass: true}],
            [{visualizeNativeFallback: true, disabledBsdfs: ['Glass']}, {}],
            [{}, {}]
        ];
        for (const [options, changed] of tests) {
            assert.ok(binding.apply('graph', true, true, options));
            const {uniforms, fragmentShader: src} = shaderFor(frame.material);
            for (const [name, value] of Object.entries({...defaults, ...changed})) {
                assert.equal(uniforms[name].value, value, sku + ' ' + name);
            }
            assert.equal(uniforms.forceNativeGlass.value, options.forceNativeGlass ?? false);
            assert.equal(frame.material.roughness, roughness);
            assert.equal(uniforms.frameThickness.value, 0.003);
            assert.equal(uniforms.sharedTransmission.value, 0.25);
            assert.match(src, /#define EXIT_FRESNEL/);
            assert.match(src, /#define FRAME_BOUNCE/);
            if (!options.disabledBsdfs) {
                assert.equal(src, baseline.fragmentShader);
                assert.equal(frame.material.customProgramCacheKey(), key);
            }
            assert.match(src, /if \(singleRayGlass\) frostCount = 1;\s*[^\n]*\n\s*if \(forceNativeGlass\) frostCount = 0;/);
            assert.match(src, /rearOutward = parallelRearNormal \? -normalize\(normal\) : tapRear.xyz;/);
            assert.match(src, /if \(!validExit \|\| dot\(ray, rearOutward\) <= 0.0\) continue;/);
            assert.match(src, /exitRefractionEnabled \? refract\(ray, inward, material.ior\) : ray;/);
            assert.match(src, /bool bypassedTIR = bypassTotalInternalReflection && exitRefractionEnabled\s*&& dot\(outsideRay, outsideRay\) <= 0.5;/);
            assert.match(src, /if \(bypassedTIR\) outsideRay = ray;/);
            assert.match(src, /if \(haveReflection && !bypassedTIR\)/);
            assert.match(src, /sceneBehind\(sampleUV, material.roughness, material.ior\)/);
            assert.match(src, /if \(validCount > 0.0\) \{\s*totalDiffuse = frostSum \/ validCount;\s*if \(visualizeNativeFallback\) usedCustomGlass = true;/);
            assert.match(src, /#include <transmission_fragment>\s*totalDiffuse \*= pow\(sharedTransmission, density\);\s*if \(visualizeNativeFallback\) usedNativeGlass = true;/);
            assert.match(src, /#include <dithering_fragment>\s*if \(visualizeNativeFallback && \(usedNativeGlass \|\| usedCustomGlass\)\)/);
        }
        binding.restore();
    }
});

test('226588 keeps Transparent and Facing independent of Glass roughness', async () => {
    const root = await fixture('226588');
    const frame = root.children.find(mesh => mesh.material.name === 'Transluscent');
    const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
    for (const glassRoughness of [0, 0.5, 1]) {
        binding.apply('graph', false, false, {disabledBsdfs: ['Glass'], glassRoughness});
        const src = fragment(frame.material);
        const direct = src.slice(src.indexOf('vec3 entry ='), src.indexOf('float frostAlpha ='));
        assert.match(direct, /vec3 straightThrough = occludedFrame/);
        assert.doesNotMatch(direct, /roughness|frostDisk|refract\(|for \(/);
        assert.doesNotMatch(src, /\bglassRear\b|rearFacing/);
        assert.match(src, /float surfaceNode\d+ = graphFacingBlend\(1\.0 - graphFacing, graphParam\d+\);/);
        assert.equal(src.match(/tap < frostCount/g).length, 1);
    }
    binding.restore();
});

test('226588 BSDF tests zero disabled nodes without changing authored mix weights', async () => {
    const root = await fixture('226588');
    const frame = root.children.find(mesh => mesh.material.name === 'Transluscent');
    const others = root.children.filter(mesh => mesh !== frame);
    const graph = root.resolve(frame).graph;
    const authored = structuredClone(graph);
    const plan = compileGraph(graph);
    const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
    const outputNode = type => plan.order.find(n => n.type === type);
    const glossyUniform = shader => {
        const [, key] = shader.fragmentShader.match(/getIBLRadiance\(geometryViewDir, normal, (graphParam\d+)\)/);
        return shader.uniforms[key].value;
    };
    binding.apply();
    const baseline = fragment(frame.material);
    const otherShaders = others.map(mesh => fragment(mesh.material));
    const otherRoughness = others.map(mesh => mesh.material.roughness);
    assert.equal(frame.material.roughness, plan.glass.roughness);
    assert.equal(glossyUniform(shaderFor(frame.material)), outputNode('Glossy').inputs.roughness);

    const types = ['Transparent', 'Glass', 'Glossy', 'Emission'];
    for (let mask = 0; mask < (1 << types.length); mask++) {
        const disabledBsdfs = types.filter((_, i) => !(mask & (1 << i)));
        binding.apply('graph', false, false, {disabledBsdfs, glassRoughness: 0, glossyRoughness: 1});
        const shader = shaderFor(frame.material);
        assert.match(shader.fragmentShader, new RegExp(`totalDiffuse = surfaceNode${plan.root.index};`));
        // Removing just the diagnostic zero assignments must recover the
        // original shader, including every nested Mix and dynamic factor.
        let restored = shader.fragmentShader;
        for (const type of disabledBsdfs) {
            const zero = `surfaceNode${outputNode(type).index} = vec3(0.0);\n`;
            assert.ok(restored.includes('\n' + zero));
            restored = restored.replace('\n' + zero, '\n');
        }
        assert.equal(restored, baseline);
        // Emission uniforms retain the authored linear RGB and strength even
        // when the debug output excludes other lobes.
        assert.deepEqual(frame.material.emissive.toArray(),
            plan.emission.color.map(c => c * plan.emission.strength));
        assert.equal(frame.material.roughness, 0);
        assert.equal(glossyUniform(shader), 1);
        assert.equal(frame.material.transmission, Number(!disabledBsdfs.includes('Glass') || !disabledBsdfs.includes('Transparent')));
        assert.doesNotMatch(shader.fragmentShader, /#define (FRAME_BOUNCE|EXIT_FRESNEL)/);
        assert.deepEqual(others.map(mesh => fragment(mesh.material)), otherShaders);
        assert.deepEqual(others.map(mesh => mesh.material.roughness), otherRoughness);
    }
    binding.apply('graph', false, false, {disabledBsdfs: ['Transparent', 'Glossy'], glassRoughness: 1, glossyRoughness: 0});
    assert.equal(frame.material.roughness, 1);
    assert.equal(glossyUniform(shaderFor(frame.material)), 0);
    binding.apply();
    assert.equal(fragment(frame.material), baseline);
    assert.equal(frame.material.roughness, plan.glass.roughness);
    assert.equal(glossyUniform(shaderFor(frame.material)), outputNode('Glossy').inputs.roughness);
    assert.deepEqual(graph, authored);
    binding.restore();
});

test('241189 isolated BSDF output excludes the additional native clearcoat layer', async () => {
    const root = await fixture('241189');
    const frame = root.children.find(mesh => mesh.material.name === 'GLTF_Frame');
    const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
    binding.apply();
    const authored = frame.material.clearcoat;
    assert.ok(authored > 0);
    binding.apply('graph', false, false, {disabledBsdfs: ['Glass', 'Glossy']});
    assert.equal(frame.material.clearcoat, 0);
    binding.apply();
    assert.equal(frame.material.clearcoat, authored);
    binding.restore();
});

test('independent graph BSDF diagnostics preserve the original graph and override node roughness', () => {
    const {node, output} = builder();
    const glass = node('Glass', {color: [1,1,1], ior: 1.45, roughness: 0.3});
    const secondGlass = node('Glass', {color: [1,1,1], ior: 1.45, roughness: 0.6});
    const glossy = node('Glossy', {color: [1,1,1], roughness: 0.2});
    const graph = output(node('Mix', {a: node('Mix', {a: glass, b: secondGlass, factor: 0.5}), b: glossy, factor: 0.5}));
    const plan = compileGraph(graph);
    assert.equal(plan.independent, true);
    const program = emitFrame(plan, {}, 1, {disabledBsdfs: ['Glass', 'Transparent'], glassRoughness: 0, glossyRoughness: 1});
    assert.match(program.combine, new RegExp(`totalDiffuse = surfaceNode${plan.root.index};`));
    for (const n of plan.order.filter(n => n.type === 'Glass')) {
        assert.ok(program.combine.includes(`\nsurfaceNode${n.index} = vec3(0.0);\n`));
    }
    const roughnessParams = [...program.combine.matchAll(/\.roughness = max\(0\.0525, (graphParam\d+)\)/g)];
    assert.equal(roughnessParams.length, 2);
    for (const match of roughnessParams) {
        assert.equal(program.uniforms[match[1]].value, 0);
    }
    const [, key] = program.combine.match(/graphReflection\(geometryViewDir, normal, (graphParam\d+)\)/);
    assert.equal(program.uniforms[key].value, 1);
    const glasses = emitFrame(plan, {}, 1, {disabledBsdfs: ['Glossy', 'Transparent']});
    const glossyId = plan.order.find(n => n.type === 'Glossy').index;
    const zero = `\nsurfaceNode${glossyId} = vec3(0.0);\n`;
    assert.ok(glasses.combine.includes(zero));
    assert.equal(glasses.combine.replace(zero, '\n'), emitFrame(plan, {}, 1).combine);
    assert.deepEqual(glasses.uniforms, emitFrame(plan, {}, 1).uniforms);
    assert.equal(plan.glass.roughness, 0.3);
});

test('overrides are SKU scoped, take precedence and follow reordered primitives', async () => {
    const parser = glbParser('226588');
    assert.equal(typeof await embeddedGraphs({parser}, 'other'), 'function');
    parser.json.asset.extras = {lkEyewear: {schemaMajor: 99}};
    parser.json.meshes[0].primitives.reverse();
    const resolve = await embeddedGraphs({parser}, '226588');
    const primitives = parser.json.meshes[0].primitives.findIndex(p => parser.json.materials[p.material].name === 'LENSES');
    const {graph} = resolve({userData: {associations: {meshes: 0, primitives}}});
    assert.equal(graph.nodes[graph.surface.node].type, 'CoatedLens');
    await assert.rejects(embeddedGraphs({parser}, 'other'), /Unsupported eyewear schema/);
});


test('FPS sampler measures actual rendered frames over elapsed time', () => {
    const sample = createFpsSampler();
    assert.equal(sample(100, 0), null);
    assert.equal(sample(130, 500), 60);
    assert.equal(sample(142, 1100), 20);
    assert.equal(sample(142, 1600), 0);
    assert.equal(sample(147, 2100), 10);
});

test('FPS sampler starts a new measurement after model or visibility changes', () => {
    const sample = createFpsSampler();
    assert.equal(sample(100, 0), null);
    assert.equal(sample(1, 500), null);
    assert.equal(sample(11, 1000), 20);
    assert.equal(sample(null, 1500), null);
    assert.equal(sample(60, 2000), null);
    assert.equal(sample(75, 2500), 30);
});


test('standalone Glossy and legacy Metal share the native metallic fast path', () => {
    for (const type of ['Glossy', 'Metal']) {
        const {node, output} = builder();
        const graph = output(node(type, {color: [0.8, 0.6, 0.4], roughness: 0.3}));
        const plan = compileGraph(graph);
        assert.equal(plan.root.type, 'Glossy');
        assert.equal(plan.standalone, true);
        assert.equal(plan.volume, false);
        const mesh = new Mesh(undefined, new MeshStandardMaterial());
        const binding = bindModel(mesh, () => ({graph}));
        try {
            assert.ok(binding.apply('graph', true));
            assert.equal(mesh.material.metalness, 1);
            assert.equal(mesh.material.roughness, 0.3);
            assert.deepEqual(mesh.material.color.toArray(), [0.8, 0.6, 0.4]);
        } finally {
            binding.restore();
        }
    }
});

test('Principled with constant inputs uses native PBR without volume captures', () => {
    const {node, output} = builder();
    const graph = output(node('Principled', {
        baseColor: [0.1, 0.2, 0.3], metallic: 0.7, roughness: 0.4,
        ior: 1.5, alpha: 0.75, emission: [0.2, 0.1, 0], emissionStrength: 2, coat: 0.3
    }));
    const plan = compileGraph(graph);
    assert.ok(plan.native);
    assert.equal(plan.volume, false);
    const mesh = new Mesh(undefined, new MeshStandardMaterial());
    const binding = bindModel(mesh, () => ({graph}));
    try {
        assert.ok(binding.apply());
        assert.deepEqual(mesh.material.color.toArray(), [0.1,0.2,0.3]);
        assert.equal(mesh.material.metalness, 0.7);
        assert.equal(mesh.material.roughness, 0.4);
        assert.equal(mesh.material.opacity, 0.75);
        assert.equal(mesh.material.transparent, true);
        assert.equal(mesh.material.clearcoat, 0.3);
        assert.equal(mesh.material.emissiveIntensity, 2);
        assert.doesNotMatch(fragment(mesh.material), /graphGlass|frameBack/);
    } finally { binding.restore(); }
});

test('textured Principled + Transparent retains native shading and shares packed channel samples', () => {
    const {node, socket, output} = builder();
    const color = node('Image', {source: 'texture0', texCoord: 1});
    const packed = node('Image', {source: 'texture1', texCoord: 1});
    const inverse = node('Invert', {color: node('Splat', {value: socket(color,'alpha')})});
    const factor = node('Luminance', {color: inverse});
    const pbr = node('Principled', {baseColor: color, roughness: socket(packed,'g'),
        metallic: socket(packed,'b')});
    const graph = output(node('Mix', {a: pbr, b: node('Transparent', {color:[1,1,1],rearColor:[1,1,1]}), factor}));
    graph.textures = {texture0: {colorSpace:'srgb',texCoord:1},texture1:{colorSpace:'linear',texCoord:1}};
    const textures = {texture0:new Texture(),texture1:new Texture()};
    const plan = compileGraph(graph);
    assert.ok(plan.native);
    assert.equal(plan.volume,false);
    const mesh = new Mesh(undefined, new MeshStandardMaterial());
    const binding = bindModel(mesh, () => ({graph,textures}));
    try {
        assert.ok(binding.apply());
        const shader = shaderFor(mesh.material), src = shader.fragmentShader;
        assert.equal(mesh.material.transparent,true);
        assert.equal(src.match(/= texture2D\(graphParam/g).length,2);
        assert.match(src, /roughnessFactor = clamp\(sample\d+\.g/);
        assert.match(src, /metalnessFactor = clamp\(sample\d+\.b/);
        assert.match(src, /diffuseColor\.a = clamp\(/);
        assert.match(shader.vertexShader, /graphUV1 = uv1/);
        assert.match(src, /#include <lights_physical_fragment>/);
        assert.doesNotMatch(src, /frameBack|graphGlass|undefined/);
        const sampledMaps = Object.values(shader.uniforms).filter(u => u.value?.isTexture).map(u => u.value);
        assert.deepEqual(sampledMaps.map(t=>t.colorSpace),['srgb','']);
    } finally { binding.restore(); }
});

test('generic scalar, ramp and color nodes compile into independent shader expressions', () => {
    const {node,output} = builder();
    const fresnel = node('Fresnel',{ior:1.25});
    const factor = node('Math',{operation:'MULTIPLY',a:fresnel,b:0.25});
    const ramp = node('ColorRamp',{factor,stops:[[0,[0,0,1]],[1,[1,0,0]]],interpolation:'EASE'});
    const color = node('HueSaturation',{color:ramp,saturation:0.5});
    const glossy = node('Glossy',{color,roughness:0.2});
    const glass = node('Glass',{color:[1,1,1],ior:1.5,roughness:0});
    const graph = output(node('Mix',{a:glass,b:glossy,factor}));
    const plan = compileGraph(graph);
    assert.equal(plan.independent,true);
    const program = emitFrame(plan,{},1);
    assert.match(program.combine,/graphDielectric/);
    assert.match(program.combine,/graphHsvToRgb/);
    assert.match(program.combine,/smoothstep/);
    assert.match(program.combine,/graphGlass/);
    assert.doesNotMatch(program.combine,/undefined/);
    const invalid = structuredClone(graph);
    invalid.nodes[factor.node].inputs.operation='arbitrary GLSL';
    assert.throws(()=>compileGraph(invalid),/Math.operation/);
});

test('Principled with texture-derived bump retains native lighting and evaluates normal after native normal setup', () => {
    const {node,output}=builder();
    const image=node('Image',{source:'texture0'});
    const height=node('Luminance',{color:image});
    const normal=node('BumpNormal',{height,distance:0.1,strength:1});
    const graph=output(node('Principled',{normal}));
    graph.textures={texture0:{colorSpace:'linear'}};
    const plan=compileGraph(graph);
    assert.ok(plan.native);
    assert.equal(plan.volume,false);
    const mesh=new Mesh(undefined,new MeshStandardMaterial());
    const binding=bindModel(mesh,()=>({graph,textures:{texture0:new Texture()}}));
    try {
        assert.ok(binding.apply());
        const src=fragment(mesh.material);
        assert.match(src,/#include <normal_fragment_maps>\s*vec3 surfaceNode\d+ = graphBump/);
        assert.match(src,/normal = surfaceNode\d+/);
        assert.doesNotMatch(src,/frameBack|undefined/);
    } finally {binding.restore();}
});


test('new sample GLBs contain native Principled lens graphs and bind all their material graphs', async () => {
    for (const sku of ['152987','229381']) {
        const parser = glbParser(sku);
        const data = parser.json.asset.extras.lkEyewear;
        assert.equal(data.schemaMinor, 2);
        const root = await fixture(sku);
        const lens = root.children.find(m => /eye_lens/i.test(m.material.name));
        assert.ok(lens, sku);
        const plan = compileGraph(root.resolve(lens).graph);
        assert.ok(plan.native, sku);
        const originals = root.children.map(m=>m.material);
        const binding = bindModel(root,root.resolve,undefined,root.scaleFactor);
        try {
            assert.ok(binding.apply());
            assert.equal(lens.material.transparent,true);
            assert.doesNotMatch(fragment(lens.material),/frameBack|graphGlass|undefined/);
            for(const [i,m] of root.children.entries()) {
                assert.notEqual(m.material,originals[i],m.material.name);
                assert.doesNotMatch(fragment(m.material),/\bundefined\b/);
            }
        } finally {binding.restore();}
    }
});

test('a standalone Glossy with procedural color expression does not enter the literal native-metal path', () => {
    const {node,output}=builder();
    const color=node('HueSaturation',{color:[0.1,0.4,0.7],saturation:0.5});
    const graph=output(node('Glossy',{color,roughness:0.4}));
    const plan=compileGraph(graph);
    assert.equal(plan.standalone,false);
    assert.match(emitFrame(plan,{},1).combine,/graphHsvToRgb/);
});

test('Glass probe, entry Fresnel and analytic rear models are independent on both reference assets', async () => {
    for (const sku of ['226588', '241189']) {
        const root = await fixture(sku);
        const frame = root.children.find(mesh => Object.values(root.resolve(mesh)?.graph.nodes ?? {}).some(n => n.type === 'Glass'));
        assert.ok(frame, 'Glass material present in ' + sku);
        const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
        try {
            assert.ok(binding.apply('graph', true, true));
            const baseline = shaderFor(frame.material);
            const key = frame.material.customProgramCacheKey();
            const roughness = frame.material.roughness;
            for (const options of [
                {glassTransmissionSource: 'environment'}, {glassEntryReflection: true},
                {glassRearModel: 'sphere'}, {glassRearModel: 'slab'},
                {glassTransmissionSource: 'environment', glassEntryReflection: true, glassRearModel: 'sphere'},
                {glassTransmissionSource: 'environment', glassEntryReflection: true, glassRearModel: 'slab', forceNativeGlass: true},
                {}
            ]) {
                assert.ok(binding.apply('graph', true, true, options));
                const {uniforms, fragmentShader: src} = shaderFor(frame.material);
                assert.equal(uniforms.glassTransmissionSource.value, options.glassTransmissionSource === 'environment' ? 1 : 0);
                assert.equal(uniforms.glassEntryReflection.value, options.glassEntryReflection ?? false);
                assert.equal(uniforms.glassRearModel.value, {sphere: 1, slab: 2}[options.glassRearModel] ?? 0);
                assert.equal(uniforms.forceNativeGlass.value, options.forceNativeGlass ?? false);
                assert.equal(frame.material.roughness, roughness);
                assert.equal(src, baseline.fragmentShader);
                assert.equal(frame.material.customProgramCacheKey(), key);
                assert.match(src, /probeTransmission\s*\? glassProbeRadiance\(outsideRay/);
                assert.match(src, /probeTransmission\s*\? glassProbeRadiance\(escape/);
                assert.match(src, /if \(probeTransmission && \(!validExit \|\| dot\(ray, rearOutward\) <= 0.0\)\) \{\s*effectiveRearModel = 1;/);
                assert.match(src, /if \(rearModel == 0\) \{[\s\S]*?textureLod\(frameBack, uv, 0.0\)/);
                assert.match(src, /glassShapeExit\(effectiveRearModel, normal, ray, path, rearOutward\)/);
                assert.match(src, /glassShapeExit\(effectiveRearModel, rearOutward, bounce, distanceInside, nextNormal\)/);
                assert.match(src, /if \(entryReflection\) totalDiffuse \+= entryF \* material.diffuseColor/);
                assert.match(src, /bool entryReflection = useGlassTests && glassEntryReflection && !forceNativeGlass;/);
                assert.match(src, /float blur = roughness \* sqrt\(clamp\(1.0 - 1.0 \/ max\(ior, 1.0\)/);
                assert.match(src, /else if \(probeTransmission && !forceNativeGlass\) \{[^}]*glassProbeRadiance/);
                assert.doesNotMatch(src, /\bundefined\b/);
            }
        } finally { binding.restore(); }
    }
});

test('independent Glass closures opt into new controls without changing Principled or Transparent paths', () => {
    const {node, output} = builder();
    const glass = node('Glass', {color: [0.7, 0.8, 1], roughness: 0.3, ior: 1.45});
    const pbr = node('Principled', {transmission: 0.5});
    const clear = node('Transparent', {color: [1, 1, 1], rearColor: [1, 1, 1]});
    const graph = output(node('Mix', {factor: 0.5, a: glass, b: node('Mix', {factor: 0.5, a: pbr, b: clear})}));
    const mesh = new Mesh(undefined, new MeshStandardMaterial());
    const binding = bindModel(mesh, () => ({graph}));
    try {
        assert.ok(binding.apply('graph', true, true, {glassTransmissionSource: 'environment', glassRearModel: 'sphere', glassEntryReflection: true}));
        const {fragmentShader: src, uniforms} = shaderFor(mesh.material);
        assert.equal(uniforms.glassTransmissionSource.value, 1);
        assert.equal(uniforms.glassRearModel.value, 1);
        assert.equal(uniforms.glassEntryReflection.value, true);
        assert.match(src, /graphGlass\(glass\d+, normal, geometryViewDir, graphParam\d+, true\)/);
        assert.match(src, /graphGlass\(pbrGlass\d+,normal,geometryViewDir,vec3\(1.0\),false\)/);
        const transparent = src.slice(src.indexOf('vec3 graphTransparent('), src.indexOf('vec3 graphGlass('));
        assert.match(transparent, /textureLod\(transmissionSamplerMap/);
        assert.doesNotMatch(transparent, /glassTransmissionSource|glassRearModel|glassEntryReflection|glassProbeRadiance/);
    } finally { binding.restore(); }
});

test('Transparent BSDF modes isolate volume, native blending and dithered output', async () => {
    for (const sku of ['241189', '226588']) {
        const root = await fixture(sku);
        const frame = root.children.find(mesh => Object.values(root.resolve(mesh)?.graph.nodes ?? {}).some(n => n.type === 'Glass'));
        assert.ok(frame, sku);
        const plan = compileGraph(root.resolve(frame).graph);
        const clear = plan.order.find(n => n.type === 'Transparent');
        const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
        const others = root.children.filter(mesh => mesh !== frame);
        const shaderMain = src => src.slice(src.indexOf('void main()'));
        try {
            const diagnostics = {disabledBsdfs: ['Glass', 'Glossy'], glassRearModel: 'sphere'};
            binding.apply('graph', true, true, diagnostics);
            const baseline = fragment(frame.material);
            const baselineKey = frame.material.customProgramCacheKey();
            const othersBaseline = others.map(mesh => fragment(mesh.material));
            assert.match(shaderMain(baseline), /straightThrough \*= rearColor/);
            assert.equal(frame.material.transparent, false);
            assert.equal(frame.material.depthWrite, true);
            binding.apply('graph', true, true, {...diagnostics, transparentMode: 'dithered', nativeDepthWrite: false});
            const dithered = frame.material;
            const ditherMain = shaderMain(fragment(dithered));
            const ditherKey = dithered.customProgramCacheKey();
            assert.notEqual(ditherKey, baselineKey);
            assert.equal(dithered.transmission, 0);
            assert.equal(dithered.transparent, false);
            assert.equal(dithered.alphaHash, true);
            assert.equal(dithered.depthWrite, true);
            assert.equal(dithered.depthTest, true);
            assert.equal(dithered.side, DoubleSide);
            assert.equal(dithered.blending, NoBlending);
            assert.match(ditherMain, /vec3 graphTransmittance = transmittanceNode/);
            assert.match(ditherMain, /float graphOpacity = 1.0 - clamp\(dot\(graphTransmittance/);
            assert.match(ditherMain, /diffuseColor.a = graphOpacity;\s*#include <alphahash_fragment>\s*gl_FragColor = vec4\(outgoingLight \/ max\(graphOpacity, 1e-6\), 1.0\);/);
            assert.equal(ditherMain.match(/#include <alphahash_fragment>/g).length, 1);
            assert.ok(ditherMain.indexOf('vec3 graphTransmittance') < ditherMain.indexOf('#include <alphahash_fragment>'));
            assert.doesNotMatch(ditherMain, /straightThrough|gl_FragColor.rgb \*= graphOpacity/);
            assert.deepEqual(others.map(mesh => fragment(mesh.material)), othersBaseline);
            binding.apply('graph', true, true, {...diagnostics, transparentMode: 'native'});
            const material = frame.material;
            const src = fragment(material);
            const main = shaderMain(src);
            assert.notEqual(material.customProgramCacheKey(), ditherKey);
            assert.equal(material.alphaHash, false);
            assert.equal(material.transmission, 0); // only native Transparent and opaque closures remain
            assert.equal(material.transparent, true);
            assert.equal(material.side, DoubleSide);
            assert.equal(material.depthTest, true);
            assert.equal(material.depthWrite, false);
            assert.equal(material.blending, CustomBlending);
            assert.equal(material.blendSrc, OneFactor);
            assert.equal(material.blendDst, OneMinusSrcAlphaFactor);
            assert.equal(material.premultipliedAlpha, false);
            assert.match(main, new RegExp('vec3 surfaceNode' + clear.index + ' = vec3\\(0.0\\);'));
            assert.match(main, new RegExp('vec3 transmittanceNode' + clear.index + ' = graphParam'));
            assert.match(main, new RegExp('vec3 graphTransmittance = transmittanceNode' + plan.root.index + ';'));
            assert.match(main, /dot\(graphTransmittance, vec3\(1.0\/3.0\)\)/);
            assert.match(main, /gl_FragColor.rgb \*= graphOpacity/);
            assert.doesNotMatch(main, /straightThrough|#include <premultiplied_alpha_fragment>/);
            for (const node of plan.order.filter(n => n.type === 'Mix')) {
                const radiance = main.match(new RegExp('vec3 surfaceNode' + node.index + ' = mix\\(surfaceNode\\d+, surfaceNode\\d+,\\s*(.*?)\\);'));
                const transmission = main.match(new RegExp('vec3 transmittanceNode' + node.index + ' = mix\\(transmittanceNode\\d+, transmittanceNode\\d+,\\s*(.*?)\\);'));
                assert.ok(radiance && transmission, 'both closure channels mixed');
                assert.equal(radiance[1], transmission[1]);
            }
            assert.match(src, /#define FRAME_BOUNCE/);
            assert.match(src, /#define EXIT_FRESNEL/);
            assert.deepEqual(others.map(mesh => fragment(mesh.material)), othersBaseline);
            const disabled = {disabledBsdfs: ['Transparent']};
            binding.apply('graph', false, false, {...disabled, transparentMode: 'native'});
            const off = fragment(frame.material);
            assert.equal(frame.material.transparent, false);
            binding.apply('graph', false, false, {...disabled, transparentMode: 'dithered'});
            assert.equal(frame.material.alphaHash, false);
            assert.equal(fragment(frame.material), off);
            binding.apply('graph', false, false, disabled);
            assert.equal(fragment(frame.material), off);
            binding.apply('graph', true, true, diagnostics);
            assert.equal(fragment(frame.material), baseline);
        } finally { binding.restore(); }
    }
});

test('Native blending depth write and dithered hashing are scoped to transparent graph materials', async () => {
    for (const sku of ['241189', '246707']) {
        const root = await fixture(sku);
        const original = root.children.map(mesh => mesh.material);
        const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
        const state = () => root.children.map(({material: m}) => ({
            native: m.blending === CustomBlending,
            alphaHash: m.alphaHash,
            depthWrite: m.depthWrite,
            depthTest: m.depthTest,
            transparent: m.transparent,
            shader: fragment(m),
            cacheKey: m.customProgramCacheKey(),
        }));
        const apply = (transparentMode, nativeDepthWrite) => {
            binding.apply('graph', false, true, {transparentMode, nativeDepthWrite, glassRearModel: 'sphere'});
            return state();
        };
        try {
            const baseline = apply('native');
            assert.ok(baseline.some(m => m.native), sku);
            assert.ok(baseline.some(m => !m.native), sku);
            for (const m of baseline.filter(m => m.native)) {
                assert.equal(m.depthWrite, false);
                assert.equal(m.depthTest, true);
                assert.equal(m.transparent, true);
            }
            assert.deepEqual(apply('native', true), baseline.map(m => m.native ? {...m, depthWrite: true} : m));
            assert.deepEqual(apply('native', false), baseline);
            const hashed = apply('dithered', false);
            for (const [i, m] of hashed.entries()) {
                if (baseline[i].native) {
                    assert.equal(m.alphaHash, true);
                    assert.equal(m.depthWrite, true);
                    assert.equal(m.depthTest, true);
                    assert.equal(m.transparent, false);
                    assert.match(m.shader, /diffuseColor.a = graphOpacity;/);
                    assert.notEqual(m.cacheKey, baseline[i].cacheKey);
                } else {
                    assert.deepEqual(m, baseline[i]);
                }
            }
            assert.deepEqual(apply('dithered', true), hashed);
            assert.deepEqual(apply('volume', true), apply('volume', false));
            binding.apply('original', false, true, {transparentMode: 'native', nativeDepthWrite: true});
            root.children.forEach((mesh, i) => assert.equal(mesh.material, original[i]));
        } finally { binding.restore(); }
    }
});

test('independent Transparent nodes propagate RGB transmittance through Mix, Add and Bump without changing Principled alpha', () => {
    const {node, output} = builder();
    const clear = node('Transparent', {color:[0.25,0.5,1], rearColor:[0.1,0.2,0.3]});
    const glass = node('Glass', {color:[1,1,1], roughness:0.3, ior:1.45});
    const pbr = node('Principled', {alpha:0.5});
    const mix = node('Mix', {a:clear, b:glass, factor:node('Facing', {})});
    const add = node('Add', {a:mix,b:pbr});
    const plan = compileGraph(output(node('Bump', {surface:add, distance:0.01, strength:0.5})));
    assert.ok(plan.independent);
    const native = emitFrame(plan, {}, 1, {transparentMode:'native'});
    const dithered = emitFrame(plan, {}, 1, {transparentMode:'dithered'});
    assert.equal(dithered.combine, native.combine);
    assert.equal(dithered.transparentMode, 'dithered');
    assert.match(native.combine, /transmittanceNode\d+ = mix\(transmittanceNode\d+, transmittanceNode\d+, clamp\(surfaceNode\d+,0.0,1.0\)\)/);
    assert.match(native.combine, /transmittanceNode\d+ = transmittanceNode\d+ \+ transmittanceNode\d+;/);
    assert.match(native.combine, /vec3 graphTransmittance = transmittanceNode\d+;/);
    assert.match(native.combine, /mix\(graphTransparent\(material,normal,vec3\(1.0\)\)/);
    assert.ok(Object.values(native.uniforms).some(u => u.value?.isVector3 && u.value.toArray().join(',') === '0.25,0.5,1'));
});

// Inspect the actual scheduled renders and target lifetimes rather than just
// asserting which options are passed to the shader.
function observeCaptures(scene) {
    let active, width = 640, height = 480;
    const destination = {};
    const passes = [];
    const renderer = {
        extensions: {has: () => true},
        getCurrentViewport: v => v.set(0, 0, width, height),
        getClearColor() {}, getClearAlpha: () => 1, setClearColor() {},
        setRenderTarget: t => { active = t; },
        render(pass) {
            passes.push({target: active, material: pass.overrideMaterial ?? pass.children[0].material,
                meshes: pass.children.map(p => p.geometry)});
        }
    };
    const camera = new PerspectiveCamera();
    return {
        draw(w = 640, h = 480) {
            width = w; height = h;
            passes.length = 0;
            active = destination;
            scene.onBeforeRender(renderer, scene, camera, destination);
            assert.equal(active, destination);
            return [...passes];
        }
    };
}

test('capture scheduling follows the Glass and Transparent settings on both reference assets', async () => {
    for (const sku of ['241189', '226588']) {
        const root = await fixture(sku);
        const scene = new Scene();
        scene.add(root);
        const before = scene.onBeforeRender;
        const frame = root.children.find(mesh => Object.values(root.resolve(mesh)?.graph.nodes ?? {}).some(n => n.type === 'Glass'));
        assert.ok(frame, sku);
        const binding = bindModel(root, root.resolve, scene, root.scaleFactor);
        const observer = observeCaptures(scene);
        // [name, options, internal reflection, expected [rear, overlap, front, scene]]
        const cases = [
            ['legacy', {}, true, [true,true,true,true]],
            ['legacy, no internal reflections', {}, false, [true,true,false,true]],
            ['sphere + legacy clear', {glassRearModel:'sphere'}, true, [true,true,false,true]],
            ['sphere + HDR + legacy clear', {glassRearModel:'sphere',glassTransmissionSource:'environment'}, true, [true,true,false,true]],
            ['slab + dithered', {glassRearModel:'slab',transparentMode:'dithered'}, true, [false,true,false,true]],
            ['slab + dithered + HDR', {glassRearModel:'slab',transparentMode:'dithered',glassTransmissionSource:'environment'}, true, [false,false,false,false]],
            ['sphere + native clear + scene', {glassRearModel:'sphere',transparentMode:'native'}, true, [false,true,false,true]],
            ['slab + native clear + scene without overlap', {glassRearModel:'slab',transparentMode:'native',frameOverlap:false}, true, [false,false,false,true]],
            ['sphere + native clear + HDR', {glassRearModel:'sphere',transparentMode:'native',glassTransmissionSource:'environment'}, true, [false,false,false,false]],
            ['slab + native clear + HDR', {glassRearModel:'slab',transparentMode:'native',glassTransmissionSource:'environment'}, true, [false,false,false,false]],
            ['captured + native clear + HDR', {transparentMode:'native',glassTransmissionSource:'environment'}, true, [true,false,true,false]],
            ['captured + native clear + scene without bounce', {transparentMode:'native'}, false, [true,true,false,true]],
            ['force native Glass + native clear', {transparentMode:'native',forceNativeGlass:true,glassTransmissionSource:'environment'}, true, [false,false,false,true]],
            ['force native Glass + legacy clear', {forceNativeGlass:true}, true, [true,true,false,true]],
            ['Glass disabled, native clear', {transparentMode:'native',disabledBsdfs:['Glass']}, true, [false,false,false,false]],
            ['Glass disabled, dithered clear', {transparentMode:'dithered',disabledBsdfs:['Glass']}, true, [false,false,false,false]],
            ['Transparent disabled, analytic HDR Glass', {transparentMode:'native',glassRearModel:'sphere',glassTransmissionSource:'environment',disabledBsdfs:['Transparent']}, true, [false,false,false,false]],
            ['restore legacy', {}, true, [true,true,true,true]]
        ];
        try {
            for (const [label, options, bounce, [rear, overlap, front, sceneColor]] of cases) {
                assert.ok(binding.apply('graph', bounce, true, options), label);
                const {uniforms, fragmentShader} = shaderFor(frame.material);
                assert.equal(uniforms.frameRearEnabled.value, rear, label);
                assert.equal(uniforms.frameFrontEnabled.value, front, label);
                assert.equal(uniforms.frameOverlapEnabled.value, overlap, label);
                assert.equal(frame.material.transmission, Number(sceneColor), label);
                assert.equal(fragmentShader.includes('#define FRAME_BOUNCE'), bounce, label);
                assert.match(fragmentShader, /#define EXIT_FRESNEL/, label);
                if (!sceneColor) {
                    assert.equal(uniforms.attenuationDistance.value, frame.material.attenuationDistance, label);
                    assert.equal(uniforms.attenuationColor.value, frame.material.attenuationColor, label);
                    assert.match(fragmentShader, /#ifndef USE_TRANSMISSION\s+uniform mat4 projectionMatrix;/);
                    assert.match(fragmentShader, /#ifdef USE_TRANSMISSION\s+material.transmissionAlpha = 1.0;/);
                }
                const kinds = [...(rear ? ['rear'] : []), ...(overlap ? ['near','peel'] : []), ...(front ? ['front'] : [])];
                assert.equal(scene.onBeforeRender === before, kinds.length === 0, label);
                const passes = observer.draw();
                assert.equal(passes.length, kinds.length, label);
                assert.deepEqual(passes.map(p => p.material.side), kinds.map(k => k === 'rear' ? BackSide : FrontSide), label);
                assert.equal(uniforms.frameBack.value, rear ? passes[kinds.indexOf('rear')].target.texture : null, label);
                assert.equal(uniforms.frameBeyond.value, overlap ? passes[kinds.indexOf('peel')].target.texture : null, label);
                assert.equal(uniforms.frameFront?.value ?? null, front ? passes[kinds.indexOf('front')].target.texture : null, label);
                // Overlap-only needs neither depth/normal target; their two textures
                // remain distinct, and all active targets resize to the viewport.
                const resized = observer.draw(320, 240);
                assert.deepEqual(resized.map(p => p.target), passes.map(p => p.target), label);
                for (const {target} of resized) {
                    assert.equal(target.width, 320);
                    assert.equal(target.height, 240);
                }
                const disposed = new Set();
                for (const {target} of passes) target.addEventListener('dispose', () => disposed.add(target));
                binding.restore();
                assert.equal(disposed.size, passes.length, label);
                assert.equal(scene.onBeforeRender, before, label);
                assert.equal(uniforms.frameBack.value, null, label);
                assert.equal(uniforms.frameBeyond.value, null, label);
                assert.equal(uniforms.frameFront?.value ?? null, null, label);
            }
        } finally { binding.restore(); }
    }
});

test('patterned rear capture is only allocated when a graph still reads it', async () => {
    const root = await fixture('246707');
    const scene = new Scene();
    scene.add(root);
    const binding = bindModel(root, root.resolve, scene, root.scaleFactor);
    const observer = observeCaptures(scene);
    try {
        const native = {transparentMode:'native',glassRearModel:'sphere',glassTransmissionSource:'environment'};
        binding.apply('graph', true, true, native);
        const patterned = root.children.find(m => m.material.defines?.LUMI_PATTERN);
        assert.ok(patterned);
        const {uniforms} = shaderFor(patterned.material);
        assert.equal(uniforms.frameTint.value, null);
        assert.equal(observer.draw().length, 0);
        binding.apply('graph', true, true, {...native,glassRearModel:'captured'});
        const captured = shaderFor(patterned.material);
        const passes = observer.draw();
        assert.equal(passes.length, 2); // rear MRT and front bounce
        assert.equal(passes[0].target.textures.length, 2);
        assert.equal(captured.uniforms.frameTint.value, passes[0].target.textures[1]);
    } finally { binding.restore(); }
});

test('capture planning preserves independent Principled transmission and unions other materials', () => {
    const {node, output} = builder();
    const glass = node('Glass', {color:[1,1,1],roughness:0.3,ior:1.45});
    const clear = node('Transparent', {color:[1,1,1],rearColor:[1,1,1]});
    const graph = output(node('Mix', {a:glass,b:clear,factor:0.5}));
    const pbr = node('Principled', {transmission:0.5});
    const independent = output(node('Mix', {a:graph.surface,b:pbr,factor:0.5}));
    const scene = new Scene(), root = new Group();
    scene.add(root);
    const first = new Mesh(undefined, new MeshStandardMaterial());
    const second = new Mesh(undefined, new MeshStandardMaterial());
    root.add(first, second);
    const external = new Mesh(undefined, new MeshPhysicalMaterial({transmission:0.5}));
    scene.add(external);
    const options = {transparentMode:'native',glassRearModel:'slab',glassTransmissionSource:'environment'};
    // A separately authored transmissive material must keep the Three scene
    // capture and its current back-face contributors intact.
    const binding = bindModel(root, mesh => mesh === first ? {graph} : undefined, scene);
    try {
        binding.apply('graph', true, true, options);
        assert.equal(first.material.transmission, 1);
        assert.equal(observeCaptures(scene).draw().length, 0);
        scene.remove(external);
        binding.apply('graph', true, true, options);
        assert.equal(first.material.transmission, 0);
    } finally { binding.restore(); }

    const mixed = bindModel(root, mesh => ({graph:mesh === first ? graph : independent}), scene);
    try {
        mixed.apply('graph', true, true, options);
        const passes = observeCaptures(scene).draw();
        assert.equal(passes.length, 4);
        assert.ok(passes.every(p => p.meshes.length === 2), 'all volume surfaces remain capture contributors');
        const a = shaderFor(first.material), b = shaderFor(second.material);
        assert.equal(a.uniforms.frameRearEnabled.value,false);
        assert.equal(a.uniforms.frameFrontEnabled.value,false);
        assert.equal(a.uniforms.frameOverlapEnabled.value,false);
        assert.equal(b.uniforms.frameRearEnabled.value,true);
        assert.equal(b.uniforms.frameFrontEnabled.value,true);
        assert.equal(b.uniforms.frameOverlapEnabled.value,true);
        assert.equal(first.material.transmission,1);
        assert.equal(second.material.transmission,1);
    } finally { mixed.restore(); }
});

test('asset framing is refreshed after the automatic target update, then the camera jumps', async () => {
    const calls = [];
    let settleTarget;
    let target = 'previous asset';
    const viewer = {
        updateComplete: new Promise(resolve => { settleTarget = resolve; }),
        async updateFraming() {
            assert.equal(target, 'new bottom target');
            calls.push('frame');
        },
        jumpCameraToGoal() { calls.push('jump'); }
    };
    const pending = reframeLoadedAsset(viewer, () => true);
    assert.deepEqual(calls, []);
    target = 'new bottom target';
    settleTarget();
    assert.equal(await pending, true);
    assert.deepEqual(calls, ['frame', 'jump']);
});

test('superseded asset framing does not update or jump the next camera', async () => {
    let current = true;
    const calls = [];
    let settleTarget;
    const viewer = {
        updateComplete: new Promise(resolve => { settleTarget = resolve; }),
        async updateFraming() { calls.push('frame'); current = false; },
        jumpCameraToGoal() { calls.push('jump'); }
    };
    const first = reframeLoadedAsset(viewer, () => current);
    current = false;
    settleTarget();
    assert.equal(await first, false);
    assert.deepEqual(calls, []);

    current = true;
    assert.equal(await reframeLoadedAsset(viewer, () => current), false);
    assert.deepEqual(calls, ['frame']);
});

test('graph calibration binds every primitive through production graph paths', async () => {
    const {GLTFLoader} = await import('three/addons/loaders/GLTFLoader.js');
    const glb = readFileSync(new URL('./public/static/image/color_calibration.glb', import.meta.url));
    const gltf = await new GLTFLoader().parseAsync(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength), '');
    const data = gltf.parser.json.asset.extras.lkEyewear;
    assert.equal(data.bindings.length, 62);
    const resolve = await embeddedGraphs(gltf, 'Graph calibration');
    const meshes = [];
    gltf.scene.traverse(mesh => {
        if (!mesh.isMesh) return;
        mesh.userData.associations = gltf.parser.associations.get(mesh);
        meshes.push(mesh);
    });
    assert.equal(meshes.length, 62);
    assert(meshes.every(mesh => resolve(mesh)));
    const plans = new Map(meshes.map(mesh => [mesh.material.name, compileGraph(resolve(mesh).graph)]));
    for (const [name, plan] of plans) {
        if (name.startsWith('Custom Glossy roughness')) {
            assert.equal(plan.standalone, false);
            assert.equal(plan.independent, true);
            assert(plan.order.some(node => node.type === 'Glossy'));
        }
        if (name.startsWith('Standalone Glossy roughness')) assert.equal(plan.standalone, true);
        if (name.startsWith('Target ')) assert.equal(plan.root.type, 'Emission');
        if (name.startsWith('Transparent ')) {
            assert.equal(plan.pureTransparent, true);
            assert.equal(plan.volume, false);
        }
    }
    assert(plans.get('Standalone Principled').native);
    assert(!plans.get('Custom Principled').native);
    const original = meshes.map(mesh => mesh.material);
    const binding = bindModel(gltf.scene, resolve);
    assert(binding.apply('graph'));
    assert(meshes.every((mesh, i) => mesh.material !== original[i]));
    const filters = meshes.filter(mesh => mesh.material.name.startsWith('Transparent '));
    assert.equal(filters.length, 3);
    for (const {material} of filters) {
        assert.equal(material.blending, CustomBlending);
        assert.equal(material.blendSrc, ZeroFactor);
        assert.equal(material.blendDst, SrcColorFactor);
        assert.equal(material.blendSrcAlpha, ZeroFactor);
        assert.equal(material.blendDstAlpha, OneFactor);
        assert.equal(material.transmission, 0);
        assert.equal(material.toneMapped, false);
        const shader = { uniforms: {}, vertexShader: ShaderLib.physical.vertexShader, fragmentShader: ShaderLib.physical.fragmentShader };
        material.onBeforeCompile(shader);
        assert.match(shader.fragmentShader, /gl_FragColor = vec4\(clamp\(graphTransmittance/);
        assert.doesNotMatch(shader.fragmentShader, /graphTransparent\(/);
    }
    binding.restore();
    assert(meshes.every((mesh, i) => mesh.material === original[i]));
});

test('pure Transparent mix filters RGB without capture and retains disabled closure weights', () => {
    const {node, output} = builder();
    const a = node('Transparent', {color:[0.8,0.25,0.1], rearColor:[1,1,1]});
    const b = node('Transparent', {color:[0.25,0.25,0.25], rearColor:[1,1,1]});
    const root = node('Mix', {a,b,factor:0.3});
    const plan = compileGraph(output(root));
    assert.equal(plan.pureTransparent,true);
    assert.equal(plan.volume,false);
    const program = emitFrame(plan,{},1,{disabledBsdfs:['Transparent']});
    assert.equal(program.transparentMode,'multiply');
    assert.match(program.combine,/transmittanceNode0 = vec3\(0.0\);/);
    assert.match(program.combine,/mix\(transmittanceNode0, transmittanceNode1,/);
    const gloss = node('Glossy',{color:[1,1,1],roughness:0.3});
    const mixed = compileGraph(output(node('Mix',{a,b:gloss,factor:0.3})));
    assert.equal(mixed.pureTransparent,false);
    assert.equal(mixed.volume,true);
});

test('linear compositor inverts the Web ACES grading for uniform skyboxes', async () => {
    const {acesSkyRadiance} = await import('./materials/rendering/linear-compositor.js');
    const srgb = x => 255*(x <= .0031308 ? 12.92*x : 1.055*x**(1/2.4)-.055);
    for (const rgb of [[248,249,254],[221,221,221],[250,240,230]]) {
        for (const exposure of [.25,1,2.5]) {
            const [r,g,b]=acesSkyRadiance(rgb,exposure).map(x=>x*exposure/.6);
            const fit=x=>(x*(x+.0245786)-.000090537)/(x*(.983729*x+.432951)+.238081);
            const x=fit(.59719*r+.35458*g+.04823*b);
            const y=fit(.076*r+.90834*g+.01566*b);
            const z=fit(.0284*r+.13383*g+.83777*b);
            const actual=[1.60475*x-.53108*y-.07367*z,-.10208*x+1.10813*y-.00605*z,-.00327*x-.07276*y+1.07602*z].map(srgb);
            assert(actual.every((v,i)=>Math.abs(v-rgb[i])<.02),actual);
        }
    }
});

test('linear compositor sky compensation is exposure-correct without ACES', async () => {
    const {linearSkyRadiance} = await import('./materials/rendering/linear-compositor.js');
    const srgb = x => 255*(x <= .0031308 ? 12.92*x : 1.055*x**(1/2.4)-.055);
    for (const rgb of [[248,249,254],[221,221,221],[250,240,230]]) {
        for (const exposure of [.25,1,2.5]) {
            const actual=linearSkyRadiance(rgb,exposure).map(v=>srgb(v*exposure));
            assert(actual.every((v,i)=>Math.abs(v-rgb[i])<.001),actual);
        }
    }
});

test('linear compositor reports unsupported HDR presentation modes', async () => {
    const {createLinearGraphComposer} = await import('./materials/rendering/linear-compositor.js');
    const {ACESFilmicToneMapping, NeutralToneMapping} = await import('three');
    const statuses=[], probes=[];
    const composer=createLinearGraphComposer({},()=>true,s=>statuses.push(s),s=>probes.push(s));
    const scene={toneMapping:ACESFilmicToneMapping};
    let rendered=0;
    composer.setRenderer({extensions:{has:()=>false},render:()=>rendered++});
    composer.setMainScene(scene);
    composer.requestProbe();
    composer.render();
    assert.match(statuses[0],/no float render target/);
    assert.match(probes[0],/no float render target/);
    scene.toneMapping=NeutralToneMapping;
    composer.render();
    assert.match(statuses[1],/unsupported tone mapper/);
    assert.equal(rendered,2);
    composer.dispose();
});

test('linear compositor reads the selected HDR pixel before resolving to the display', async () => {
    const {createLinearGraphComposer} = await import('./materials/rendering/linear-compositor.js');
    const {DataUtils, LinearToneMapping} = await import('three');
    const probes=[], order=[];
    const composer=createLinearGraphComposer({},()=>true,()=>{},message=>probes.push(message));
    const scene={toneMapping:LinearToneMapping};
    let bound=null;
    composer.setMainScene(scene);
    composer.setRenderer({
        extensions:{has:()=>true},
        getCurrentViewport:v=>v.set(0,0,100,80),
        getViewport:v=>v.set(0,0,100,80),
        getScissor:v=>v.set(0,0,100,80),
        getScissorTest:()=>false,
        getRenderTarget:()=>bound,
        setRenderTarget:target=>{bound=target;},
        setViewport(){},setScissor(){},setScissorTest(){},
        render:()=>order.push(bound?'HDR draw':'display resolve'),
        readRenderTargetPixels(target,x,y,w,h,pixel) {
            assert.equal(target,bound);
            assert.deepEqual([x,y,w,h],[25,19,1,1]);
            pixel.set([1.5,.25,0,1].map(DataUtils.toHalfFloat));
            order.push('readback');
        },
    });
    composer.requestProbe(.25,.75);
    composer.render();
    assert.deepEqual(order,['HDR draw','readback','display resolve']);
    assert.deepEqual(probes,['Linear RGBA at (25, 60) of 100×80: 1.500, 0.250, 0.000, 1.000']);
    composer.dispose();
});

test('mixed RGB correction supports native blending without extra capture', async () => {
    const { graphMaterial } = await import('./materials/rendering/material.js');
    const {node,output}=builder();
    const a=node('Transparent',{color:[0.8,0.25,0.1],rearColor:[1,1,1]});
    const b=node('Glossy',{color:[1,1,1],roughness:0.2});
    const graph=output(node('Mix',{a,b,factor:0.3}));
    const volume={diagnostics:{transparentMode:'native',glassTransmissionSource:'environment'},
        frames:new Set(),capture:{rear:false,front:false,beyond:false},sceneFree:new Set(),
        sharedTransmission:{value:0.25},rearTintEnabled:{value:true},rear:{value:null},beyond:{value:null}};
    const material=graphMaterial(new MeshPhysicalMaterial(),{graph,textures:{}},1,MeshPhysicalMaterial,volume);
    assert(material.userData.graphRgbBlend);
    assert(volume.sceneFree.has(material));
    assert.deepEqual(volume.capture,{rear:false,front:false,beyond:false});
    const shader={uniforms:{},vertexShader:ShaderLib.physical.vertexShader,fragmentShader:ShaderLib.physical.fragmentShader};
    material.onBeforeCompile(shader);
    assert.equal(shader.uniforms.graphRgbCorrection.value,true);
    assert.match(shader.fragmentShader,/graphResidual \* graphStraightBackground\(-vViewPosition\)/);
    assert.match(shader.fragmentShader,/graphOpacity = 1.0 - graphMinT/);
    material.dispose();
});

test('unblended RGB transmittance diagnostics preserve graph blend in final mode', async () => {
    const { graphMaterial } = await import('./materials/rendering/material.js');
    const {node,output}=builder();
    const a=node('Transparent',{color:[.8,.25,.1],rearColor:[1,1,1]});
    const b=node('Glossy',{color:[1,1,1],roughness:.2});
    const graphs=[output(a),output(node('Mix',{a,b,factor:.3}))];
    for(const graph of graphs) {
        const make = visualization => {
            const volume={diagnostics:{transparentMode:'native',glassTransmissionSource:'environment',transparentVisualization:visualization},
                frames:new Set(),capture:{rear:false,front:false,beyond:false},sceneFree:new Set(),
                sharedTransmission:{value:.25},rearTintEnabled:{value:true},rear:{value:null},beyond:{value:null}};
            const material=graphMaterial(new MeshPhysicalMaterial(),{graph,textures:{}},1,MeshPhysicalMaterial,volume);
            const shader={uniforms:{},vertexShader:ShaderLib.physical.vertexShader,fragmentShader:ShaderLib.physical.fragmentShader};
            material.onBeforeCompile(shader);
            return {material,shader};
        };
        const final=make('final'), debug=make('transmittance'), radiance=make('radiance');
        assert.notEqual(debug.material.customProgramCacheKey(),final.material.customProgramCacheKey());
        if (compileGraph(graph).pureTransparent) {
            assert.match(debug.shader.fragmentShader,/gl_FragColor = vec4\(clamp\(graphTransmittance, 0.0, 1.0\), 1.0\)/);
            assert.equal(final.material.blendSrc,ZeroFactor);
            assert.equal(final.material.blendDst,SrcColorFactor);
            assert.equal(debug.material.blendSrc,OneFactor);
            assert.equal(debug.material.blendDst,ZeroFactor);
            assert.match(radiance.shader.fragmentShader,/gl_FragColor = vec4\(0.0, 0.0, 0.0, 1.0\)/);
        } else {
            assert.match(final.shader.fragmentShader,/graphResidual \* graphStraightBackground/);
            assert.match(radiance.shader.fragmentShader, /if \(graphShowRadiance\) \{ gl_FragColor = vec4\(max\(outgoingLight, vec3\(0.0\)\), 1.0\);/);
            assert.match(debug.shader.fragmentShader,/vec3 graphDebugValue = clamp\(graphTransmittance, 0.0, 1.0\)/);
            assert.match(debug.shader.fragmentShader,/if \(gl_FrontFacing\) gl_FragColor = vec4\(graphDebugValue, 1.0\)/);
            assert.match(debug.shader.fragmentShader,/if \(!gl_FrontFacing && graphOpacity > 1e-6\)/);
        }
        for(const {material} of [final,debug,radiance])material.dispose();
    }
});

test('241097 previews front blend inputs while retaining normal capture backfaces', async () => {
    const root = await fixture('241097');
    const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
    const diagnostics = {transparentMode: 'native', glassTransmissionSource: 'scene'};
    const temple = () => root.children.find(m => m.material.name === 'Colored Glass (Lumi)').material;
    assert(binding.apply('graph', false, true, diagnostics));
    const finalKey = temple().customProgramCacheKey();
    const finalTransmission = temple().transmission;

    for (const [visualization, preview] of [
        ['straight-background-sample', /max\(graphStraightBackground\(-vViewPosition\), vec3\(0.0\)\), 1.0/],
        ['rgb-correction-contribution', /max\(graphRgbContribution, vec3\(0.0\)\), 1.0/],
        ['front-blend-source', /max\(outgoingLight \+ graphRgbContribution, vec3\(0.0\)\), 1.0/],
        ['graph-opacity', /if \(graphHasCorrection\) graphOpacity = 1.0 - graphMinT;\s*if \(graphShowRadiance\) \{ gl_FragColor = vec4\(max\(vec3\(graphOpacity\), vec3\(0.0\)\), 1.0\);/]
    ]) {
        assert(binding.apply('graph', false, true, {...diagnostics, transparentVisualization: visualization}));
        const material = temple();
        const shader = shaderFor(material);
        assert.notEqual(material.customProgramCacheKey(), finalKey);
        assert.equal(material.transmission, finalTransmission);
        assert.match(shader.fragmentShader, preview);
        assert.match(shader.fragmentShader, /graphResidual \* graphStraightBackground\(-vViewPosition\)/);

        material.side = BackSide;
        material.onBeforeRender();
        assert.equal(shader.uniforms.graphShowRadiance.value, false);
        material.side = DoubleSide;
        material.onBeforeRender();
        assert.equal(shader.uniforms.graphShowRadiance.value, true);
    }
    assert(binding.apply('graph', false, true, {...diagnostics, rgbTransmissionCorrection: false,
        transparentVisualization: 'rgb-correction-contribution'}));
    assert.equal(shaderFor(temple()).uniforms.graphRgbCorrection.value, false);
    binding.restore();
});

test('241097 can discard main front faces without changing transmission capture', async () => {
    const root = await fixture('241097');
    const binding = bindModel(root, root.resolve, undefined, root.scaleFactor);
    const diagnostics = {transparentMode: 'native', glassTransmissionSource: 'scene'};
    const temple = () => root.children.find(m => m.material.name === 'Colored Glass (Lumi)').material;
    assert(binding.apply('graph', false, true, diagnostics));
    const final = temple();
    const finalKey = final.customProgramCacheKey();
    const finalState = [final.side, final.transmission, final.blending, final.blendSrc, final.blendDst, final.depthWrite];

    assert(binding.apply('graph', false, true, {...diagnostics, skipMainFrontFaces: true}));
    const material = temple();
    const shader = shaderFor(material);
    assert.notEqual(material.customProgramCacheKey(), finalKey);
    assert.deepEqual([material.side, material.transmission, material.blending, material.blendSrc, material.blendDst,
        material.depthWrite], finalState);
    assert.match(shader.fragmentShader,
        /#ifndef FLIP_SIDED\s+if \(graphShowRadiance && gl_FrontFacing\) discard;\s+#endif\s+#include <clipping_planes_fragment>/);
    assert.doesNotMatch(shader.fragmentShader, /if \(!graphShowRadiance\) discard/);

    material.side = BackSide; // Three invokes the callback for the transmission capture on this side.
    material.onBeforeRender();
    assert.equal(shader.uniforms.graphShowRadiance.value, false);
    material.side = DoubleSide; // The main draw runs the callback before splitting BackSide and FrontSide.
    material.onBeforeRender();
    assert.equal(shader.uniforms.graphShowRadiance.value, true);

    assert(binding.apply('graph', false, true, {...diagnostics, skipMainFrontFaces: true,
        transparentVisualization: 'front-blend-source'}));
    assert.doesNotMatch(fragment(temple()), /if \(graphShowRadiance && gl_FrontFacing\) discard/);
    binding.restore();
});
