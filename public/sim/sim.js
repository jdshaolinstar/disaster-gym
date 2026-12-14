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
  function makeTrack(rig, proj) {
    const keys = rig.keys.map((k) => ({ f: k.f, hold: k.hold, p: proj.atZ(k.px[0], k.px[1], k.z), px: k.px }));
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
    return { keys, tipAt, holdAt };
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
    $('#score').textContent = `judge ${cfg.score.toFixed(2)} · ${cfg.episode.replace('episode-', 'ep ')} · step ${cfg.step} · lane ${cfg.lane}`;
    $('#action').textContent = cfg.action;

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
    cam.speed = 0.15; cam.angularSensibility = 4000;
    cam.computeWorldMatrix(true);
    const proj = makeProjector(cam);
    const home = { pos: cam.position.clone(), rot: cam.rotation.clone() };
    const homeVP = cam.getViewMatrix(true).multiply(cam.getProjectionMatrix(true)).clone();

    const { shadows, colliders } = rig.build(scene, proj);
    const robot = buildRobot(scene, rig, proj, shadows);
    const track = makeTrack(rig, proj);

    status('loading Havok…');
    const hk = await HavokPhysics();
    scene.enablePhysics(new V3(0, -9.81, 0), new BABYLON.HavokPlugin(true, hk));
    status('simulating 5 s of cable…');
    await new Promise((r) => setTimeout(r, 30));
    const t0 = performance.now();
    const rec = bake(scene, rig, proj, robot, track, colliders);
    const bakeMs = performance.now() - t0;
    scene.physicsEnabled = false;

    // Cable tubes, rebuilt in place from the recording.
    const cableM = mat(scene, 'cable-m', [0.05, 0.05, 0.06], 0.35);
    const tubes = [];
    function strandPath(fr, s, tf, fr2) {
      const out = [];
      for (let i = 0; i < rec.nSeg; i++) {
        const k = (s * rec.nSeg + i) * 3;
        out.push(new V3(
          fr[k] + (fr2[k] - fr[k]) * tf,
          fr[k + 1] + (fr2[k + 1] - fr[k + 1]) * tf,
          fr[k + 2] + (fr2[k + 2] - fr[k + 2]) * tf));
      }
      return out;
    }
    for (let s = 0; s < rec.strands; s++) {
      const path = strandPath(rec.frames[0], s, 0, rec.frames[0]);
      const t = BABYLON.MeshBuilder.CreateTube('cable', { path, radius: rig.cable.radius, tessellation: 8, updatable: true }, scene);
      t.material = cableM; shadows.addShadowCaster(t); t.receiveShadows = true;
      tubes.push(t);
    }

    let reachWarn = 0;
    for (let f = 0; f <= LAST; f++) if (robot.pose(track.tipAt(f), true)) reachWarn++;

    // The command path: where the gripper goes, frame by frame. This is what a real arm would track.
    const glow = (name, rgb) => { const m = new BABYLON.StandardMaterial(name, scene); m.emissiveColor = new BABYLON.Color3(...rgb); m.disableLighting = true; return m; };
    const pathPts = [];
    for (let f = 0; f <= LAST; f += 0.5) pathPts.push(track.tipAt(f));
    const pathTube = BABYLON.MeshBuilder.CreateTube('path', { path: pathPts, radius: 0.011, tessellation: 8 }, scene);
    pathTube.material = glow('path-m', [0.24, 0.88, 1]);
    const keyHold = glow('key-hold', [0.95, 0.69, 0.2]), keyFree = glow('key-free', [0.45, 0.45, 0.45]);
    const keyMeshes = track.keys.map((k) => {
      const m = BABYLON.MeshBuilder.CreateSphere('key', { diameter: 0.06, segments: 8 }, scene);
      m.position.copyFrom(k.p); m.material = k.hold ? keyHold : keyFree; return m;
    });
    const setPathVisible = (v) => { pathTube.isVisible = v; keyMeshes.forEach((m) => { m.isVisible = v; }); };

    // Orbit camera: starts exactly at the matched view, then circles the action.
    const arc = new BABYLON.ArcRotateCamera('orbit', 0, 1.2, 6, new V3(-0.55, 0.75, 4.1), scene);
    arc.fov = cam.fov; arc.minZ = 0.05; arc.maxZ = 400;
    arc.lowerRadiusLimit = 2; arc.upperRadiusLimit = 14; arc.upperBetaLimit = 1.52; arc.wheelPrecision = 60;
    let orbiting = false, spin = true;
    canvas.addEventListener('pointerdown', () => { spin = false; });

    let curF = 0;
    function setFrame(f) {
      curF = Math.max(0, Math.min(LAST, f));
      robot.pose(track.tipAt(curF), track.holdAt(curF));
      const i = Math.min(LAST - 1, Math.floor(curF)), tf = curF - i;
      for (let s = 0; s < rec.strands; s++) {
        const path = strandPath(rec.frames[i], s, tf, rec.frames[i + 1]);
        tubes[s] = BABYLON.MeshBuilder.CreateTube(null, { path, radius: rig.cable.radius, instance: tubes[s] });
      }
      $('#scrub').value = curF;
      $('#flabel').textContent = `f ${curF.toFixed(0).padStart(3)} / ${LAST} · ${(curF / FPS).toFixed(2)} s · ${track.holdAt(curF) ? 'gripping' : 'released'}`;
    }
    setFrame(0);

    // Marks on the video: keyed points (amber) and the sim's actual fingertip (cyan).
    const mk = $('#marks').getContext('2d');
    function drawMarks() {
      mk.clearRect(0, 0, W, H);
      if (!$('#keys').checked) return;
      mk.lineWidth = 2;
      for (const k of track.keys) {
        mk.fillStyle = k.hold ? '#f2b134' : 'rgba(242,177,52,0.45)';
        mk.beginPath(); mk.arc(k.px[0], k.px[1], 6, 0, Math.PI * 2); mk.fill();
      }
      const [x, y] = toPixels(homeVP, robot.tipWorld());
      mk.strokeStyle = '#3ee0ff';
      mk.beginPath(); mk.arc(x, y, 13, 0, Math.PI * 2); mk.moveTo(x - 20, y); mk.lineTo(x + 20, y); mk.moveTo(x, y - 20); mk.lineTo(x, y + 20); mk.stroke();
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

    // Export the keyed motion as a per-frame command stream (tip pose + joint angles + gripper).
    $('#export').onclick = () => {
      const frames = [];
      for (let f = 0; f <= LAST; f++) {
        const tip = track.tipAt(f), hold = track.holdAt(f);
        robot.pose(tip, hold);
        frames.push({ f, t: +(f / FPS).toFixed(4), tip: [tip.x, tip.y, tip.z].map((v) => +v.toFixed(4)), gripper: hold ? 'closed' : 'open', joints: robot.joints() });
      }
      setFrame(curF);
      const rp = robot.root.position;
      const out = {
        scenario: id, clip: cfg.clip, episode: cfg.episode, step: cfg.step, lane: cfg.lane, judge: cfg.score, action: cfg.action,
        units: { length: 'm', angle: 'rad', time: 's' },
        frame: 'world: Y up, origin on the ground below the clip camera, +Z into the scene',
        robot_base: [rp.x, rp.y, rp.z].map((v) => +v.toFixed(4)),
        arm: rig.arm, fps: FPS, frames,
      };
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(out, null, 1)], { type: 'application/json' }));
      a.download = `${id}-trajectory.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };

    engine.runRenderLoop(() => {
      if (!video.paused) setFrame(Math.min(LAST, video.currentTime * FPS));
      if (orbiting && spin) arc.alpha += engine.getDeltaTime() / 1000 * 0.32;
      scene.render();
      drawMarks();
      drawOverlay();
    });
    window.addEventListener('resize', () => engine.resize());

    $('#diag').textContent = ` Baked ${rec.strands}×${rec.nSeg} cable bodies × ${LAST + 1} frames in ${bakeMs.toFixed(0)} ms` +
      (reachWarn ? ` · IK out of reach on ${reachWarn} frames.` : '.');
    status('ready');
    window.SIM = { scene, cam, arc, robot, track, rec, setFrame, proj, rig };
  }

  main().catch((e) => { console.error(e); status('error: ' + e.message); });
})();
