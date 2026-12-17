import { compileGraph } from './materials/compiler.js';
import { embeddedGraphs, modelScale } from './materials/embedded.js';
import { emitFrame } from './materials/three.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MeshStandardMaterial, MeshPhysicalMaterial, Texture, Group, Mesh, ShaderLib, Scene, PerspectiveCamera, FrontSide, BackSide, RepeatWrapping } from 'three';
import { bindModel } from './eyewear.js';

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
        assert.equal(glb.readUInt16BE(offset), 0xffd8);
        return new Texture();
    }};
}

const frameGraph = glbParser('241189').json.asset.extras.lkEyewear.materials.m1;
async function fixture(sku) {
    const parser = glbParser(sku);
    const {json} = parser;
    const root = new Group();
    root.resolve = await embeddedGraphs({parser});
    root.scaleFactor = modelScale(sku);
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
    assert.match(graph, /textureLod\(transmissionSamplerMap, entryUV, 0.0\)/);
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
    assert.match(shader.fragmentShader, /refract\(insideRay, inward, material.ior\)/);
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
            target = active;
            assert.equal(cam, camera);
            assert.equal(pass.children.length, 1);
            const proxy = pass.children[0];
            assert.equal(proxy.geometry, frame.geometry);
            assert.deepEqual(proxy.matrix.elements, frame.matrixWorld.elements);
            back = proxy.material;
            assert.equal(back.side, BackSide);
        }
    };
    const draw = () => scene.onBeforeRender(renderer, scene, camera, destination);
    root.position.x = 0.03;
    scene.updateMatrixWorld();
    draw();
    assert.equal(active, destination);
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
    scene.onBeforeRender(renderer, scene, new PerspectiveCamera(), null);
    assert.deepEqual(passes.map(p => p.material.side), [BackSide, FrontSide]);
    assert.notEqual(passes[0].target.texture, passes[1].target.texture);
    assert.equal(shader.uniforms.frameBack.value, passes[0].target.texture);
    assert.equal(shader.uniforms.frameFront.value, passes[1].target.texture);
    let disposed = 0;
    for (const {target, material} of passes) {
        target.addEventListener('dispose', () => disposed++);
        material.addEventListener('dispose', () => disposed++);
    }
    binding.apply('graph', false);
    assert.equal(disposed, 4);
    assert.equal(shader.uniforms.frameFront.value, null);
    assert.notEqual(frame.material.customProgramCacheKey(), key);
    assert.doesNotMatch(fragment(frame.material), /#define FRAME_BOUNCE/);
    passes.length = 0;
    scene.onBeforeRender(renderer, scene, new PerspectiveCamera(), null);
    assert.deepEqual(passes.map(p => p.material.side), [BackSide]);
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
    assert.match(shader.fragmentShader, /straightThrough \*= rearColor\(entryUV/);
    assert.match(shader.fragmentShader, /background \*= rearColor\(exitUV/);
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
            const [plain, patterned] = pass.children.map(m => m.material);
            assert.equal(plain.defines.TEMPLE_TINT, undefined);
            assert.equal(patterned.uniforms.templeMap.value, temple.map);
        }
    };
    scene.onBeforeRender(renderer, scene, new PerspectiveCamera(), null);
    assert.deepEqual(targets.map(t => t.textures.length), [2, 1]);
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
                assert.match(fragment(byName('Colored Glass')), /totalDiffuse \+ totalSpecular/);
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
                    assert.match(shader.fragmentShader, /background \*= pow\(sharedTransmission/);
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
    const metal = node('Metal', {color: [1,1,1], roughness: 0.2});
    const diffuse = node('Diffuse', {color: [1,1,1]});
    const plan = compileGraph(output(mix(mix(red, blue), mix(metal, diffuse))));
    assert.equal(plan.volume, false);
    const shader = emitFrame(plan);
    assert.doesNotMatch(shader.functions, /frameBack/);
    assert.match(shader.combine, /graphDiffuse/);
    assert.match(shader.combine, /graphReflection/);
    assert.equal(shader.combine.match(/graphParam\d+ \* graphParam/g).length, 2);
});

test('transparent branches evaluate independent rear colors without a Glass node', () => {
    const {node, output} = builder();
    const clear = color => node('Transparent', {color, rearColor: color});
    const graph = output(node('Mix', {a: clear([1,0,0]), b: clear([0,1,0]), factor: 0.5}));
    const plan = compileGraph(graph);
    assert.ok(plan.volume);
    assert.equal(emitFrame(plan).combine.match(/graphTransparent\(/g).length, 2);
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
                assert.equal(capture.defines.USE_BUMPMAP, 1);
                assert.equal(capture.uniforms.bumpMap.value, source.bumpMap);
                assert.equal(capture.uniforms.bumpScale.value, source.bumpScale);
                assert.match(capture.fragmentShader, /perturbNormalArb\(surfacePosition/);
                assert.equal(pass.children.find((_, i) => i !== index).material.uniforms.bumpMap, undefined);
            }
        };
        for (let i = 0; i < 2; i++) scene.onBeforeRender(renderer, scene, new PerspectiveCamera(), null);
        assert.deepEqual(sides, bounce ? [BackSide, FrontSide, BackSide, FrontSide] : [BackSide, BackSide]);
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
