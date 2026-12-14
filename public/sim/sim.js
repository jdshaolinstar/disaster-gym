// 3D replay: re-enact a winning PAN 2 clip in Babylon + Havok.
// v1 is hand-keyed: the gripper path is read off the video by eye, the arm is
// solved with 2-link IK, and the manipulated object is real Havok physics. The
// whole clip is pre-simulated (baked) so the scrubber can seek both ways.
(function () {
  'use strict';
  const W = 1248, H = 704, FPS = 24, LAST = 120;   // PAN 2 clips: 121 frames @ 24 fps
  const V3 = BABYLON.Vector3;
  const $ = (s) => document.querySelector(s);
  const status = (t) => { $('#status').textContent = t; };

  // ---------------------------------------------------------------- rigs
  // A rig = a camera matched to the clip + scene dressing + robot + keyed action.
  // Keys are in VIDEO PIXELS (1248×704) plus a depth (world z) so they can be
  // read straight off a frame; they're lifted to 3D through the matched camera.
  const RIGS = {
    catenary: {
      cam: { pos: [0.1, 0.85, 0], pitch: 0.0, yaw: -0.165, fovDeg: 40 },
      robot: { px: [300, 548], yaw: 0.0 },
      arm: { shoulder: [-0.05, 1.36, 0.0], L1: 1.45, L2: 1.75, grip: 0.3 },
      // f: video frame · px: gripper fingertip in the frame · z: depth (m) · hold: cable gripped
      keys: [
        { f: 0,   px: [903, 280], z: 3.85, hold: true },
        { f: 20,  px: [952, 268], z: 3.85, hold: true },
        { f: 40,  px: [980, 312], z: 3.9,  hold: true },
        { f: 60,  px: [990, 388], z: 3.95, hold: true },
        { f: 68,  px: [987, 400], z: 3.95, hold: false },
        { f: 80,  px: [974, 406], z: 3.95, hold: false },
        { f: 100, px: [962, 392], z: 3.95, hold: false },
        { f: 120, px: [915, 440], z: 3.9,  hold: false },
      ],
      cable: { strands: 5, segs: 60, spacing: 0.065, radius: 0.016, coilPx: [745, 528], coilR: 0.6 },
      build: buildRailScene,
      actor: catenaryActor,
      label: 'keyed arm · Havok cable',
      physNote: 'The cable is five Havok ropes that only the gripper touches, so what happens to it is computed physics, not copied from the video.',
    },
    // First person: the camera IS the robot's head; two arms reach in from the lower corners.
    corridor: {
      cam: { pos: [0, 0.85, 0], pitch: 0.08, yaw: 0.0, fovDeg: 65 },
      corridor: { halfW: 1.35, height: 2.7, lineX: 0.99 },
      object: { px: [612, 468], radius: 0.17, length: 1.0, mass: 15 },
      // Each arm: shoulder (world, beside/behind the camera), link lengths, elbow pole, keyed palm path.
      // pitch: wrist pitch (rad) applied to both hands; a held object turns with it.
      arms: [
        { name: 'left', shoulder: [-0.42, 0.95, -0.15], L1: 1.15, L2: 1.3, pole: [-1, 0.9, -0.2], keys: [
          { f: 0,   px: [300, 480], z: 1.3,  hold: false },
          { f: 15,  px: [452, 452], z: 1.75, hold: false },
          { f: 30,  px: [548, 456], z: 2.0,  hold: false },
          { f: 40,  px: [585, 440], z: 2.08, hold: true },
          { f: 60,  px: [598, 424], z: 2.08, hold: true, pitch: -0.15 },
          { f: 120, px: [592, 404], z: 2.0,  hold: true, pitch: -0.45 },
        ] },
        { name: 'right', shoulder: [0.42, 0.95, -0.15], L1: 1.15, L2: 1.3, pole: [1, 0.9, -0.2], keys: [
          { f: 0,   px: [940, 452], z: 1.3,  hold: false },
          { f: 15,  px: [772, 432], z: 1.75, hold: false },
          { f: 30,  px: [750, 446], z: 2.0,  hold: false },
          { f: 40,  px: [735, 432], z: 2.08, hold: true },
          { f: 60,  px: [720, 422], z: 2.08, hold: true, pitch: -0.15 },
          { f: 120, px: [706, 404], z: 2.0,  hold: true, pitch: -0.45 },
        ] },
      ],
      build: buildCorridorScene,
      actor: twoArmActor,
      label: 'two keyed arms · Havok cylinder',
      physNote: 'The cylinder is a Havok rigid body: it rests on the wet floor under gravity until both hands close, then it is welded to the grip and moves only as the hands move.',
    },
  };

  // ---------------------------------------------------------------- utils
  function mat(scene, name, rgb, spec) {
    const m = new BABYLON.StandardMaterial(name, scene);
    m.diffuseColor = new BABYLON.Color3(rgb[0], rgb[1], rgb[2]);
    m.specularColor = new BABYLON.Color3(spec || 0.08, spec || 0.08, spec || 0.08);
    return m;
  }
  function rng(seed) {
    let a = seed | 0;
    return () => {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function speckleTexture(scene, name, base, n, spread, seed) {
    const tex = new BABYLON.DynamicTexture(name, { width: 512, height: 512 }, scene, true);
    const ctx = tex.getContext();
    const r = rng(seed);
    ctx.fillStyle = `rgb(${base.map((c) => Math.round(c * 255)).join(',')})`;
    ctx.fillRect(0, 0, 512, 512);
    for (let i = 0; i < n; i++) {
      const k = (r() - 0.5) * spread;
      const c = base.map((v) => Math.max(0, Math.min(255, Math.round((v + k) * 255))));
      ctx.fillStyle = `rgb(${c.join(',')})`;
      const s = 2 + r() * 7;
      ctx.beginPath();
      ctx.ellipse(r() * 512, r() * 512, s, s * (0.6 + r() * 0.5), r() * 3, 0, Math.PI * 2);
      ctx.fill();
    }
    tex.update();
    tex.wrapU = tex.wrapV = BABYLON.Texture.WRAP_ADDRESSMODE;
    return tex;
  }
  // Place a unit-height cylinder between two world points.
  const UP = new V3(0, 1, 0);
  function strut(mesh, a, b) {
    const d = b.subtract(a);
    const len = d.length();
    mesh.position.copyFrom(a.add(b).scale(0.5));
    mesh.scaling.set(1, len, 1);
    const dir = d.scale(1 / len);
    const axis = V3.Cross(UP, dir);
    const ang = Math.acos(Math.max(-1, Math.min(1, V3.Dot(UP, dir))));
    mesh.rotationQuaternion = axis.lengthSquared() < 1e-9
      ? BABYLON.Quaternion.Identity()
      : BABYLON.Quaternion.RotationAxis(axis.normalize(), ang);
  }
  function catmull(p0, p1, p2, p3, t) {
    const t2 = t * t, t3 = t2 * t;
    return p1.scale(2).add(p2.subtract(p0).scale(t))
      .add(p0.scale(2).subtract(p1.scale(5)).add(p2.scale(4)).subtract(p3).scale(t2))
      .add(p1.scale(3).subtract(p0).subtract(p2.scale(3)).add(p3).scale(t3)).scale(0.5);
  }
  // Resample a polyline at equal arc length.
  function resample(pts, step, count) {
    const out = [pts[0].clone()];
    let i = 0, carry = pts[0].clone();
    while (out.length < count && i < pts.length - 1) {
      const seg = pts[i + 1].subtract(carry);
      const L = seg.length();
      if (L >= step) {
        carry = carry.add(seg.scale(step / L));
        out.push(carry.clone());
      } else {
        // consume this segment, continue on the next one
        let need = step - L; i++;
        carry = pts[i].clone();
        while (i < pts.length - 1) {
          const s2 = pts[i + 1].subtract(carry), L2 = s2.length();
          if (L2 >= need) { carry = carry.add(s2.scale(need / L2)); out.push(carry.clone()); break; }
          need -= L2; i++; carry = pts[i].clone();
        }
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- camera ↔ pixels
  function makeProjector(cam) {
    const inv = cam.getViewMatrix(true).clone().invert();
    const f = (H / 2) / Math.tan(cam.fov / 2);
    const origin = cam.position.clone();
    const dir = (px, py) => V3.TransformNormal(new V3((px - W / 2) / f, -(py - H / 2) / f, 1), inv).normalize();
    return {
      origin,
      atY(px, py, y) { const d = dir(px, py); return origin.add(d.scale((y - origin.y) / d.y)); },
      atZ(px, py, z) { const d = dir(px, py); return origin.add(d.scale((z - origin.z) / d.z)); },
    };
  }
  function toPixels(viewProj, p) {
    const v = V3.Project(p, BABYLON.Matrix.Identity(), viewProj, new BABYLON.Viewport(0, 0, W, H));
    return [v.x, v.y];
  }

  // ---------------------------------------------------------------- scene: rails in fog
  function buildRailScene(scene, proj) {
    const sky = new BABYLON.Color3(0.83, 0.85, 0.86);
    scene.clearColor = new BABYLON.Color4(sky.r, sky.g, sky.b, 1);
    scene.fogMode = BABYLON.Scene.FOGMODE_EXP2;
    scene.fogDensity = 0.06;
    scene.fogColor = sky;

    const hemi = new BABYLON.HemisphericLight('hemi', new V3(0.2, 1, -0.3), scene);
    hemi.intensity = 0.85;
    hemi.groundColor = new BABYLON.Color3(0.33, 0.32, 0.3);
    const sun = new BABYLON.DirectionalLight('sun', new V3(0.35, -1, 0.45), scene);
    sun.position = new V3(-6, 12, -4);
    sun.intensity = 0.55;
    const shadows = new BABYLON.ShadowGenerator(2048, sun);
    shadows.usePercentageCloserFiltering = true;
    shadows.filteringQuality = BABYLON.ShadowGenerator.QUALITY_HIGH;
    shadows.darkness = 0.35;

    // Ground: tan dry grass, grey ballast bed along each track.
    const grass = BABYLON.MeshBuilder.CreateGround('grass', { width: 120, height: 260 }, scene);
    grass.position.z = 110;
    const gm = mat(scene, 'grass-m', [0.5, 0.46, 0.39]);
    gm.diffuseTexture = speckleTexture(scene, 'grass-t', [0.5, 0.46, 0.39], 5000, 0.25, 3);
    gm.diffuseTexture.uScale = 30; gm.diffuseTexture.vScale = 60;
    grass.material = gm;
    grass.receiveShadows = true;

    const ballastM = mat(scene, 'ballast-m', [0.52, 0.51, 0.5]);
    ballastM.diffuseTexture = speckleTexture(scene, 'ballast-t', [0.5, 0.49, 0.47], 26000, 0.38, 7);
    ballastM.diffuseTexture.uScale = 100; ballastM.diffuseTexture.vScale = 3;
    ballastM.diffuseColor = new BABYLON.Color3(1, 1, 1);
    const sleeperM = mat(scene, 'sleeper-m', [0.24, 0.23, 0.22]);
    const railM = mat(scene, 'rail-m', [0.42, 0.37, 0.33], 0.6);
    railM.specularPower = 40;

    const tracks = [{ x: 0, main: true }, { x: -4.3, main: false }];
    for (const t of tracks) {
      const bed = BABYLON.MeshBuilder.CreateBox('bed', { width: 7, height: 0.09, depth: 250 }, scene);
      bed.position.set(t.x, 0.045, 123);
      bed.material = ballastM; bed.receiveShadows = true;
      const sl = BABYLON.MeshBuilder.CreateBox('sleeper', { width: 2.5, height: 0.1, depth: 0.22 }, scene);
      sl.material = sleeperM; sl.receiveShadows = true;
      sl.position.set(t.x, 0.05, 0.3);
      for (let z = 0.9; z < 160; z += 0.6) {
        const s = sl.createInstance('sl'); s.position.set(t.x, 0.05, z); s.receiveShadows = true;
      }
      for (const side of [-1, 1]) {
        const rail = BABYLON.MeshBuilder.CreateBox('rail', { width: 0.07, height: 0.15, depth: 250 }, scene);
        rail.position.set(t.x + side * 0.7175, 0.1 + 0.075, 123);
        rail.material = railM; rail.receiveShadows = true;
        if (t.main) shadows.addShadowCaster(rail);
      }
    }

    // Tree lines lost in the fog.
    const r = rng(11);
    const treeM = mat(scene, 'tree-m', [0.14, 0.17, 0.14]);
    const trunkM = mat(scene, 'trunk-m', [0.22, 0.2, 0.18]);
    const crown = BABYLON.MeshBuilder.CreateCylinder('crown', { diameterTop: 0, diameterBottom: 2.4, height: 7, tessellation: 7 }, scene);
    crown.material = treeM; crown.isVisible = false;
    const trunk = BABYLON.MeshBuilder.CreateCylinder('trunk', { diameter: 0.25, height: 9, tessellation: 6 }, scene);
    trunk.material = trunkM; trunk.isVisible = false;
    for (let i = 0; i < 260; i++) {
      const side = i % 2 ? 1 : -1;
      const x = side * (7 + r() * 16) + (side < 0 ? -3 : 0);
      const z = 6 + r() * 130;
      const s = 0.7 + r() * 0.9;
      const c = crown.createInstance('c'); c.position.set(x, 4.5 * s + 2, z); c.scaling.set(s, s, s);
      const k = trunk.createInstance('k'); k.position.set(x, 4.5 * s, z); k.scaling.set(s, s, s);
    }

    // Colliders for the cable: sleeper bed top (y=0.1) and the two main rails.
    const colliders = [];
    const bedC = BABYLON.MeshBuilder.CreateBox('bedC', { width: 2.5, height: 0.2, depth: 14 }, scene);
    bedC.position.set(0, 0.0, 5); bedC.isVisible = false; colliders.push(bedC);
    const groundC = BABYLON.MeshBuilder.CreateBox('groundC', { width: 30, height: 0.2, depth: 30 }, scene);
    groundC.position.set(0, -0.1, 5); groundC.isVisible = false; colliders.push(groundC);
    for (const side of [-1, 1]) {
      const rc = BABYLON.MeshBuilder.CreateBox('railC', { width: 0.07, height: 0.15, depth: 14 }, scene);
      rc.position.set(side * 0.7175, 0.175, 5); rc.isVisible = false; colliders.push(rc);
    }
    return { shadows, colliders };
  }

  // ---------------------------------------------------------------- robot
  function buildRobot(scene, rig, proj, shadows) {
    const yel = mat(scene, 'yel', [0.86, 0.6, 0.1], 0.25);
    const dark = mat(scene, 'dark', [0.11, 0.11, 0.12], 0.2);
    const steel = mat(scene, 'steel', [0.55, 0.55, 0.55], 0.6);
    const wheelM = mat(scene, 'wheel-m', [0.24, 0.24, 0.25], 0.3);
    const root = new BABYLON.TransformNode('robot', scene);
    root.position.copyFrom(proj.atY(rig.robot.px[0], rig.robot.px[1], 0));
    root.rotation.y = rig.robot.yaw;
    const add = (m, material) => { m.parent = root; m.material = material; shadows.addShadowCaster(m); m.receiveShadows = true; return m; };
    const box = (n, w, h, d, x, y, z, m) => { const b = BABYLON.MeshBuilder.CreateBox(n, { width: w, height: h, depth: d }, scene); b.position.set(x, y, z); return add(b, m); };

    // Tracks + road wheels.
    for (const s of [-1, 1]) {
      box('track', 0.36, 0.4, 0.75, s * 0.47, 0.2, 0, dark);
      for (const z of [-0.375, 0.375]) {
        const end = BABYLON.MeshBuilder.CreateCylinder('trackEnd', { diameter: 0.4, height: 0.36, tessellation: 24 }, scene);
        end.rotation.z = Math.PI / 2; end.position.set(s * 0.47, 0.2, z); add(end, dark);
      }
      for (const z of [-0.3, 0, 0.3]) {
        const w = BABYLON.MeshBuilder.CreateCylinder('wheel', { diameter: 0.22, height: 0.04, tessellation: 18 }, scene);
        w.rotation.z = Math.PI / 2; w.position.set(s * 0.66, 0.18, z); add(w, wheelM);
      }
    }
    box('chassis', 0.6, 0.2, 0.9, 0, 0.32, 0, dark);
    const ped = BABYLON.MeshBuilder.CreateCylinder('ped', { diameter: 0.72, height: 0.28, tessellation: 24 }, scene);
    ped.position.set(0, 0.56, 0); add(ped, dark);
    // Body.
    box('body', 1.35, 0.72, 1.0, 0, 1.06, 0, yel);
    box('band', 1.37, 0.22, 1.02, 0, 0.8, 0, dark);
    box('panel', 0.3, 0.3, 0.02, -0.4, 0.95, -0.51, dark);
    box('hood', 0.5, 0.18, 0.7, 0.38, 0.92, -0.05, yel);
    const stack = BABYLON.MeshBuilder.CreateCylinder('stack', { diameter: 0.12, height: 0.22, tessellation: 12 }, scene);
    stack.position.set(-0.42, 1.53, 0); add(stack, dark);

    // Arm chain: base(yaw) → shoulder(pitch) → elbow(pitch) → wrist(pitch, keeps gripper vertical).
    const A = rig.arm;
    const base = new BABYLON.TransformNode('armBase', scene); base.parent = root; base.position.set(...A.shoulder);
    const shoulder = new BABYLON.TransformNode('shoulder', scene); shoulder.parent = base;
    const elbow = new BABYLON.TransformNode('elbow', scene); elbow.parent = shoulder; elbow.position.x = A.L1;
    const wrist = new BABYLON.TransformNode('wrist', scene); wrist.parent = elbow; wrist.position.x = A.L2;
    const joint = (n, d, parent, m) => { const c = BABYLON.MeshBuilder.CreateCylinder(n, { diameter: d, height: 0.26, tessellation: 20 }, scene); c.rotation.x = Math.PI / 2; c.parent = parent; c.material = m; shadows.addShadowCaster(c); return c; };
    const link = (n, len, t, parent, m, x0) => { const b = BABYLON.MeshBuilder.CreateBox(n, { width: len, height: t, depth: t * 0.9 }, scene); b.position.x = (x0 || 0) + len / 2; b.parent = parent; b.material = m; shadows.addShadowCaster(b); return b; };
    const mount = BABYLON.MeshBuilder.CreateBox('mount', { width: 0.3, height: 0.22, depth: 0.34 }, scene);
    mount.parent = base; mount.position.y = -0.08; mount.material = yel; shadows.addShadowCaster(mount);
    joint('jS', 0.24, shoulder, dark);
    link('boom', A.L1, 0.2, shoulder, yel);
    joint('jE', 0.22, elbow, dark);
    link('elbowPlate', 0.32, 0.22, elbow, dark, -0.06);
    link('fore', A.L2 - 0.2, 0.15, elbow, yel, 0.2);
    joint('jW', 0.14, wrist, dark);
    link('hand', A.grip * 0.45, 0.1, wrist, dark);
    const fingers = [-1, 1].map((s) => {
      const f = BABYLON.MeshBuilder.CreateBox('finger', { width: A.grip * 0.55, height: 0.035, depth: 0.03 }, scene);
      f.parent = wrist; f.position.set(A.grip * 0.45 + A.grip * 0.275, 0, s * 0.05); f.material = steel; shadows.addShadowCaster(f);
      return f;
    });
    // Hydraulic ram from the body to mid-boom (the long rod over the boom in the clip).
    const ram = BABYLON.MeshBuilder.CreateCylinder('ram', { diameter: 0.07, height: 1, tessellation: 12 }, scene);
    ram.material = steel; shadows.addShadowCaster(ram);
    const ramAnchor = new BABYLON.TransformNode('ramAnchor', scene); ramAnchor.parent = root; ramAnchor.position.set(-0.35, 1.5, 0);
    const ramEnd = new BABYLON.TransformNode('ramEnd', scene); ramEnd.parent = shoulder; ramEnd.position.set(A.L1 * 0.62, 0.14, 0);

    // Solve for a fingertip target in world space.
    let last = null;
    function pose(tip, hold) {
      root.computeWorldMatrix(true);
      base.computeWorldMatrix(true);
      const wristTarget = tip.add(new V3(0, A.grip, 0));
      const inv = root.getWorldMatrix().clone().invert();
      const local = V3.TransformCoordinates(wristTarget, inv).subtract(base.position);
      base.rotation.y = Math.atan2(-local.z, local.x);       // aim the arm plane
      const d = Math.hypot(local.x, local.z), h = local.y;
      let c2 = (d * d + h * h - A.L1 * A.L1 - A.L2 * A.L2) / (2 * A.L1 * A.L2);
      const reach = Math.abs(c2) > 1;
      c2 = Math.max(-1, Math.min(1, c2));
      const t2 = -Math.acos(c2);                                  // elbow up
      const t1 = Math.atan2(h, d) - Math.atan2(A.L2 * Math.sin(t2), A.L1 + A.L2 * Math.cos(t2));
      shoulder.rotation.z = t1;
      elbow.rotation.z = t2;
      wrist.rotation.z = -Math.PI / 2 - t1 - t2;                 // gripper points straight down
      last = { base_yaw: base.rotation.y, shoulder: t1, elbow: t2, wrist: wrist.rotation.z };
      const open = hold ? 0.018 : 0.07;
      fingers[0].position.z = -open; fingers[1].position.z = open;
      ramAnchor.computeWorldMatrix(true); ramEnd.computeWorldMatrix(true);
      strut(ram, ramAnchor.getAbsolutePosition(), ramEnd.getAbsolutePosition());
      return reach;
    }
    // World position of the fingertip as actually reached (after clamped IK).
    function tipWorld() {
      wrist.computeWorldMatrix(true);
      return V3.TransformCoordinates(new V3(A.grip, 0, 0), wrist.getWorldMatrix());
    }
    const joints = () => Object.fromEntries(Object.entries(last).map(([k, v]) => [k, +v.toFixed(4)]));
    return { pose, tipWorld, joints, root };
  }

  // ---------------------------------------------------------------- keyed action
  function makeTrack(rig, proj) { return makeTrackFrom(rig.keys, proj); }
  function makeTrackFrom(keyDefs, proj) {
    const keys = keyDefs.map((k) => ({ f: k.f, hold: k.hold, pitch: k.pitch || 0, p: proj.atZ(k.px[0], k.px[1], k.z), px: k.px }));
    function tipAt(f) {
      f = Math.max(0, Math.min(LAST, f));
      let i = 0;
      while (i < keys.length - 2 && f > keys[i + 1].f) i++;
      const a = keys[i], b = keys[i + 1];
      const t = (f - a.f) / Math.max(1e-6, b.f - a.f);
      const p0 = (keys[i - 1] || a).p, p3 = (keys[i + 2] || b).p;
      return catmull(p0, a.p, b.p, p3, Math.max(0, Math.min(1, t)));
    }
    function holdAt(f) {
      let h = keys[0].hold;
      for (const k of keys) if (f >= k.f) h = k.hold;
      return h;
    }
    function pitchAt(f) {
      f = Math.max(0, Math.min(LAST, f));
      let i = 0;
      while (i < keys.length - 2 && f > keys[i + 1].f) i++;
      const a = keys[i], b = keys[i + 1];
      const t = Math.max(0, Math.min(1, (f - a.f) / Math.max(1e-6, b.f - a.f)));
      const e = t * t * (3 - 2 * t);
      return a.pitch + (b.pitch - a.pitch) * e;
    }
    return { keys, tipAt, holdAt, pitchAt };
  }

  // ---------------------------------------------------------------- cable (Havok) + bake
  function coilPath(rig, proj, tip, s) {
    const C = rig.cable;
    const r = rng(100 + s);
    const center = proj.atY(C.coilPx[0], C.coilPx[1], 0.13).add(new V3((r() - 0.5) * 0.35, 0, (r() - 0.5) * 0.3));
    const pts = [];
    const top = tip.add(new V3((r() - 0.5) * 0.02, -0.03, (r() - 0.5) * 0.02));
    pts.push(top);
    pts.push(new V3(top.x - 0.04, 0.42, top.z + 0.03));
    // Spiral inward, several loose turns lying on the sleepers, each strand at its own height.
    const turns = 2.2 + r() * 0.6;
    const phase0 = r() * Math.PI * 2;
    for (let i = 0; i <= 80; i++) {
      const u = i / 80;
      const a = phase0 + u * turns * Math.PI * 2;
      const rad = rig.cable.coilR * (1 - 0.55 * u) * (0.85 + r() * 0.1);
      pts.push(new V3(center.x + Math.cos(a) * rad * 1.15, 0.13 + 0.035 * s + 0.03 * Math.sin(a * 3), center.z + Math.sin(a) * rad * 0.8));
    }
    return resample(pts, C.spacing, C.segs);
  }

  function bake(scene, rig, proj, robot, track, colliders) {
    const C = rig.cable;
    for (const c of colliders) new BABYLON.PhysicsAggregate(c, BABYLON.PhysicsShapeType.BOX, { mass: 0, friction: 0.9, restitution: 0 }, scene);

    robot.pose(track.tipAt(0), true);
    const tip0 = robot.tipWorld();
    const strands = [];
    for (let s = 0; s < C.strands; s++) {
      const pts = coilPath(rig, proj, tip0, s);
      const bodies = pts.map((p, i) => {
        const m = BABYLON.MeshBuilder.CreateSphere('seg', { diameter: C.radius * 2, segments: 4 }, scene);
        m.position.copyFrom(p); m.isVisible = false;
        const agg = new BABYLON.PhysicsAggregate(m, BABYLON.PhysicsShapeType.SPHERE, { mass: 0.04, friction: 0.8, restitution: 0 }, scene);
        agg.body.setLinearDamping(0.6);
        agg.body.setAngularDamping(2);
        return agg;
      });
      for (let i = 1; i < bodies.length; i++) {
        const a = pts[i - 1], b = pts[i];
        const half = b.subtract(a).scale(0.5);
        const joint = new BABYLON.BallAndSocketConstraint(half, half.scale(-1), new V3(0, 1, 0), new V3(0, 1, 0), scene);
        bodies[i - 1].body.addConstraint(bodies[i].body, joint);
      }
      const held = bodies[0].body;
      held.setMotionType(BABYLON.PhysicsMotionType.ANIMATED);
      held.disablePreStep = false;
      strands.push({ bodies, offset: pts[0].subtract(tip0) });
    }

    const pe = scene.getPhysicsEngine();
    const DT = 1 / 96, SUB = 96 / FPS;
    let holding = true;
    function drive(f) {
      const h = track.holdAt(f);
      robot.pose(track.tipAt(f), h);
      const tip = robot.tipWorld();
      if (h) {
        for (const st of strands) st.bodies[0].transformNode.position.copyFrom(tip.add(st.offset));
      } else if (holding) {
        for (const st of strands) { st.bodies[0].body.setMotionType(BABYLON.PhysicsMotionType.DYNAMIC); st.bodies[0].body.disablePreStep = true; }
      }
      holding = h;
    }
    const step = () => pe._step(DT);

    // Settle: hang the strands from the frame-0 grip for 2 s so the coil drapes.
    for (let i = 0; i < 160; i++) { drive(0); step(); }

    const nSeg = C.segs;
    const frames = [];
    for (let f = 0; f <= LAST; f++) {
      const rec = new Float32Array(C.strands * nSeg * 3);
      let k = 0;
      for (const st of strands) for (const b of st.bodies) {
        const p = b.transformNode.position; rec[k++] = p.x; rec[k++] = p.y; rec[k++] = p.z;
      }
      frames.push(rec);
      if (f < LAST) for (let s = 0; s < SUB; s++) { drive(f + s / SUB); step(); }
    }
    // Physics is done: free it, keep only the recording.
    for (const st of strands) for (const b of st.bodies) { b.transformNode.dispose(); b.dispose(); }
    return { frames, strands: C.strands, nSeg };
  }


  // ---------------------------------------------------------------- actor: one arm + Havok cable
  function catenaryActor(scene, rig, proj, shadows, colliders) {
    const robot = buildRobot(scene, rig, proj, shadows);
    const track = makeTrack(rig, proj);
    let rec = null;
    const tubes = [];
    function strandPath(fr, s, tf, fr2) {
      const out = [];
      for (let i = 0; i < rec.nSeg; i++) {
        const k = (s * rec.nSeg + i) * 3;
        out.push(new V3(fr[k] + (fr2[k] - fr[k]) * tf, fr[k + 1] + (fr2[k + 1] - fr[k + 1]) * tf, fr[k + 2] + (fr2[k + 2] - fr[k + 2]) * tf));
      }
      return out;
    }
    const pathPts = [];
    for (let f = 0; f <= LAST; f += 0.5) pathPts.push(track.tipAt(f));
    return {
      bakeLabel: 'simulating 5 s of cable…',
      bake() {
        rec = bake(scene, rig, proj, robot, track, colliders);
        const cableM = mat(scene, 'cable-m', [0.05, 0.05, 0.06], 0.35);
        for (let s = 0; s < rec.strands; s++) {
          const t = BABYLON.MeshBuilder.CreateTube('cable', { path: strandPath(rec.frames[0], s, 0, rec.frames[0]), radius: rig.cable.radius, tessellation: 8, updatable: true }, scene);
          t.material = cableM; shadows.addShadowCaster(t); t.receiveShadows = true;
          tubes.push(t);
        }
        let reachWarn = 0;
        for (let f = 0; f <= LAST; f++) if (robot.pose(track.tipAt(f), true)) reachWarn++;
        return `${rec.strands}×${rec.nSeg} cable bodies` + (reachWarn ? ` (IK out of reach on ${reachWarn} frames)` : '');
      },
      keys: track.keys,
      paths: [pathPts],
      tips: () => [robot.tipWorld()],
      holdAt: (f) => track.holdAt(f),
      orbitTarget: new V3(-0.55, 0.75, 4.1),
      orbitWide: { radius: 7.5, beta: 1.2 },
      setFrame(f) {
        robot.pose(track.tipAt(f), track.holdAt(f));
        const i = Math.min(LAST - 1, Math.floor(f)), tf = f - i;
        for (let s = 0; s < rec.strands; s++) {
          tubes[s] = BABYLON.MeshBuilder.CreateTube(null, { path: strandPath(rec.frames[i], s, tf, rec.frames[i + 1]), radius: rig.cable.radius, instance: tubes[s] });
        }
      },
      exportFrame(f) {
        const tip = track.tipAt(f), hold = track.holdAt(f);
        robot.pose(tip, hold);
        return { tip: r4(tip), gripper: hold ? 'closed' : 'open', joints: robot.joints() };
      },
      exportMeta() { return { robot_base: r4(robot.root.position), arm: rig.arm }; },
    };
  }
  const r4 = (v) => [v.x, v.y, v.z].map((n) => +n.toFixed(4));

  // ---------------------------------------------------------------- scene: first-person corridor
  function buildCorridorScene(scene, proj, rig) {
    const C = rig.corridor;
    const air = new BABYLON.Color3(0.1, 0.13, 0.12);
    scene.clearColor = new BABYLON.Color4(air.r, air.g, air.b, 1);
    scene.fogMode = BABYLON.Scene.FOGMODE_EXP2; scene.fogDensity = 0.055; scene.fogColor = air;
    const hemi = new BABYLON.HemisphericLight('hemi', new V3(0, 1, 0), scene);
    hemi.intensity = 0.42; hemi.diffuse = new BABYLON.Color3(0.78, 0.9, 0.85); hemi.groundColor = new BABYLON.Color3(0.16, 0.17, 0.15);
    for (const z of [0.5, 3.5, 7, 11, 16, 22]) {
      const pl = new BABYLON.PointLight('strip', new V3(0, C.height - 0.15, z), scene);
      pl.diffuse = new BABYLON.Color3(0.82, 0.96, 0.9); pl.specular = new BABYLON.Color3(0.9, 1, 0.95);
      pl.intensity = 0.55; pl.range = 9;
    }
    const key = new BABYLON.DirectionalLight('key', new V3(0.05, -1, 0.35), scene);
    key.position = new V3(0, 6, -2); key.intensity = 0.28;
    const shadows = new BABYLON.ShadowGenerator(2048, key);
    shadows.usePercentageCloserFiltering = true; shadows.darkness = 0.45;

    const L = 44, zc = L / 2 - 1;
    const floorM = mat(scene, 'floor-m', [1, 1, 1], 0.55);
    floorM.diffuseTexture = speckleTexture(scene, 'floor-t', [0.24, 0.24, 0.21], 9000, 0.12, 5);
    floorM.diffuseTexture.uScale = 2; floorM.diffuseTexture.vScale = 30;
    floorM.specularPower = 70;
    const floor = BABYLON.MeshBuilder.CreateGround('floor', { width: C.halfW * 2, height: L }, scene);
    floor.position.z = zc; floor.material = floorM; floor.receiveShadows = true;
    const lineM = mat(scene, 'line-m', [0.55, 0.45, 0.14], 0.3);
    for (const sx of [-1, 1]) {
      const ln = BABYLON.MeshBuilder.CreateBox('line', { width: 0.08, height: 0.004, depth: L }, scene);
      ln.position.set(sx * C.lineX, 0.002, zc); ln.material = lineM; ln.receiveShadows = true;
    }
    const wallM = mat(scene, 'wall-m', [0.4, 0.48, 0.45], 0.35);
    wallM.specularPower = 24;
    const seamM = mat(scene, 'seam-m', [0.16, 0.19, 0.18]);
    const seam = BABYLON.MeshBuilder.CreateBox('seam', { width: 0.02, height: C.height, depth: 0.025 }, scene);
    seam.material = seamM; seam.isVisible = false;
    // Cutaway set: a wall (or the ceiling) hides itself whenever the camera is on its far side, so the
    // orbit camera can look in from outside the corridor.
    const cut = [];
    for (const sx of [-1, 1]) {
      const w = BABYLON.MeshBuilder.CreateBox('wall', { width: 0.06, height: C.height, depth: L }, scene);
      w.position.set(sx * (C.halfW + 0.03), C.height / 2, zc); w.material = wallM; w.receiveShadows = true;
      const parts = [w];
      for (let z = -1; z < L - 1; z += 0.9) { const m = seam.createInstance('s'); m.position.set(sx * (C.halfW - 0.005), C.height / 2, z); parts.push(m); }
      cut.push({ parts, hide: (p) => sx * p.x > C.halfW });
    }
    const ceil = BABYLON.MeshBuilder.CreateBox('ceil', { width: C.halfW * 2 + 0.2, height: 0.05, depth: L }, scene);
    ceil.position.set(0, C.height + 0.025, zc); ceil.material = mat(scene, 'ceil-m', [0.3, 0.36, 0.34]);
    cut.push({ parts: [ceil], hide: (p) => p.y > C.height });
    const stripM = new BABYLON.StandardMaterial('strip-m', scene);
    stripM.emissiveColor = new BABYLON.Color3(0.92, 1, 0.97); stripM.disableLighting = true;
    const strip = BABYLON.MeshBuilder.CreateBox('strip', { width: 0.12, height: 0.03, depth: L }, scene);
    strip.position.set(0, C.height - 0.02, zc); strip.material = stripM;
    const end = BABYLON.MeshBuilder.CreateBox('end', { width: C.halfW * 2, height: C.height, depth: 0.1 }, scene);
    end.position.set(0, C.height / 2, L - 1); end.material = mat(scene, 'end-m', [0.2, 0.24, 0.22]);
    // Puddle under the cylinder, and the second cylinder far down the corridor.
    const pud = BABYLON.MeshBuilder.CreateDisc('puddle', { radius: 0.75, tessellation: 40 }, scene);
    pud.rotation.x = Math.PI / 2; pud.scaling.y = 1.9;
    pud.position.copyFrom(proj.atY(rig.object.px[0], rig.object.px[1] + 30, 0.003));
    const pm = mat(scene, 'pud-m', [0.1, 0.11, 0.1], 1); pm.specularPower = 220; pm.alpha = 0.35;
    pud.material = pm; pud.receiveShadows = true;
    const far = BABYLON.MeshBuilder.CreateCylinder('far', { diameter: 0.34, height: 1.0, tessellation: 24 }, scene);
    far.rotation.z = Math.PI / 2; far.position.set(0.1, 0.17, 13);
    far.material = mat(scene, 'far-m', [0.7, 0.05, 0.04], 0.4);

    const colliders = [];
    const fc = BABYLON.MeshBuilder.CreateBox('floorC', { width: C.halfW * 2, height: 0.2, depth: 12 }, scene);
    fc.position.set(0, -0.1, 4); fc.isVisible = false; colliders.push(fc);
    const cutaway = (p) => { for (const c of cut) { const v = !c.hide(p); for (const m of c.parts) m.isVisible = v; } };
    return { shadows, colliders, cutaway };
  }

  // ---------------------------------------------------------------- actor: two first-person arms + Havok cylinder
  function ik2(S, T, L1, L2, pole) {
    const d = T.subtract(S);
    let dist = d.length();
    const reach = dist > L1 + L2 - 1e-3;
    dist = Math.min(dist, L1 + L2 - 1e-3);
    const dir = d.normalize();
    const a = (L1 * L1 - L2 * L2 + dist * dist) / (2 * dist);
    const h = Math.sqrt(Math.max(0, L1 * L1 - a * a));
    const p = pole.subtract(dir.scale(V3.Dot(pole, dir))).normalize();
    return { E: S.add(dir.scale(a)).add(p.scale(h)), W: S.add(dir.scale(dist)), reach };
  }
  function twoArmActor(scene, rig, proj, shadows, colliders) {
    const silver = mat(scene, 'silver', [0.6, 0.63, 0.64], 0.75); silver.specularPower = 40;
    const black = mat(scene, 'black', [0.05, 0.05, 0.06], 0.35);
    const cyl = (n, d, m) => { const c = BABYLON.MeshBuilder.CreateCylinder(n, { diameter: d, height: 1, tessellation: 28 }, scene); c.material = m; shadows.addShadowCaster(c); c.receiveShadows = true; return c; };
    const ball = (n, d, m) => { const b = BABYLON.MeshBuilder.CreateSphere(n, { diameter: d, segments: 16 }, scene); b.material = m; shadows.addShadowCaster(b); return b; };

    // Torso + head (behind the camera, so invisible in the clip view; seen when orbiting).
    const camPos = proj.origin;
    const torso = BABYLON.MeshBuilder.CreateBox('torso', { width: 0.62, height: 0.75, depth: 0.32 }, scene);
    torso.position.set(camPos.x, camPos.y - 0.42, camPos.z - 0.28); torso.material = silver; shadows.addShadowCaster(torso);
    const head = BABYLON.MeshBuilder.CreateBox('head', { width: 0.26, height: 0.2, depth: 0.24 }, scene);
    head.position.set(camPos.x, camPos.y + 0.02, camPos.z - 0.2); head.material = black;
    const hips = BABYLON.MeshBuilder.CreateCylinder('hips', { diameter: 0.3, height: 0.5, tessellation: 20 }, scene);
    hips.position.set(camPos.x, camPos.y - 1.03, camPos.z - 0.28); hips.material = black;

    const arms = rig.arms.map((A) => {
      const S = new V3(...A.shoulder);
      const track = makeTrackFrom(A.keys, proj);
      const upper = cyl('upper', 0.2, silver), fore = cyl('fore', 0.15, silver);
      const bands = [0.22, 0.55, 0.85].map(() => cyl('band', 0.165, black));
      const jS = ball('jS', 0.24, silver), jE = ball('jE', 0.2, black), jW = ball('jW', 0.14, black);
      jS.position.copyFrom(S);
      // Hand: palm + four two-segment fingers + thumb; local +Z = forearm direction.
      const hand = new BABYLON.TransformNode('hand', scene);
      hand.scaling.setAll(1.9);   // the clip's hands are about as wide as the cylinder
      const palm = BABYLON.MeshBuilder.CreateBox('palm', { width: 0.12, height: 0.05, depth: 0.13 }, scene);
      palm.parent = hand; palm.position.z = 0.06; palm.material = silver; shadows.addShadowCaster(palm);
      const fingers = [];
      for (let i = 0; i < 5; i++) {
        const thumb = i === 4;
        const root = new BABYLON.TransformNode('fr', scene); root.parent = hand;
        const side = A.name === 'left' ? 1 : -1;
        if (thumb) { root.position.set(side * 0.07, -0.01, 0.05); root.rotation.y = side * 0.9; }
        else root.position.set(-0.045 + i * 0.03, 0, 0.125);
        const s1 = BABYLON.MeshBuilder.CreateBox('f1', { width: 0.022, height: 0.022, depth: 0.05 }, scene);
        s1.parent = root; s1.position.z = 0.025; s1.material = black; shadows.addShadowCaster(s1);
        const knuckle = new BABYLON.TransformNode('fk', scene); knuckle.parent = root; knuckle.position.z = 0.05;
        const s2 = BABYLON.MeshBuilder.CreateBox('f2', { width: 0.02, height: 0.02, depth: 0.045 }, scene);
        s2.parent = knuckle; s2.position.z = 0.022; s2.material = black; shadows.addShadowCaster(s2);
        fingers.push({ root, knuckle });
      }
      let state = null;
      function pose(f) {
        const T = track.tipAt(f), hold = track.holdAt(f), pitch = track.pitchAt(f);
        const pole = new V3(...A.pole);
        const { E, W, reach } = ik2(S, T, A.L1, A.L2, pole);
        strut(upper, S, E); strut(fore, E, W);
        [0.22, 0.55, 0.85].forEach((t, i) => {
          const a = V3.Lerp(E, W, t - 0.03), b = V3.Lerp(E, W, t + 0.03); strut(bands[i], a, b);
        });
        jE.position.copyFrom(E); jW.position.copyFrom(W);
        const dir = W.subtract(E).normalize();
        // Hand points along the forearm, tipped toward the floor, then pitched by the keyed wrist pitch.
        const aim = dir.add(new V3(0, -0.55, 0)).normalize();
        hand.position.copyFrom(W);
        hand.lookAt(W.add(aim), 0, pitch, 0);
        const curl = hold ? 1.1 : 0.25;
        for (const fg of fingers) { fg.root.rotation.x = curl * 0.6; fg.knuckle.rotation.x = curl; }
        state = { S, E, W, hold, reach, pitch };
        return state;
      }
      return { A, track, pose, get state() { return state; }, hand };
    });

    // The object: a Havok cylinder lying along Z on the floor.
    const O = rig.object;
    const body = BABYLON.MeshBuilder.CreateCylinder('gas', { diameter: O.radius * 2, height: O.length, tessellation: 32 }, scene);
    const red = mat(scene, 'gas-m', [0.75, 0.04, 0.03], 0.6); red.specularPower = 50;
    body.material = red; shadows.addShadowCaster(body); body.receiveShadows = true;
    body.rotationQuaternion = BABYLON.Quaternion.RotationAxis(new V3(1, 0, 0), Math.PI / 2);
    body.position.copyFrom(proj.atY(O.px[0], O.px[1], O.radius));
    body.position.z += O.length * 0.3;
    let rec = null;

    // Weld frame: origin between the palms, X from left palm to right palm, tipped by the wrist pitch.
    function gripFrame(L, R) {
      const M = L.W.add(R.W).scale(0.5);
      const X = R.W.subtract(L.W).normalize();
      let Y = new V3(0, 1, 0); Y = Y.subtract(X.scale(V3.Dot(Y, X))).normalize();
      const Z = V3.Cross(X, Y);
      const q = BABYLON.Quaternion.RotationQuaternionFromAxis(X, Y, Z).multiply(BABYLON.Quaternion.RotationAxis(new V3(1, 0, 0), L.pitch));
      return BABYLON.Matrix.Compose(new V3(1, 1, 1), q, M);
    }
    const paths = arms.map((a) => { const pts = []; for (let f = 0; f <= LAST; f += 0.5) pts.push(a.track.tipAt(f)); return pts; });

    return {
      bakeLabel: 'simulating the cylinder…',
      bake() {
        for (const c of colliders) new BABYLON.PhysicsAggregate(c, BABYLON.PhysicsShapeType.BOX, { mass: 0, friction: 0.8 }, scene);
        const agg = new BABYLON.PhysicsAggregate(body, BABYLON.PhysicsShapeType.CYLINDER, { mass: O.mass, friction: 0.7, restitution: 0.05 }, scene);
        const pe = scene.getPhysicsEngine();
        const DT = 1 / 96, SUB = 96 / FPS;
        let welded = null;
        const both = (f) => arms.every((a) => a.track.holdAt(f));
        function drive(f) {
          const [L, R] = arms.map((a) => a.pose(f));
          if (both(f)) {
            const F = gripFrame(L, R);
            if (!welded) {
              welded = BABYLON.Matrix.Compose(body.scaling, body.rotationQuaternion, body.position).multiply(F.clone().invert());
              agg.body.setMotionType(BABYLON.PhysicsMotionType.ANIMATED);
              agg.body.setLinearVelocity(V3.Zero()); agg.body.setAngularVelocity(V3.Zero());
              agg.body.disablePreStep = false;
            }
            const Wm = welded.multiply(F);
            const sc = new V3(), q = new BABYLON.Quaternion(), t = new V3();
            Wm.decompose(sc, q, t);
            body.position.copyFrom(t); body.rotationQuaternion.copyFrom(q);
            return [t, q];
          } else if (welded) {
            welded = null; agg.body.setMotionType(BABYLON.PhysicsMotionType.DYNAMIC); agg.body.disablePreStep = true;
          }
          return null;
        }
        for (let i = 0; i < 48; i++) { drive(0); pe._step(DT); }
        const frames = [];
        for (let f = 0; f <= LAST; f++) {
          // While welded, record the grip pose itself (exact), not the solver's copy of it.
          const wp = drive(f);
          frames.push(wp ? [wp[0].clone(), wp[1].clone()] : [body.position.clone(), body.rotationQuaternion.clone()]);
          if (f < LAST) for (let s = 0; s < SUB; s++) { drive(f + s / SUB); pe._step(DT); }
        }
        agg.dispose();
        rec = frames;
        let reach = 0;
        for (let f = 0; f <= LAST; f++) for (const a of arms) if (a.pose(f).reach) reach++;
        return `1 rigid cylinder, 2 arms` + (reach ? ` (IK out of reach on ${reach} arm-frames)` : '');
      },
      keys: arms.flatMap((a) => a.track.keys),
      paths,
      tips: () => arms.map((a) => a.state.W),
      holdAt: (f) => arms.every((a) => a.track.holdAt(f)),
      orbitTarget: proj.atY(O.px[0], O.px[1], 0.3).scale(0.55).add(new V3(0, 0.35, 0)),
      orbitWide: { radius: 4.8, beta: 0.95 },
      setFrame(f) {
        for (const a of arms) a.pose(f);
        const i = Math.min(LAST - 1, Math.floor(f)), tf = f - i;
        body.position.copyFrom(V3.Lerp(rec[i][0], rec[i + 1][0], tf));
        body.rotationQuaternion.copyFrom(BABYLON.Quaternion.Slerp(rec[i][1], rec[i + 1][1], tf));
      },
      exportFrame(f) {
        const out = {};
        for (const a of arms) {
          const st = a.pose(f);
          const u = st.E.subtract(st.S), v = st.W.subtract(st.E);
          out[a.A.name] = {
            wrist: r4(st.W), elbow: r4(st.E), gripper: st.hold ? 'closed' : 'open',
            joints: {
              shoulder_yaw: +Math.atan2(u.x, u.z).toFixed(4),
              shoulder_pitch: +Math.asin(u.y / u.length()).toFixed(4),
              elbow: +Math.acos(Math.max(-1, Math.min(1, V3.Dot(u.normalize(), v.normalize())))).toFixed(4),
              wrist_pitch: +st.pitch.toFixed(4),
            },
          };
        }
        this.setFrame(curFrameRef.f);
        return out;
      },
      exportMeta() { return { arms: rig.arms.map((A) => ({ name: A.name, shoulder: A.shoulder, L1: A.L1, L2: A.L2 })), object: O }; },
    };
  }
  const curFrameRef = { f: 0 };

  // ---------------------------------------------------------------- main
  async function main() {
    const reg = await (await fetch('/sim/sims.json')).json();
    const qs = new URLSearchParams(location.search);
    const id = qs.get('scenario') || Object.keys(reg)[0];
    const cfg = reg[id];
    if (!cfg) { status(`no 3D replay for "${id}"`); return; }
    const rig = RIGS[cfg.rig];
    document.title = `3D replay · ${cfg.title}`;
    $('#title').textContent = cfg.title;
    $('#score').textContent = cfg.episode
      ? `judge ${cfg.score.toFixed(2)} · ${cfg.episode.replace('episode-', 'ep ')} · step ${cfg.step} · lane ${cfg.lane}`
      : (cfg.badge || 'probe clip');
    $('#action').textContent = cfg.action;
    $('#simlbl').textContent = rig.label;
    $('#wmlbl').textContent = cfg.episode ? 'PAN 2 clip · the winning branch' : 'PAN 2 clip · probe';
    $('#physnote').textContent = rig.physNote;
    const pick = $('#pick');
    for (const [k, v] of Object.entries(reg)) {
      const o = document.createElement('option'); o.value = k; o.textContent = v.title; o.selected = k === id; pick.appendChild(o);
    }
    pick.onchange = () => { location.search = `?scenario=${encodeURIComponent(pick.value)}`; };

    const video = $('#vid');
    video.src = `/cache/${cfg.clip}/output.mp4`;
    video.loop = true;

    const canvas = $('#render-canvas');
    const engine = new BABYLON.Engine(canvas, true, { preserveDrawingBuffer: true, stencil: true });
    const scene = new BABYLON.Scene(engine);

    const cam = new BABYLON.UniversalCamera('cam', new V3(...rig.cam.pos), scene);
    cam.rotation.set(rig.cam.pitch, rig.cam.yaw, 0);
    cam.fov = rig.cam.fovDeg * Math.PI / 180;
    cam.fovMode = BABYLON.Camera.FOVMODE_VERTICAL_FIXED;
    cam.minZ = 0.05; cam.maxZ = 400;
    cam.computeWorldMatrix(true);
    const proj = makeProjector(cam);
    const home = { pos: cam.position.clone(), rot: cam.rotation.clone() };
    const homeVP = cam.getViewMatrix(true).multiply(cam.getProjectionMatrix(true)).clone();

    const { shadows, colliders, cutaway } = rig.build(scene, proj, rig);
    const actor = rig.actor(scene, rig, proj, shadows, colliders);

    status('loading Havok…');
    const hk = await HavokPhysics();
    scene.enablePhysics(new V3(0, -9.81, 0), new BABYLON.HavokPlugin(true, hk));
    status(actor.bakeLabel);
    await new Promise((r) => setTimeout(r, 30));
    const t0 = performance.now();
    const bakeNote = actor.bake();
    const bakeMs = performance.now() - t0;
    scene.physicsEnabled = false;

    // The command path(s): where each gripper goes, frame by frame. This is what a real arm would track.
    const glow = (name, rgb) => { const m = new BABYLON.StandardMaterial(name, scene); m.emissiveColor = new BABYLON.Color3(...rgb); m.disableLighting = true; return m; };
    const pathM = glow('path-m', [0.24, 0.88, 1]);
    const pathTubes = actor.paths.map((pts) => { const t = BABYLON.MeshBuilder.CreateTube('path', { path: pts, radius: 0.011, tessellation: 8 }, scene); t.material = pathM; return t; });
    const keyHold = glow('key-hold', [0.95, 0.69, 0.2]), keyFree = glow('key-free', [0.45, 0.45, 0.45]);
    const keyMeshes = actor.keys.map((k) => {
      const m = BABYLON.MeshBuilder.CreateSphere('key', { diameter: 0.06, segments: 8 }, scene);
      m.position.copyFrom(k.p); m.material = k.hold ? keyHold : keyFree; return m;
    });
    const setPathVisible = (v) => { pathTubes.concat(keyMeshes).forEach((m) => { m.isVisible = v; }); };

    // Orbit camera: starts exactly at the matched view, then circles the action.
    const arc = new BABYLON.ArcRotateCamera('orbit', 0, 1.2, 6, actor.orbitTarget, scene);
    arc.fov = Math.min(cam.fov, 0.9); arc.minZ = 0.05; arc.maxZ = 400;
    arc.lowerRadiusLimit = 1.2; arc.upperRadiusLimit = 14; arc.upperBetaLimit = 1.52; arc.wheelPrecision = 60;
    let orbiting = false, spin = true;
    canvas.addEventListener('pointerdown', () => { spin = false; });

    let curF = 0;
    function setFrame(f) {
      curF = Math.max(0, Math.min(LAST, f));
      curFrameRef.f = curF;
      actor.setFrame(curF);
      $('#scrub').value = curF;
      $('#flabel').textContent = `f ${curF.toFixed(0).padStart(3)} / ${LAST} · ${(curF / FPS).toFixed(2)} s · ${actor.holdAt(curF) ? 'gripping' : 'open'}`;
    }
    setFrame(0);

    // Marks on the video: keyed points (amber) and where the sim's grippers actually are (cyan).
    const mk = $('#marks').getContext('2d');
    function drawMarks() {
      mk.clearRect(0, 0, W, H);
      if (!$('#keys').checked) return;
      mk.lineWidth = 2;
      for (const k of actor.keys) {
        mk.fillStyle = k.hold ? '#f2b134' : 'rgba(242,177,52,0.45)';
        mk.beginPath(); mk.arc(k.px[0], k.px[1], 6, 0, Math.PI * 2); mk.fill();
      }
      mk.strokeStyle = '#3ee0ff';
      for (const t of actor.tips()) {
        const [x, y] = toPixels(homeVP, t);
        mk.beginPath(); mk.arc(x, y, 13, 0, Math.PI * 2); mk.moveTo(x - 20, y); mk.lineTo(x + 20, y); mk.moveTo(x, y - 20); mk.lineTo(x, y + 20); mk.stroke();
      }
    }
    const ov = $('#overlay').getContext('2d');
    function drawOverlay() {
      ov.clearRect(0, 0, W, H);
      if (!$('#ov').checked || orbiting || video.readyState < 2) return;
      ov.globalAlpha = +$('#ovop').value;
      ov.drawImage(video, 0, 0, W, H);
      ov.globalAlpha = 1;
    }

    // Transport: the video is the clock.
    const playBtn = $('#play');
    playBtn.onclick = () => {
      if (video.paused) { video.play(); playBtn.textContent = '❚❚ Pause'; } else { video.pause(); playBtn.textContent = '▶ Play'; }
    };
    $('#scrub').oninput = (e) => {
      video.pause(); playBtn.textContent = '▶ Play';
      const f = +e.target.value;
      video.currentTime = Math.min(video.duration || 5, (f + 0.5) / FPS);
      setFrame(f);
    };
    video.addEventListener('seeked', () => { if (video.paused) drawOverlay(); });
    $('#orbit').onchange = (e) => {
      orbiting = e.target.checked;
      if (orbiting) {
        arc.setPosition(home.pos.clone());
        spin = true;
        scene.activeCamera = arc; arc.attachControl(canvas, true);
      } else {
        arc.detachControl(); scene.activeCamera = cam;
      }
    };
    $('#path').onchange = (e) => setPathVisible(e.target.checked);

    // Export the keyed motion as a per-frame command stream (poses + joint angles + gripper).
    $('#export').onclick = () => {
      const frames = [];
      for (let f = 0; f <= LAST; f++) frames.push({ f, t: +(f / FPS).toFixed(4), ...actor.exportFrame(f) });
      setFrame(curF);
      const out = {
        scenario: id, clip: cfg.clip, episode: cfg.episode || null, step: cfg.step ?? null, lane: cfg.lane || null, judge: cfg.score ?? null, action: cfg.action,
        units: { length: 'm', angle: 'rad', time: 's' },
        frame: 'world: Y up, origin on the floor below the clip camera, +Z into the scene',
        ...actor.exportMeta(), fps: FPS, frames,
      };
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(out, null, 1)], { type: 'application/json' }));
      a.download = `${id}-trajectory.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };

    engine.runRenderLoop(() => {
      if (!video.paused) setFrame(Math.min(LAST, video.currentTime * FPS));
      if (orbiting && spin) {
        const dt = engine.getDeltaTime() / 1000, k = Math.min(1, dt * 1.2), wide = actor.orbitWide;
        arc.alpha += dt * 0.32;
        if (wide) { arc.radius += (wide.radius - arc.radius) * k; arc.beta += (wide.beta - arc.beta) * k; }
      }
      if (cutaway) cutaway(scene.activeCamera.position);
      scene.render();
      drawMarks();
      drawOverlay();
    });
    window.addEventListener('resize', () => engine.resize());

    $('#diag').textContent = ` Baked ${bakeNote} × ${LAST + 1} frames in ${bakeMs.toFixed(0)} ms.`;
    status('ready');
    window.SIM = { scene, cam, arc, actor, setFrame, proj, rig };
  }

  main().catch((e) => { console.error(e); status('error: ' + e.message); });
})();
