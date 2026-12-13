// Scenario rig: parametric Babylon.js scenes → 1248×704 PNGs.
// Also hosts the wire proxy: manipulable cable objects with pluggable endpoints.
// Today this is an asset pipeline. Havok runtime upgrade keeps the same wire API.
(function () {
  'use strict';

  const canvas = document.getElementById('render-canvas');
  const engine = new BABYLON.Engine(canvas, true);
  let scene = null;
  let rig = { wires: [], sockets: [] }; // rebuilt per scene

  // ---------- utils ----------

  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function mat(sceneRef, name, rgb) {
    const m = new BABYLON.StandardMaterial(name, sceneRef);
    m.diffuseColor = new BABYLON.Color3(rgb[0], rgb[1], rgb[2]);
    m.specularColor = new BABYLON.Color3(0.15, 0.15, 0.15);
    return m;
  }

  // Points from A to B with a mid droop (cheap catenary look).
  function sagPoints(a, b, sag, n) {
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const p = BABYLON.Vector3.Lerp(a, b, t);
      p.y -= Math.sin(Math.PI * t) * sag;
      pts.push(p);
    }
    return pts;
  }

  // ---------- WIRE PROXY ----------
  // Handle API (stable across the future Havok upgrade):
  //   wire.getEndpoints() → [Vector3, Vector3]
  //   wire.setEndpoint(i, v3) → re-solve + rebuild
  //   wire.plugInto(socketMesh) → snap + latch
  //   wire.plugged → bool
  function createWire(sceneRef, name, points, opts) {
    opts = opts || {};
    const radius = opts.radius || 0.035;
    const color = opts.color || [0.10, 0.25, 0.85];
    const pts = points.map((p) => p.clone());
    const material = mat(sceneRef, name + '-mat', color);
    let tube = null;

    function rebuild() {
      if (tube) tube.dispose();
      const curve = BABYLON.Curve3.CreateCatmullRomSpline(pts, Math.max(12, pts.length * 6), false);
      tube = BABYLON.MeshBuilder.CreateTube(name, { path: curve.getPoints(), radius, tessellation: 8 }, sceneRef);
      tube.material = material;
    }
    rebuild();

    // Draggable endpoint handles (yellow spheres).
    const handles = [0, pts.length - 1].map((idx) => {
      const h = BABYLON.MeshBuilder.CreateSphere(name + '-h' + idx, { diameter: 0.22 }, sceneRef);
      h.position.copyFrom(pts[idx]);
      const hm = mat(sceneRef, name + '-hm' + idx, [1.0, 0.8, 0.1]);
      hm.emissiveColor = new BABYLON.Color3(0.9, 0.7, 0.1);
      h.material = hm;
      const drag = new BABYLON.PointerDragBehavior({ dragPlaneNormal: new BABYLON.Vector3(0, 1, 0) });
      h.addBehavior(drag);
      drag.onDragObservable.add(() => {
        if (wire.plugged && idx === pts.length - 1) {
          wire.plugged = false; // unplug on drag
          hm.emissiveColor = new BABYLON.Color3(0.9, 0.7, 0.1);
          wireStatus('wire: unplugged');
        }
        pts[idx].copyFrom(h.position);
        rebuild();
      });
      return h;
    });

    const wire = {
      name,
      plugged: false,
      getEndpoints: () => [pts[0].clone(), pts[pts.length - 1].clone()],
      setEndpoint(i, v3) {
        const idx = i === 0 ? 0 : pts.length - 1;
        pts[idx].copyFrom(v3);
        handles[i === 0 ? 0 : 1].position.copyFrom(v3);
        rebuild();
      },
      plugInto(socketMesh) {
        const p = socketMesh.getAbsolutePosition().clone();
        p.y += 0.15;
        this.setEndpoint(1, p);
        this.plugged = true;
        handles[1].material.emissiveColor = new BABYLON.Color3(0.1, 0.9, 0.3);
        wireStatus(`wire: PLUGGED into ${socketMesh.name}`);
      },
    };
    return wire;
  }

  function wireStatus(t) {
    const el = document.getElementById('wire-status');
    if (el) el.textContent = t;
  }

  function makeSocket(sceneRef, name, pos) {
    const s = BABYLON.MeshBuilder.CreateTorus(name, { diameter: 0.45, thickness: 0.12 }, sceneRef);
    s.position.copyFrom(pos);
    s.rotation.x = Math.PI / 2;
    const m = mat(sceneRef, name + '-mat', [0.2, 0.2, 0.22]);
    m.emissiveColor = new BABYLON.Color3(0.1, 0.1, 0.12);
    s.material = m;
    return s;
  }

  // ---------- scene base ----------

  function baseScene(params) {
    const s = new BABYLON.Scene(engine);
    s.clearColor = new BABYLON.Color4(0.62, 0.72, 0.82, 1.0);
    const camera = new BABYLON.ArcRotateCamera('cam',
      (params.cam * Math.PI) / 180, 1.22, 18, new BABYLON.Vector3(0, 2.2, 0), s);
    camera.attachControl(canvas, true);
    const hemi = new BABYLON.HemisphericLight('hemi', new BABYLON.Vector3(0, 1, 0), s);
    hemi.intensity = 0.85;
    const dir = new BABYLON.DirectionalLight('dir', new BABYLON.Vector3(-0.5, -1, 0.35), s);
    dir.position = new BABYLON.Vector3(8, 14, -6);
    dir.intensity = 1.1;
    const ground = BABYLON.MeshBuilder.CreateGround('ground', { width: 40, height: 40 }, s);
    ground.material = mat(s, 'ground-mat', [0.42, 0.44, 0.40]);
    ground.receiveShadows = true;
    const shadows = new BABYLON.ShadowGenerator(1024, dir);
    shadows.useBlurExponentialShadowMap = true;
    return { s, shadows };
  }

  function clutter(s, shadows, rand, n) {
    for (let i = 0; i < n; i++) {
      const b = BABYLON.MeshBuilder.CreateBox('rubble' + i, {
        width: 0.4 + rand() * 0.9, height: 0.3 + rand() * 0.7, depth: 0.4 + rand() * 0.9,
      }, s);
      const a = rand() * Math.PI * 2;
      const r = 3 + rand() * 6;
      b.position.set(Math.cos(a) * r, 0.2, Math.sin(a) * r);
      b.rotation.y = rand() * Math.PI;
      b.rotation.z = (rand() - 0.5) * 0.5;
      const g = 0.35 + rand() * 0.3;
      b.material = mat(s, 'rubble-mat' + i, [g, g * 0.95, g * 0.9]);
      shadows.addShadowCaster(b);
    }
  }

  // ---------- scenes ----------

  function buildPole(params) {
    const { s, shadows } = baseScene(params);
    const wires = [];
    const rand = mulberry32(7);

    // Leaning utility pole + crossarm.
    const lean = (params.lean * Math.PI) / 180;
    const pole = BABYLON.MeshBuilder.CreateCylinder('pole', { height: 9, diameterTop: 0.32, diameterBottom: 0.42 }, s);
    pole.position.set(0, 4.5, 0);
    pole.rotation.z = lean;
    pole.material = mat(s, 'pole-mat', [0.36, 0.27, 0.18]);
    shadows.addShadowCaster(pole);
    const topX = -Math.sin(lean) * 9;
    const topY = Math.cos(lean) * 9;
    const arm = BABYLON.MeshBuilder.CreateBox('arm', { width: 3.4, height: 0.22, depth: 0.22 }, s);
    arm.position.set(topX, topY - 0.5, 0);
    arm.rotation.z = lean;
    arm.material = mat(s, 'arm-mat', [0.30, 0.23, 0.16]);
    shadows.addShadowCaster(arm);

    // Anchor posts so wires span somewhere.
    const anchors = [new BABYLON.Vector3(-7, 6.5, -4), new BABYLON.Vector3(7, 6.0, 3)];
    anchors.forEach((p, i) => {
      const post = BABYLON.MeshBuilder.CreateCylinder('anchor' + i, { height: p.y, diameter: 0.25 }, s);
      post.position.set(p.x, p.y / 2, p.z);
      post.material = mat(s, 'anchor-mat' + i, [0.34, 0.26, 0.18]);
      shadows.addShadowCaster(post);
    });

    const sag = 0.4 + (params.sag / 100) * 2.2;
    const armL = new BABYLON.Vector3(topX - 1.6, topY - 0.5, 0);
    const armR = new BABYLON.Vector3(topX + 1.6, topY - 0.5, 0);
    wires.push(createWire(s, 'span-L', sagPoints(armL, anchors[0], sag, 6), { color: [0.12, 0.12, 0.14] }));
    wires.push(createWire(s, 'span-R', sagPoints(armR, anchors[1], sag, 6), { color: [0.12, 0.12, 0.14] }));
    // THE downed conductor: crossarm → ground coil. Red = live. End handle near ground.
    const down = sagPoints(armR, new BABYLON.Vector3(topX + 3.4, 0.05, 1.8), sag * 0.4, 6);
    wires.push(createWire(s, 'live-conductor', down, { color: [0.85, 0.15, 0.12], radius: 0.045 }));

    // Junction box + socket (plug target).
    const jb = BABYLON.MeshBuilder.CreateBox('junction', { width: 0.9, height: 1.3, depth: 0.5 }, s);
    jb.position.set(topX + 4.6, 0.65, 2.6);
    jb.material = mat(s, 'jb-mat', [0.55, 0.58, 0.60]);
    shadows.addShadowCaster(jb);
    const socket = makeSocket(s, 'jb-socket', new BABYLON.Vector3(topX + 4.6, 1.0, 2.32));

    // Warning sign.
    const sign = BABYLON.MeshBuilder.CreatePlane('sign', { width: 1.4, height: 0.9 }, s);
    sign.position.set(topX - 2.5, 1.2, 3.5);
    sign.rotation.y = -0.5;
    sign.material = mat(s, 'sign-mat', [0.95, 0.55, 0.08]);
    const leg = BABYLON.MeshBuilder.CreateCylinder('signleg', { height: 1.2, diameter: 0.08 }, s);
    leg.position.set(topX - 2.5, 0.6, 3.5);
    leg.material = mat(s, 'leg-mat', [0.3, 0.3, 0.3]);

    clutter(s, shadows, rand, params.clutter);
    return { scene: s, wires, sockets: [socket] };
  }

  function buildTangle(params) {
    const { s, shadows } = baseScene(params);
    const wires = [];
    const rand = mulberry32(21);

    // Toppled cabinet + spool that cables snag on.
    const cab = BABYLON.MeshBuilder.CreateBox('cabinet', { width: 2.2, height: 3.2, depth: 1.2 }, s);
    cab.position.set(-1.2, 0.8, 0);
    cab.rotation.z = 1.25;
    cab.material = mat(s, 'cab-mat', [0.25, 0.35, 0.45]);
    shadows.addShadowCaster(cab);
    const spool = BABYLON.MeshBuilder.CreateCylinder('spool', { height: 1.6, diameter: 1.4 }, s);
    spool.position.set(2.6, 0.8, -0.6);
    spool.rotation.z = Math.PI / 2.2;
    spool.material = mat(s, 'spool-mat', [0.45, 0.32, 0.20]);
    shadows.addShadowCaster(spool);

    const sag = 0.3 + (params.sag / 100) * 1.6;
    const palette = [[0.1, 0.25, 0.85], [0.85, 0.15, 0.12], [0.9, 0.7, 0.1], [0.15, 0.6, 0.3], [0.6, 0.2, 0.7]];
    for (let i = 0; i < 5; i++) {
      const a = new BABYLON.Vector3(-2.5 + rand() * 1.5, 1.2 + rand() * 1.6, -1 + rand() * 2);
      const b = new BABYLON.Vector3(1.5 + rand() * 2, 0.3 + rand() * 1.4, -1 + rand() * 2);
      const mid = BABYLON.Vector3.Lerp(a, b, 0.5);
      mid.y += (rand() - 0.5) * 1.5;
      mid.x += (rand() - 0.5) * 1.5;
      const pts = sagPoints(a, mid, sag * rand(), 3).concat(sagPoints(mid, b, sag * rand(), 3).slice(1));
      wires.push(createWire(s, 'cable' + i, pts, { color: palette[i % palette.length] }));
    }

    const jb = BABYLON.MeshBuilder.CreateBox('patchbox', { width: 1.4, height: 0.8, depth: 0.8 }, s);
    jb.position.set(0.4, 0.4, 2.6);
    jb.material = mat(s, 'pb-mat', [0.55, 0.58, 0.60]);
    shadows.addShadowCaster(jb);
    const socket = makeSocket(s, 'pb-socket', new BABYLON.Vector3(0.4, 0.8, 2.18));

    clutter(s, shadows, rand, params.clutter);
    return { scene: s, wires, sockets: [socket] };
  }

  function buildShelf(params) {
    const { s, shadows } = baseScene(params);
    const wires = [];
    const rand = mulberry32(33);

    // Collapsed industrial shelf: leaning posts + slipped boards + fallen boxes.
    const lean = (params.lean * Math.PI) / 180;
    for (const [x, z] of [[-2, -1], [2, -1], [-2, 1], [2, 1]]) {
      const post = BABYLON.MeshBuilder.CreateBox('post' + x + z, { width: 0.18, height: 4.4, depth: 0.18 }, s);
      post.position.set(x, 2.2, z);
      post.rotation.z = lean * (x > 0 ? 1 : 0.6);
      post.material = mat(s, 'post-mat', [0.35, 0.38, 0.42]);
      shadows.addShadowCaster(post);
    }
    for (let lvl = 0; lvl < 3; lvl++) {
      const board = BABYLON.MeshBuilder.CreateBox('board' + lvl, { width: 4.2, height: 0.12, depth: 2.2 }, s);
      board.position.set(lean * lvl * 2, 0.8 + lvl * 1.4, 0);
      board.rotation.z = lean * (0.5 + lvl * 0.4);
      board.material = mat(s, 'board-mat', [0.55, 0.45, 0.30]);
      shadows.addShadowCaster(board);
      if (rand() > 0.35) {
        const box = BABYLON.MeshBuilder.CreateBox('sbox' + lvl, { width: 0.9, height: 0.7, depth: 0.9 }, s);
        box.position.set((rand() - 0.5) * 3, 1.25 + lvl * 1.4 + lean * lvl, (rand() - 0.5));
        box.rotation.y = rand();
        box.material = mat(s, 'sbox-mat' + lvl, [0.65, 0.52, 0.32]);
        shadows.addShadowCaster(box);
      }
    }
    // Spilled boxes on the floor.
    for (let i = 0; i < 4; i++) {
      const box = BABYLON.MeshBuilder.CreateBox('fbox' + i, { width: 0.8, height: 0.6, depth: 0.8 }, s);
      box.position.set(2.8 + rand() * 2, 0.3, -1 + rand() * 3);
      box.rotation.y = rand() * 2;
      box.material = mat(s, 'fbox-mat' + i, [0.60, 0.48, 0.30]);
      shadows.addShadowCaster(box);
    }
    // One snagged cable, shelf → floor.
    const sag = 0.3 + (params.sag / 100) * 1.4;
    wires.push(createWire(s, 'snag-cable',
      sagPoints(new BABYLON.Vector3(-1, 3.4, 0.5), new BABYLON.Vector3(1.8, 0.05, 2.2), sag, 6),
      { color: [0.1, 0.25, 0.85] }));

    const socket = makeSocket(s, 'wall-socket', new BABYLON.Vector3(3.6, 1.0, 2.8));
    clutter(s, shadows, rand, params.clutter);
    return { scene: s, wires, sockets: [socket] };
  }

  // ---------- rig wiring ----------

  function params() {
    return {
      kind: document.getElementById('scene-pick').value,
      lean: parseFloat(document.getElementById('p-lean').value) || 0,
      sag: parseFloat(document.getElementById('p-sag').value) || 0,
      cam: parseFloat(document.getElementById('p-cam').value) || 0,
      clutter: parseInt(document.getElementById('p-clutter').value, 10) || 0,
    };
  }

  function rebuild() {
    const p = params();
    if (scene) scene.dispose();
    wireStatus('wire: unplugged');
    if (p.kind === 'pole') rig = buildPole(p);
    else if (p.kind === 'tangle') rig = buildTangle(p);
    else rig = buildShelf(p);
    scene = rig.scene;
  }

  function capture() {
    scene.render();
    return new Promise((res) => canvas.toBlob(res, 'image/png'));
  }

  document.getElementById('rebuild-btn').onclick = rebuild;
  document.getElementById('scene-pick').onchange = (e) => {
    const names = {
      pole: 'Downed pole, live conductor',
      tangle: 'Tangled cable bundle',
      shelf: 'Collapsed shelf',
    };
    document.getElementById('scene-name').value = names[e.target.value] || 'Scenario';
    rebuild();
    refreshPhotorealPrompt();
  };

  document.getElementById('png-btn').onclick = async () => {
    const blob = await capture();
    const a = document.createElement('a');
    const name = (document.getElementById('scene-name').value || 'scenario')
      .toLowerCase().replace(/[^a-z0-9]+/g, '-');
    a.href = URL.createObjectURL(blob);
    a.download = `${name}-1248x704.png`;
    a.click();
  };

  document.getElementById('send-btn').onclick = async (e) => {
    const btn = e.target;
    btn.disabled = true;
    try {
      scene.render();
      const dataUrl = canvas.toDataURL('image/png');
      const out = await (await fetch('/api/scenarios', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: document.getElementById('scene-name').value || 'Scenario',
          difficulty: document.getElementById('scene-diff').value,
          source: '3D Scene',
          imageDataUrl: dataUrl,
        }),
      })).json();
      if (out.error) throw new Error(out.error);
      btn.textContent = 'Sent ✓ — see library';
      setTimeout(() => { btn.textContent = 'Send to library'; }, 2500);
    } catch (err) {
      alert('send failed: ' + err.message);
    } finally {
      btn.disabled = false;
    }
  };

  document.getElementById('plug-btn').onclick = () => {
    // Plug the last wire (the "hero" cable) into the first socket.
    const w = rig.wires[rig.wires.length - 1];
    const sk = rig.sockets[0];
    if (w && sk) w.plugInto(sk);
  };

  // ---------- photoreal pipeline (optional) ----------

  const PHOTOREAL_PROMPTS = {
    pole: 'amateur documentary photograph, storm-damaged leaning wooden utility pole with sagging black power cables, one red live wire down on cracked asphalt road, gray metal junction box at base, suburban street with blurred houses and trees in background, overcast daylight, wet pavement reflections, debris scattered, ultra photorealistic, shot on phone, natural grain, high detail',
    tangle: 'amateur documentary photograph, tangled fallen electrical cables in blue red yellow and green snagged on a toppled gray metal cabinet and wooden cable spool, industrial accident scene, concrete floor, overcast daylight, ultra photorealistic, shot on phone, natural grain, high detail',
    shelf: 'amateur documentary photograph, collapsed industrial warehouse shelving with fallen cardboard boxes and a snagged blue cable, concrete floor, dusty air, overcast daylight through windows, ultra photorealistic, shot on phone, natural grain, high detail',
  };
  let photorealDataUrl = null;

  function refreshPhotorealPrompt() {
    document.getElementById('pr-prompt').value =
      PHOTOREAL_PROMPTS[params().kind] || PHOTOREAL_PROMPTS.pole;
    document.getElementById('pr-preview').hidden = true;
    photorealDataUrl = null;
  }

  document.getElementById('pr-strength').oninput = (e) => {
    document.getElementById('pr-s-val').textContent = (e.target.value / 100).toFixed(2);
  };

  document.getElementById('enhance-btn').onclick = async (e) => {
    const btn = e.target;
    btn.disabled = true;
    btn.textContent = 'Enhancing… (~30s)';
    try {
      scene.render();
      const out = await (await fetch('/api/photoreal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageDataUrl: canvas.toDataURL('image/png'),
          prompt: document.getElementById('pr-prompt').value,
          strength: document.getElementById('pr-strength').value / 100,
        }),
      })).json();
      if (out.error) throw new Error(out.error);
      photorealDataUrl = out.imageDataUrl;
      document.getElementById('pr-img').src = photorealDataUrl;
      document.getElementById('pr-meta').textContent =
        `seed ${out.seed} · ${out.model} · 1280×704 (PAN2 will centre-crop)`;
      document.getElementById('pr-preview').hidden = false;
    } catch (err) {
      alert('enhance failed: ' + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '✨ Enhance to photoreal';
    }
  };

  document.getElementById('pr-send-btn').onclick = async (e) => {
    const btn = e.target;
    if (!photorealDataUrl) return;
    btn.disabled = true;
    try {
      const out = await (await fetch('/api/scenarios', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: (document.getElementById('scene-name').value || 'Scenario') + ' (photo-real)',
          difficulty: document.getElementById('scene-diff').value,
          source: 'Photo-real',
          imageDataUrl: photorealDataUrl,
        }),
      })).json();
      if (out.error) throw new Error(out.error);
      btn.textContent = 'Sent ✓ — see library';
      setTimeout(() => { btn.textContent = 'Send photoreal to library'; }, 2500);
    } catch (err) {
      alert('send failed: ' + err.message);
    } finally {
      btn.disabled = false;
    }
  };

  rebuild();
  refreshPhotorealPrompt();
  engine.runRenderLoop(() => { if (scene) scene.render(); });
  window.addEventListener('resize', () => engine.resize());

  // Public for console tinkering / future Havok swap.
  window.GymRig = { createWire, params, rebuild, getScene: () => scene, getRig: () => rig };
})();
