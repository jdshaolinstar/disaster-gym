// Disaster Gym — library + episode UI (T0–T4). No build step.
const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const state = {
  health: null,
  scenarios: [],
  selected: null,
  episode: null,
  running: false,
  forcedWinner: null, // human override: action index
};

function setStatus(t) { $('#status').textContent = t; }
function llmModel() { return $('#set-model').value.trim() || undefined; }

// ---------- boot ----------

async function boot() {
  try {
    const h = await (await fetch('/api/health')).json();
    state.health = h;
    $('#health').textContent =
      `reactor ${h.reactor ? '●' : '○'} · llm ${h.llm || 'none — human-pick'}`;
    if (h.llmModel) $('#set-model').placeholder = h.llmModel + ' (server default)';
    if (!h.llm) {
      const n = $('#judge-note');
      n.hidden = false;
      n.textContent = 'No LLM key on server: branch actions use templates and YOU pick the winner by clicking a branch. Add RUNWARE_API_KEY (or ANTHROPIC_/OPENAI_API_KEY) to .env + restart to unlock the LLM proposer, raw-freeze, and VLM judge.';
      $('#set-raw').checked = false;
      $('#set-raw').disabled = true;
    }
  } catch (e) {
    $('#health').textContent = 'server unreachable';
  }
  await reloadScenarios();
  $('#back-btn').onclick = () => show('library');
  $('#run-btn').onclick = runEpisode;
  $('#export-btn').onclick = exportEpisode;
  $('#upload-input').onchange = uploadIncident;
}

function show(which) {
  $('#library-view').hidden = which !== 'library';
  $('#episode-view').hidden = which !== 'episode';
}

async function reloadScenarios() {
  const db = await (await fetch('/api/scenarios')).json();
  state.scenarios = db.scenarios || [];
  const grid = $('#scenario-grid');
  grid.innerHTML = '';
  if (!state.scenarios.length) {
    grid.innerHTML = '<p class="hint">No scenarios yet. Pre-render one in the <a href="/babylon/">3D rig</a> or upload a photo below.</p>';
  }
  for (const s of state.scenarios) {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `<img src="${s.image}" alt=""><div class="cap"><b></b>` +
      `<span class="badge">${s.source}</span><span class="badge">${s.difficulty}</span></div>`;
    card.querySelector('b').textContent = s.name;
    card.onclick = () => selectScenario(s);
    grid.appendChild(card);
  }
}

function selectScenario(s) {
  state.selected = s;
  state.episode = null;
  state.forcedWinner = null;
  $('#ep-thumb').src = s.image;
  $('#ep-title').textContent = s.name;
  $('#ep-meta').textContent = `${s.source} · ${s.difficulty}`;
  $('#strip-a').innerHTML = '';
  $('#strip-b').innerHTML = '';
  $('#fan-b').innerHTML = '';
  $('#branch-detail').hidden = true;
  $('#score-a').textContent = '';
  $('#score-b').textContent = '';
  setStatus('idle');
  show('episode');
}

async function uploadIncident(e) {
  const f = e.target.files[0];
  if (!f) return;
  const name = $('#upload-name').value.trim() || 'Field photo';
  const dataUrl = await new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(f);
  });
  const rec = await (await fetch('/api/scenarios', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, difficulty: 'field', source: 'Photo', imageDataUrl: dataUrl }),
  })).json();
  if (rec.error) return alert('upload failed: ' + rec.error);
  await reloadScenarios();
  e.target.value = '';
}

// ---------- Reactor helpers ----------

async function uploadImageFromUrl(url, name) {
  const blob = await (await fetch(url)).blob();
  const mime = blob.type || 'image/png';
  const dataUrl = await new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(blob);
  });
  const dataBase64 = String(dataUrl).split(',')[1];
  const out = await (await fetch('/api/upload-image', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mime, dataBase64 }),
  })).json();
  if (out.error) throw new Error('upload: ' + out.error);
  return out.file_id;
}

async function submitClip({ prompt, seconds, seed, starting_frame, prompt_mode }) {
  const out = await (await fetch('/api/generations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, seconds, seed, starting_frame, prompt_mode }),
  })).json();
  if (out.error) throw new Error('submit: ' + out.error);
  return out.id;
}

async function pollClip(id) {
  for (let i = 0; i < 100; i++) {
    const r = await (await fetch(`/api/generations/${id}`)).json();
    if (r.error) throw new Error('poll: ' + r.error);
    if (r.status === 'succeeded') return r;
    if (r.status === 'failed') throw new Error('generation failed: ' + id);
    await sleep(5000);
  }
  throw new Error('poll timeout: ' + id);
}

// ---------- LLM helpers ----------

function stripFences(t) {
  return String(t || '').replace(/```[a-z]*\n?/gi, '').replace(/```/g, '').trim();
}

async function proposeActions(goal, k, sceneHint) {
  if (!state.health || !state.health.llm) {
    // Template fallback: plausible + distinct, explicitly NOT ranked. Human picks.
    return [
      `A robot gripper approaches the main hazard from the left side and grasps it firmly. The camera holds steady. Goal context: ${goal}`,
      `A robot gripper approaches the main hazard from above, repositions its wrist, then grasps it. The camera holds steady. Goal context: ${goal}`,
      `A robot gripper approaches the main hazard from the right side, slowly and carefully, then grasps it. The camera holds steady. Goal context: ${goal}`,
      `A robot gripper first clears nearby debris with a sweeping motion, then approaches the main hazard and grasps it. The camera holds steady. Goal context: ${goal}`,
      `A robot gripper braces against a stable surface, then reaches for the main hazard with a slow controlled motion. The camera holds steady. Goal context: ${goal}`,
      `A robot gripper nudges the main hazard gently to test stability before committing to a full grasp. The camera holds steady. Goal context: ${goal}`,
    ].slice(0, k);
  }
  const sys = 'You propose distinct robot actions for a world-model simulation. ' +
    'Rules: one continuous take, one actor, one action, one fixed camera, ending in a clear result. ' +
    'No cuts, no location changes, no sound. 5 seconds = one or two beats. ' +
    'Reply with json only, exactly {"actions": ["...", ...]} with one sentence per string.';
  const out = await (await fetch('/api/llm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: llmModel(),
      system: sys,
      maxTokens: 1500,
      parts: [{ text: `GOAL: ${goal}\nSCENE: ${sceneHint}\nPropose ${k} plausible, DISTINCT next actions, each one sentence. Do NOT rank them.` }],
      jsonSchema: {
        name: 'actions',
        schema: {
          type: 'object',
          properties: { actions: { type: 'array', items: { type: 'string' } } },
          required: ['actions'],
          additionalProperties: false,
        },
      },
    }),
  })).json();
  if (out.error) throw new Error('propose: ' + out.error);
  const arr = parseJsonPayload(out.text, 'actions', 'propose');
  if (!Array.isArray(arr) || arr.length < k) throw new Error(`proposer returned ${Array.isArray(arr) ? arr.length : 'non-array'}, need ${k}. Hit Run again.`);
  return arr.slice(0, k).map(String);
}

function parseJsonPayload(text, key, what) {
  // Constrained path returns {"<key>": [...]}; accept a bare array too (fallback providers).
  const clean = stripFences(text);
  const spans = [];
  const bs = clean.indexOf('[');
  const be = clean.lastIndexOf(']');
  if (bs >= 0 && be > bs) spans.push(clean.slice(bs, be + 1));
  const os = clean.indexOf('{');
  const oe = clean.lastIndexOf('}');
  if (os >= 0 && oe > os) spans.push(clean.slice(os, oe + 1));
  for (const span of [clean, ...spans]) {
    try {
      const v = JSON.parse(span);
      if (Array.isArray(v)) return v;
      if (v && Array.isArray(v[key])) return v[key];
      if (v && key === 'variants' && Array.isArray(v.events)) return [v.events];
    } catch { /* try next span */ }
  }
  console.error(`[${what}] unparseable LLM output:`, clean.slice(0, 1500));
  throw new Error(`${what}: LLM returned malformed JSON (len ${clean.length}, ` +
    `tail …${clean.slice(-160)}). Just hit Run again.`);
}

function parseJsonArray(text, what) {
  const v = parseJsonPayload(text, '__array__', what);
  if (!Array.isArray(v)) throw new Error(`${what}: expected a JSON array. Hit Run again.`);
  return v;
}

async function mutateCaptionEvents(baseCaption, goal, actions) {
  // Ask the LLM for ONLY the replacement events arrays (small), then splice them
  // into clones of the base caption here. This enforces byte-identical frozen
  // fields and avoids truncated giant outputs.
  if (!baseCaption || !Array.isArray(baseCaption.events)) {
    throw new Error('mutate: base caption has no events array (keys: ' +
      Object.keys(baseCaption || {}).join(',') + ')');
  }
  const sys = 'You edit PAN2 raw captions. I give you a BASE caption and K actions. ' +
    'For EACH action, output ONLY the replacement value of the caption events array. ' +
    'Reply with json only, exactly {"variants": [...]} with K elements in action order; ' +
    'each element is the events array for that action (a json array of event objects).';
  const out = await (await fetch('/api/llm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: llmModel(),
      system: sys,
      maxTokens: 12000,
      parts: [{ text: `GOAL: ${goal}\nBASE CAPTION:\n${JSON.stringify(baseCaption)}\nACTIONS:\n${actions.map((a, i) => `${i + 1}. ${a}`).join('\n')}\nReturn {"variants": [...]} now.` }],
      jsonSchema: {
        name: 'variants',
        schema: {
          type: 'object',
          properties: { variants: { type: 'array', items: { type: 'array', items: {} } } },
          required: ['variants'],
          additionalProperties: false,
        },
      },
    }),
  })).json();
  if (out.error) throw new Error('mutate: ' + out.error);
  const arr = parseJsonPayload(out.text, 'variants', 'mutate');
  if (!Array.isArray(arr) || arr.length < actions.length) {
    throw new Error(`mutate: got ${Array.isArray(arr) ? arr.length : 'non-array'} variants, need ${actions.length}. Hit Run again.`);
  }
  return arr.slice(0, actions.length).map((item, i) => {
    const events = Array.isArray(item) ? item : item && item.events;
    if (!Array.isArray(events)) throw new Error(`mutate: variant ${i + 1} has no events array. Hit Run again.`);
    const v = JSON.parse(JSON.stringify(baseCaption));
    v.events = events;
    return v;
  });
}

async function scoreClip(goal, action, startPath, endPath) {
  const out = await (await fetch('/api/score', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: llmModel(), goal, action, startPath, endPath }),
  })).json();
  if (out.error) throw new Error('score: ' + out.error);
  return out; // { score, rationale, provider }
}

function asCaptionObject(caption) {
  if (!caption) return null;
  if (typeof caption === 'object') return caption;
  try { return JSON.parse(caption); } catch { return null; }
}

// ---------- episode run (T0–T3) ----------

function settings() {
  return {
    k: Math.max(2, Math.min(6, parseInt($('#set-k').value, 10) || 4)),
    seeds: String($('#set-seeds').value).split(',').map((x) => parseInt(x.trim(), 10)).filter((x) => Number.isFinite(x) && x >= 0).slice(0, 4),
    heldout: parseInt($('#set-heldout').value, 10) || 0,
    steps: Math.max(1, Math.min(5, parseInt($('#set-steps').value, 10) || 3)),
    secs: Math.max(5, Math.min(20, parseInt($('#set-secs').value, 10) || 5)),
    ab: $('#set-ab').checked,
    rawFreeze: $('#set-raw').checked && !$('#set-raw').disabled,
  };
}

function videoEl(src) {
  const v = document.createElement('video');
  v.src = src;
  v.controls = true;
  v.loop = true;
  v.muted = true;
  v.playsInline = true;
  v.oncanplay = () => v.play().catch(() => {});
  return v;
}

function renderStep(lane, stepIdx, clip, label) {
  const strip = lane === 'A' ? $('#strip-a') : $('#strip-b');
  let cell = strip.children[stepIdx];
  if (!cell) {
    cell = document.createElement('div');
    cell.className = 'step';
    strip.appendChild(cell);
  }
  cell.innerHTML = '';
  cell.appendChild(videoEl(clip.cache.video));
  const lab = document.createElement('div');
  lab.className = 'lab';
  lab.textContent = label;
  cell.appendChild(lab);
}

function renderFan(stepRec) {
  const fan = $('#fan-b');
  fan.innerHTML = '';
  stepRec.branches.forEach((b, i) => {
    const d = document.createElement('div');
    d.className = 'branch' + (i === stepRec.winner ? ' winner' : '');
    d.appendChild(videoEl(b[0].cache.video));
    const lab = document.createElement('div');
    lab.className = 'blab';
    const mean = b.mean == null ? '—' : b.mean.toFixed(2);
    lab.innerHTML = `action ${i + 1} · <span class="bscore">${mean}</span>${i === stepRec.winner ? ' ✓' : ''}`;
    d.appendChild(lab);
    d.onclick = () => showBranch(stepRec, i);
    fan.appendChild(d);
  });
}

function showBranch(stepRec, i) {
  const b = stepRec.branches[i];
  const el = $('#branch-detail');
  el.hidden = false;
  const lines = [
    `ACTION ${i + 1}${i === stepRec.winner ? ' (WINNER)' : ''}`,
    b.action,
    '',
    ...b.map((r, s) => `seed ${r.seed}: score ${r.score == null ? '—' : r.score.toFixed(2)}${r.rationale ? ' — ' + r.rationale : ''}`),
    `mean: ${b.mean == null ? '— (human-pick mode)' : b.mean.toFixed(2)}`,
  ];
  const cap = b[0].clip && b[0].clip.caption;
  if (cap) lines.push('', 'caption (truncated):', JSON.stringify(cap).slice(0, 600) + '…');
  el.textContent = lines.join('\n');
  const btn = document.createElement('button');
  btn.className = 'btn primary';
  btn.textContent = 'Force this as winner (human pick)';
  btn.onclick = () => {
    stepRec.winner = i;
    state.forcedWinner = i;
    renderFan(stepRec);
    setStatus(`human override: action ${i + 1} forced as winner for this step`);
  };
  el.appendChild(document.createElement('br'));
  el.appendChild(btn);
  el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function runEpisode() {
  if (state.running || !state.selected) return;
  state.running = true;
  $('#run-btn').disabled = true;
  try {
    const s = settings();
    if (!s.seeds.length) s.seeds = [11];
    const goal = $('#goal-input').value.trim() || 'Make progress safely.';
    const ep = {
      scenario: state.selected, goal, settings: s, steps: [],
      started: new Date().toISOString(),
    };
    state.episode = ep;
    $('#strip-a').innerHTML = '';
    $('#strip-b').innerHTML = '';
    $('#fan-b').innerHTML = '';
    $('#branch-detail').hidden = true;

    // S0 shared start image → one upload, reused by both lanes at step 0.
    setStatus('uploading start frame…');
    let startA = await uploadImageFromUrl(state.selected.image, 's0.png');
    let startB = startA;
    let startPathA = state.selected.image;
    let startPathB = state.selected.image;

    for (let n = 0; n < s.steps; n++) {
      setStatus(`step ${n + 1}/${s.steps}: proposing ${s.k} actions…`);
      const actions = await proposeActions(goal, s.k, state.selected.name);
      const stepRec = { n, actions, branches: [], winner: 0, execA: null, execB: null };

      // B rehearses: K actions × S seeds.
      let branchPrompts = actions;
      let promptMode = 'rewrite';
      if (s.rawFreeze) {
        setStatus(`step ${n + 1}: rewrite-once to freeze base caption…`);
        const baseId = await submitClip({
          prompt: `Establishing view of the scene. The camera holds steady. Goal context: ${goal}`,
          seconds: 5, seed: s.seeds[0], starting_frame: startB, prompt_mode: 'rewrite',
        });
        const base = await pollClip(baseId);
        const capObj = asCaptionObject(base.clip && base.clip.caption);
        if (!capObj) throw new Error('could not extract base caption (raw-freeze off and retry)');
        if (base.clip && base.clip.rewrite_status === 'fallback_raw') {
          throw new Error('base caption rewrite failed (fallback_raw) — retry the step');
        }
        setStatus(`step ${n + 1}: mutating events × ${s.k}…`);
        const variants = await mutateCaptionEvents(capObj, goal, actions);
        branchPrompts = variants.map((v) => JSON.stringify(v));
        promptMode = 'raw';
      }

      setStatus(`step ${n + 1}: imagining ${s.k}×${s.seeds.length} futures (parallel)…`);
      const jobs = [];
      for (let k = 0; k < s.k; k++) {
        for (const seed of s.seeds) jobs.push({ k, seed });
      }
      // Staggered submits: Reactor allows ~3 back-to-back creates, then 429s.
      // Polling stays fully parallel — only the creates are spaced out.
      const ids = [];
      for (const j of jobs) {
        const id = await submitClip({ prompt: branchPrompts[j.k], seconds: s.secs, seed: j.seed, starting_frame: startB, prompt_mode: promptMode });
        ids.push({ ...j, id });
        await sleep(700);
      }
      const clips = await Promise.all(ids.map(async (j) => ({ ...j, rec: await pollClip(j.id) })));

      // Score per (action, seed); mean across seeds.
      for (let k = 0; k < s.k; k++) {
        const group = clips.filter((c) => c.k === k).map((c) => ({
          seed: c.seed, id: c.id, cache: c.rec.cache, clip: c.rec.clip,
          action: actions[k], score: null, rationale: null,
        }));
        group.action = actions[k];
        if (state.health && state.health.llm) {
          setStatus(`step ${n + 1}: scoring action ${k + 1}/${s.k}…`);
          for (const g of group) {
            try {
              const sc = await scoreClip(goal, actions[k], startPathB, g.cache.lastFrame);
              g.score = sc.score;
              g.rationale = sc.rationale;
            } catch (e) {
              g.rationale = 'score failed: ' + e.message;
            }
          }
          const scored = group.filter((g) => g.score != null);
          group.mean = scored.length ? scored.reduce((a, g) => a + g.score, 0) / scored.length : null;
        } else {
          group.mean = null;
        }
        stepRec.branches.push(group);
      }
      const scored = stepRec.branches.map((b, i) => ({ i, mean: b.mean })).filter((x) => x.mean != null);
      stepRec.winner = state.forcedWinner != null
        ? state.forcedWinner
        : scored.length
          ? scored.sort((a, b) => b.mean - a.mean)[0].i
          : 0;
      state.forcedWinner = null;
      renderFan(stepRec);

      // Execute at held-out seed E. A: random action. B: winner.
      const aIdx = Math.floor(Math.random() * s.k);
      setStatus(`step ${n + 1}: executing A=action ${aIdx + 1} (random), B=action ${stepRec.winner + 1} at held-out seed ${s.heldout}…`);
      const execPromptA = branchPrompts[aIdx];
      const execPromptB = branchPrompts[stepRec.winner];
      const [idA, idB] = await Promise.all([
        submitClip({ prompt: execPromptA, seconds: s.secs, seed: s.heldout, starting_frame: startA, prompt_mode: promptMode }),
        submitClip({ prompt: execPromptB, seconds: s.secs, seed: s.heldout, starting_frame: startB, prompt_mode: promptMode }),
      ]);
      const [recA, recB] = await Promise.all([pollClip(idA), pollClip(idB)]);
      stepRec.execA = { actionIdx: aIdx, id: idA, cache: recA.cache, clip: recA.clip };
      stepRec.execB = { actionIdx: stepRec.winner, id: idB, cache: recB.cache, clip: recB.clip };
      if (s.ab) renderStep('A', n, recA, `s${n + 1} · action ${aIdx + 1} (random)`);
      renderStep('B', n, recB, `s${n + 1} · action ${stepRec.winner + 1} ✓`);

      // Chain: executed last frames become next start states (separate worlds).
      setStatus(`step ${n + 1}: chaining last frames…`);
      [startA, startB] = await Promise.all([
        uploadImageFromUrl(recA.cache.lastFrame, `a-s${n + 1}.png`),
        uploadImageFromUrl(recB.cache.lastFrame, `b-s${n + 1}.png`),
      ]);
      startPathA = recA.cache.lastFrame;
      startPathB = recB.cache.lastFrame;
      ep.steps.push(stepRec);

      // Running scoreboard (executed outcomes).
      if (state.health && state.health.llm) {
        try {
          const [sa, sb] = await Promise.all([
            scoreClip(goal, actions[aIdx], ep.steps.length > 1 ? ep.steps[n - 1].execA.cache.lastFrame : state.selected.image, recA.cache.lastFrame),
            scoreClip(goal, actions[stepRec.winner], ep.steps.length > 1 ? ep.steps[n - 1].execB.cache.lastFrame : state.selected.image, recB.cache.lastFrame),
          ]);
          stepRec.execA.score = sa.score;
          stepRec.execB.score = sb.score;
          const ma = mean(ep.steps.map((x) => x.execA.score));
          const mb = mean(ep.steps.map((x) => x.execB.score));
          $('#score-a').textContent = ma == null ? '' : ma.toFixed(2);
          $('#score-b').textContent = mb == null ? '' : mb.toFixed(2);
        } catch (e) { console.warn('exec scoring failed', e.message); }
      }
    }
    ep.finished = new Date().toISOString();
    const epid = await uploadEpisode();
    setStatus(`done: ${ep.steps.length} steps${epid ? ` (saved as ${epid})` : ''}. Rejected branches stay on screen — they are the evidence.`);
  } catch (e) {
    console.error(e);
    setStatus('FAILED: ' + e.message);
  } finally {
    state.running = false;
    $('#run-btn').disabled = false;
  }
}

function mean(xs) {
  const v = xs.filter((x) => x != null);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

async function uploadEpisode() {
  if (!state.episode) return null;
  try {
    const r = await (await fetch('/api/episodes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state.episode),
    })).json();
    return r.id || null;
  } catch (e) {
    console.warn('episode upload failed', e.message);
    return null;
  }
}

async function exportEpisode() {
  if (!state.episode) return alert('nothing to export yet');
  const id = await uploadEpisode();
  const blob = new Blob([JSON.stringify(state.episode, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${id || `episode-${Date.now()}`}.json`;
  a.click();
  setStatus(`episode exported${id ? ` + saved server-side as ${id}` : ''}. Videos live under /cache/<id>/output.mp4.`);
}

document.addEventListener('DOMContentLoaded', boot);
