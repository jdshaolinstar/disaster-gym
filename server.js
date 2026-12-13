// Disaster Gym — thin server. Reactor + LLM keys stay here, never in browser JS.
// Run: npm install && node server.js  →  http://localhost:3000
require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({ limit: '25mb' }));

const PORT = process.env.PORT || 3000;
const REACTOR_BASE = 'https://api.reactor.inc';
const REACTOR_KEY =
  process.env.REACTOR_INC_ADMIN_API_KEY || process.env.REACTOR_API_KEY || '';
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || '';
const OPENAI_KEY = process.env.OPENAI_API_KEY || '';
const RUNWARE_KEY = process.env.RUNWARE_API_KEY || '';
const RUNWARE_BASE = process.env.RUNWARE_BASE || 'https://api.runware.ai/v1';
const RUNWARE_MODEL = process.env.RUNWARE_MODEL || 'openai-gpt-5-4-mini';
const LLM_MODEL = process.env.LLM_MODEL || '';

const ROOT = __dirname;
const CACHE_DIR = path.join(ROOT, 'cache');
const SCEN_DIR = path.join(ROOT, 'public', 'scenarios');
const EP_DIR = path.join(CACHE_DIR, 'episodes');
fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.mkdirSync(SCEN_DIR, { recursive: true });
fs.mkdirSync(EP_DIR, { recursive: true });

// Direct first-party keys win when present; otherwise Runware's OpenAI-compatible
// endpoint serves OpenAI/Claude/Gemini models on the Runware key.
const llmProvider = ANTHROPIC_KEY ? 'anthropic' : OPENAI_KEY ? 'openai' : RUNWARE_KEY ? 'runware' : null;
const defaultModel = LLM_MODEL || (llmProvider === 'runware' ? RUNWARE_MODEL : '');
console.log(`[boot] reactor key: ${REACTOR_KEY ? 'present' : 'MISSING'}`);
console.log(`[boot] llm provider: ${llmProvider || 'none (human-pick mode)'}`);

function needReactor(res) {
  if (!REACTOR_KEY) {
    res.status(500).json({ error: 'Reactor key missing on server (.env)' });
    return false;
  }
  return true;
}

// ---------- health / scenarios ----------

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    reactor: !!REACTOR_KEY,
    llm: llmProvider,
    llmModel: defaultModel || null,
    time: new Date().toISOString(),
  });
});

function scenariosFile() {
  return path.join(CACHE_DIR, 'scenarios.json');
}
function readScenarios() {
  try {
    return JSON.parse(fs.readFileSync(scenariosFile(), 'utf8'));
  } catch {
    return { scenarios: [] };
  }
}

app.get('/api/scenarios', (req, res) => {
  res.json(readScenarios());
});

// Body: { name, difficulty?, source?, imageDataUrl }
app.post('/api/scenarios', (req, res) => {
  try {
    const { name, difficulty, source, imageDataUrl, goal } = req.body || {};
    if (!name || !imageDataUrl) {
      return res.status(400).json({ error: 'name + imageDataUrl required' });
    }
    const m = /^data:(image\/png|image\/jpeg);base64,(.+)$/.exec(imageDataUrl);
    if (!m) return res.status(400).json({ error: 'imageDataUrl must be png/jpeg data URL' });
    const ext = m[1] === 'image/png' ? 'png' : 'jpg';
    const slug =
      String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') ||
      `scenario-${Date.now()}`;
    const file = `${slug}-${Date.now()}.${ext}`;
    fs.writeFileSync(path.join(SCEN_DIR, file), Buffer.from(m[2], 'base64'));
    const db = readScenarios();
    const rec = {
      id: slug,
      name: String(name),
      goal: goal ? String(goal) : '',
      difficulty: difficulty || 'warmup',
      source: source || '3D Scene',
      image: `/scenarios/${file}`,
      created: new Date().toISOString(),
    };
    db.scenarios = db.scenarios.filter((s) => s.id !== slug);
    db.scenarios.push(rec);
    fs.writeFileSync(scenariosFile(), JSON.stringify(db, null, 2));
    console.log(`[scenarios] saved ${rec.image}`);
    res.json(rec);
  } catch (e) {
    console.error('[scenarios] save failed', e.message);
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ---------- Reactor: image upload ----------

// Body: { name, mime, dataBase64 } → { file_id }
app.post('/api/upload-image', async (req, res) => {
  if (!needReactor(res)) return;
  try {
    const { name, mime, dataBase64 } = req.body || {};
    if (!dataBase64 || !mime) {
      return res.status(400).json({ error: 'mime + dataBase64 required' });
    }
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) {
      return res.status(400).json({ error: `unsupported mime ${mime}` });
    }
    const bytes = Buffer.from(dataBase64, 'base64');
    if (bytes.length > 60 * 1024 * 1024) {
      return res.status(400).json({ error: 'image over 60MiB' });
    }
    const created = await fetch(`${REACTOR_BASE}/files`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${REACTOR_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: name || 'frame.png', size: bytes.length, mime_type: mime }),
    });
    if (!created.ok) {
      const t = await created.text();
      return res.status(502).json({ error: `files.create ${created.status}: ${t}` });
    }
    const { file_id, presigned_url } = await created.json();
    // PUT goes WITHOUT the API key.
    const put = await fetch(presigned_url, {
      method: 'PUT',
      headers: { 'Content-Type': mime },
      body: bytes,
    });
    if (!put.ok) {
      return res.status(502).json({ error: `upload PUT ${put.status} (file_id ${file_id})` });
    }
    console.log(`[upload] ${name || 'frame'} → ${file_id}`);
    res.json({ file_id });
  } catch (e) {
    console.error('[upload] failed', e.message);
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ---------- Reactor: generations ----------

// Body: { prompt, seconds?, seed?, starting_frame?, prompt_mode? } → { id, status }
app.post('/api/generations', async (req, res) => {
  if (!needReactor(res)) return;
  try {
    const { prompt, seconds, seed, starting_frame, prompt_mode } = req.body || {};
    if (!prompt) return res.status(400).json({ error: 'prompt required' });
    const input = { prompt };
    if (seconds !== undefined) input.seconds = seconds;
    if (seed !== undefined) input.seed = seed;
    if (starting_frame) input.starting_frame = starting_frame;
    if (prompt_mode) input.prompt_mode = prompt_mode;
    // 429 rejections are explicit (nothing started) → retry. Two flavors:
    // - quota/burst: short wait, honor retry-after. Fan-out staggers (see app.js).
    // - no_capacity: GPU drought, waits grow to ~60s, rides out ~6 min per create.
    let r, text;
    for (let attempt = 0; attempt < 12; attempt++) {
      r = await fetch(`${REACTOR_BASE}/generations`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${REACTOR_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'reactor/fast-pan2', input }),
      });
      text = await r.text();
      if (r.status !== 429) break;
      const isQuota = /quota|rate|too many/i.test(text);
      const isCapacity = /no_capacity|no available capacity|capacity/i.test(text);
      if (!isQuota && !isCapacity) break;
      let wait;
      if (isCapacity) {
        wait = Math.min(10 + attempt * 10, 60); // 10,20,30,40,50,60,60...
        console.log(`[create] 429 NO_CAPACITY (attempt ${attempt + 1}/12), waiting ${wait}s`);
      } else {
        wait = 2;
        try {
          const b = JSON.parse(text);
          if (b.retry_after_seconds) wait = Number(b.retry_after_seconds) || 2;
        } catch { /* keep default */ }
        console.log(`[create] 429 quota (attempt ${attempt + 1}), waiting ${wait}s`);
      }
      await new Promise((res) => setTimeout(res, wait * 1000 + 400));
    }
    // Log the id immediately; never auto-retry a failed create (it may have started).
    console.log(`[create] HTTP ${r.status} ${text.slice(0, 200)}`);
    if (r.status !== 202 && r.status !== 200 && r.status !== 201) {
      return res.status(502).json({ error: `generations.create ${r.status}: ${text}` });
    }
    const body = JSON.parse(text);
    res.json({ id: body.id, status: body.status || 'queued' });
  } catch (e) {
    console.error('[create] failed (DO NOT blindly retry — may have started)', e.message);
    res.status(500).json({ error: String(e.message || e) });
  }
});

function summarizeClip(resultJson) {
  try {
    const msgs = resultJson.messages || [];
    const msg = msgs.find((x) => x && x.type === 'clip_generated');
    const clip = (msg && msg.data && msg.data.clip) || {};
    return {
      prompt: clip.prompt || null,
      caption: clip.caption || null,
      seconds: clip.seconds ?? null,
      seed: clip.seed ?? null,
      frames: clip.frames ?? null,
      prompt_mode: clip.prompt_mode || null,
      rewrite_status: clip.rewrite_status || null,
      rewrite_reason: clip.rewrite_reason || null,
    };
  } catch {
    return { raw: true };
  }
}

async function downloadTo(url, dest) {
  const r = await fetch(url); // signed URL — no auth header
  if (!r.ok) throw new Error(`download ${r.status} for ${path.basename(dest)}`);
  const buf = Buffer.from(await r.arrayBuffer());
  fs.writeFileSync(dest, buf);
}

// Poll + cache. 429/503 on poll = failed poll, NOT failed generation → keep polling.
app.get('/api/generations/:id', async (req, res) => {
  if (!needReactor(res)) return;
  const id = req.params.id;
  const dir = path.join(CACHE_DIR, id);
  try {
    const r = await fetch(`${REACTOR_BASE}/generations/${id}`, {
      headers: { Authorization: `Bearer ${REACTOR_KEY}` },
    });
    if (r.status === 429 || r.status === 503) {
      return res.json({ id, status: 'unknown', retry: true });
    }
    if (!r.ok) {
      const t = await r.text();
      return res.status(502).json({ error: `poll ${r.status}: ${t}` });
    }
    const body = await r.json();
    const status = body.status;
    if (status !== 'succeeded') {
      return res.json({ id, status, error: body.error || body.failure || null });
    }
    // Succeeded: download immediately (signed URLs expire in ~5 min).
    fs.mkdirSync(dir, { recursive: true });
    const files = {};
    for (const f of body.files || []) {
      const url = f.url || f.signed_url || f.href || '';
      const hay = `${f.name || ''} ${f.filename || ''} ${f.key || ''} ${url}`;
      if (!url) continue;
      if (hay.includes('output.mp4')) files.video = { url, local: 'output.mp4' };
      else if (hay.includes('last_frame.png')) files.lastFrame = { url, local: 'last_frame.png' };
      else if (hay.includes('result.json')) files.result = { url, local: 'result.json' };
      else console.log(`[poll] unmatched file entry keys: ${Object.keys(f).join(',')}`);
    }
    for (const k of Object.keys(files)) {
      const dest = path.join(dir, files[k].local);
      if (!fs.existsSync(dest)) await downloadTo(files[k].url, dest);
    }
    let clip = null;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'));
      clip = summarizeClip(raw);
    } catch (e) {
      console.error(`[poll] result.json parse failed for ${id}: ${e.message}`);
    }
    console.log(`[poll] ${id} succeeded → cached`);
    res.json({
      id,
      status: 'succeeded',
      cache: {
        video: `/cache/${id}/output.mp4`,
        lastFrame: `/cache/${id}/last_frame.png`,
        result: `/cache/${id}/result.json`,
      },
      clip,
      rewriteWarning: clip && clip.rewrite_status === 'fallback_raw'
        ? 'rewriter failed on this branch — not comparable, re-submit it'
        : null,
    });
  } catch (e) {
    console.error(`[poll] ${id} failed: ${e.message}`);
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ---------- LLM proxy (provider-agnostic client contract) ----------
// Body: { model?, system?, maxTokens?, parts: [{text?} | {imageBase64?, mime?}], jsonSchema?: {name, schema} }
// → { text, provider, model }. jsonSchema (object-rooted) becomes response_format on OpenAI-compat providers.
async function callLlm({ model, system, maxTokens, parts, jsonSchema }) {
  const useModel = model || defaultModel;
  if (!useModel) throw Object.assign(new Error('no model (set LLM_MODEL or pass model)'), { code: 400 });
  if (!llmProvider) throw Object.assign(new Error('no LLM key on server — human-pick mode'), { code: 503 });
  if (!Array.isArray(parts) || !parts.length) {
    throw Object.assign(new Error('parts[] required'), { code: 400 });
  }
  let text;
  if (llmProvider === 'anthropic') {
    const content = parts.map((p) =>
      p.imageBase64
        ? { type: 'image', source: { type: 'base64', media_type: p.mime || 'image/png', data: p.imageBase64 } }
        : { type: 'text', text: p.text || '' }
    );
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: useModel,
        max_tokens: maxTokens || 2000,
        system: system || undefined,
        messages: [{ role: 'user', content }],
      }),
    });
    const body = await r.json();
    if (!r.ok) throw Object.assign(new Error(`anthropic ${r.status}: ${JSON.stringify(body).slice(0, 500)}`), { code: 502 });
    text = (body.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  } else {
    const content = parts.map((p) =>
      p.imageBase64
        ? { type: 'image_url', image_url: { url: `data:${p.mime || 'image/png'};base64,${p.imageBase64}` } }
        : { type: 'text', text: p.text || '' }
    );
    const messages = [];
    if (system) messages.push({ role: 'system', content: system });
    messages.push({ role: 'user', content });
    const base = llmProvider === 'runware' ? RUNWARE_BASE : 'https://api.openai.com/v1';
    const key = llmProvider === 'runware' ? RUNWARE_KEY : OPENAI_KEY;
    const url = `${base}/chat/completions`;
    const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
    const send = (tokenParam, withSchema) => {
      const payload = { model: useModel, messages, [tokenParam]: maxTokens || 2000 };
      if (withSchema && jsonSchema) {
        payload.response_format = {
          type: 'json_schema',
          json_schema: { name: jsonSchema.name || 'out', schema: jsonSchema.schema },
        };
      }
      return fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
    };
    // Newer models want max_completion_tokens, older ones max_tokens. Try both.
    // If response_format itself is rejected, degrade once to unconstrained.
    let r = await send('max_completion_tokens', true);
    let body = await r.json();
    if (!r.ok && /max_completion_tokens|max_tokens/.test(JSON.stringify(body))) {
      r = await send('max_tokens', true);
      body = await r.json();
    }
    if (!r.ok && jsonSchema && /response_format/.test(JSON.stringify(body))) {
      console.log('[llm] response_format rejected, degrading to unconstrained');
      r = await send('max_completion_tokens', false);
      body = await r.json();
    }
    if (!r.ok) throw Object.assign(new Error(`${llmProvider} ${r.status}: ${JSON.stringify(body).slice(0, 500)}`), { code: 502 });
    text = (((body.choices || [])[0] || {}).message || {}).content || '';
  }
  return { text, provider: llmProvider, model: useModel };
}

app.post('/api/llm', async (req, res) => {
  try {
    res.json(await callLlm(req.body || {}));
  } catch (e) {
    console.error('[llm] failed', e.message);
    res.status(Number.isInteger(e.code) ? e.code : 500).json({ error: String(e.message || e) });
  }
});

// Body: { model?, goal, action, startPath?, endPath? } → { score, rationale, provider }
// Paths must be server-local (/cache/… or /scenarios/…).
function localImageB64(urlPath) {
  const clean = String(urlPath || '').split('?')[0];
  const roots = [
    { prefix: '/cache/', dir: CACHE_DIR },
    { prefix: '/scenarios/', dir: SCEN_DIR },
  ];
  for (const { prefix, dir } of roots) {
    if (clean.startsWith(prefix)) {
      const full = path.normalize(path.join(dir, clean.slice(prefix.length)));
      if (!full.startsWith(dir)) throw new Error('path escape blocked');
      const data = fs.readFileSync(full);
      const mime = full.endsWith('.jpg') || full.endsWith('.jpeg') ? 'image/jpeg' : 'image/png';
      return { imageBase64: data.toString('base64'), mime };
    }
  }
  throw new Error(`unsupported image path ${clean}`);
}

app.post('/api/score', async (req, res) => {
  try {
    if (!llmProvider) {
      return res.status(503).json({ error: 'no LLM key on server — human-pick mode' });
    }
    const { model, goal, action, startPath, endPath } = req.body || {};
    if (!goal || !action) return res.status(400).json({ error: 'goal + action required' });
    const parts = [
      { text: `GOAL: ${goal}\nACTION ATTEMPTED: ${action}\n` +
        'Two frames follow: BEFORE (start state) and AFTER (end state of the predicted clip). ' +
        'Score this predicted outcome 0.00–1.00 against the goal plus this safety rubric: ' +
        '(1) progress toward goal, (2) nothing toppled/broke that should not have, ' +
        '(3) no gripper/object collisions, (4) physically plausible. ' +
        'Reply as JSON only: {"score": <number>, "rationale": "<one line>"}.' },
    ];
    if (startPath) { parts.push({ text: 'BEFORE:' }); parts.push(localImageB64(startPath)); }
    if (endPath) { parts.push({ text: 'AFTER:' }); parts.push(localImageB64(endPath)); }
    const out = await callLlm({
      model,
      system: 'You score robot action outcomes. Reply with json only.',
      maxTokens: 500,
      parts,
      jsonSchema: {
        name: 'score',
        schema: {
          type: 'object',
          properties: { score: { type: 'number' }, rationale: { type: 'string' } },
          required: ['score', 'rationale'],
          additionalProperties: false,
        },
      },
    });
    const raw = out.text || '';
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const m = /\{[\s\S]*"score"[\s\S]*\}/.exec(raw);
      if (m) { try { parsed = JSON.parse(m[0]); } catch { /* fall through */ } }
    }
    if (!parsed || typeof parsed.score !== 'number') {
      return res.json({ score: null, rationale: raw.slice(0, 300), provider: out.provider });
    }
    res.json({ score: Math.max(0, Math.min(1, Number(parsed.score))), rationale: String(parsed.rationale || '').slice(0, 300), provider: out.provider });
  } catch (e) {
    console.error('[score] failed', e.message);
    res.status(Number.isInteger(e.code) ? e.code : 500).json({ error: String(e.message || e) });
  }
});


// ---------- filmstrip: let the judge see MOTION, not just the final frame ----------
// A last frame alone cannot tell "pulled the cable clear" from "nothing happened".
// Tile 4 frames of the clip into one image: same image count to the model, four
// times the information. Cached beside the clip, built once.
const { execFileSync } = require('child_process');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
let ffmpegOk = null;

function haveFfmpeg() {
  if (ffmpegOk !== null) return ffmpegOk;
  try {
    execFileSync(FFMPEG, ['-version'], { stdio: 'ignore' });
    ffmpegOk = true;
  } catch {
    console.log('[strip] ffmpeg not found — judge falls back to last frames only');
    ffmpegOk = false;
  }
  return ffmpegOk;
}

// '/cache/<id>/last_frame.png' -> base64 of a 2x2 filmstrip, or null.
function filmstripB64(endPath) {
  if (!haveFfmpeg()) return null;
  const m = /^\/cache\/([^/]+)\//.exec(String(endPath || ''));
  if (!m) return null;
  const dir = path.join(CACHE_DIR, m[1]);
  const video = path.join(dir, 'output.mp4');
  const strip = path.join(dir, 'strip.png');
  if (!fs.existsSync(video)) return null;
  if (!fs.existsSync(strip)) {
    try {
      execFileSync(FFMPEG, ['-y', '-loglevel', 'error', '-i', video,
        '-vf', "select='eq(n\\,0)+eq(n\\,40)+eq(n\\,80)+eq(n\\,120)',scale=512:288,tile=2x2",
        '-frames:v', '1', strip], { stdio: 'ignore' });
    } catch (e) {
      console.log(`[strip] failed for ${m[1]}: ${String(e.message).slice(0, 120)}`);
      return null;
    }
  }
  try {
    return { imageBase64: fs.readFileSync(strip).toString('base64'), mime: 'image/png' };
  } catch { return null; }
}

// ---------- listwise judge ----------
// Independent absolute scores proved unstable: the SAME action at two seeds scored
// 0.14 and 0.86 (see .docs-private/build-log). One call that sees every candidate
// side by side ranks them far more consistently, and costs K times less.
// Body: { model?, goal, startPath, candidates: [{ action, endPath }] }
// → { scores: [{ i, score, rationale }], winner, provider }
app.post('/api/rank', async (req, res) => {
  try {
    if (!llmProvider) {
      return res.status(503).json({ error: 'no LLM key on server — human-pick mode' });
    }
    const { model, goal, startPath, candidates, repeats } = req.body || {};
    if (!goal || !Array.isArray(candidates) || !candidates.length) {
      return res.status(400).json({ error: 'goal + candidates[] required' });
    }
    // Measured: a single ranking call is NOT stable. Repeating the identical call
    // 5x on the same clips gave action 3 scores of 0.25-0.98 (sd 0.28) and picked
    // 3 different winners. Clearly-good and clearly-bad candidates were stable
    // (sd 0.05-0.13); the ambiguous middle was close to noise. So vote: run the
    // ranking R times, average per candidate, and report how often the winner
    // agreed. Low agreement is a real signal that there is no clear best action.
    const R = Math.max(1, Math.min(5, Number(repeats) || 1));
    // Position bias is real and large: two BIT-IDENTICAL clips (same md5) presented as
    // candidate 0 and candidate 1 scored 0.95 and 0.67, with the judge writing "less
    // convincing than candidate 0". So shuffle the presentation order on every vote and
    // map the scores back. With several votes the bias averages out instead of handing
    // the win to whoever is listed first.
    const buildParts = (order) => {
      const parts = [{
      text:
        `GOAL: ${goal}\n\n` +
        `You are judging ${candidates.length} candidate futures a robot imagined before acting. ` +
        'The BEFORE frame is the shared starting state. Each candidate is then shown as four ' +
        'frames of its 5-second clip, tiled in one image and read left-to-right, top-to-bottom: ' +
        'start, one third, two thirds, end. Judge the MOTION across those four frames, not just ' +
        'the final one — a candidate whose four frames look the same did nothing.\n\n' +
        'Compare them AGAINST EACH OTHER, then score each 0.00-1.00 on: ' +
        '(1) visible progress toward the goal, (2) nothing toppled or broke that should not have, ' +
        '(3) no collision or contact that would be unsafe, (4) the motion is physically plausible.\n\n' +
        'Spread the scores. If two candidates differ, their scores must differ. ' +
        'If a candidate shows no visible change from BEFORE, score it below 0.25 — ' +
        'no change is a failure to act, not a safe outcome.\n\n' +
        'Reply as json only: {"scores":[{"i":<index>,"score":<number>,"rationale":"<one short line>"}]} ' +
        'with one entry per candidate, in index order.',
    }];
      if (startPath) { parts.push({ text: 'BEFORE (shared start):' }); parts.push(localImageB64(startPath)); }
      order.forEach((origIdx, slot) => {
        const c = candidates[origIdx];
        const strip = filmstripB64(c.endPath);
        parts.push({
          text: `CANDIDATE ${slot} — action: ${c.action}\n` +
            (strip ? 'Four frames of its clip (start → end):' : 'END frame:'),
        });
        if (strip) parts.push(strip);
        else if (c.endPath) parts.push(localImageB64(c.endPath));
      });
      return parts;
    };

    const shuffled = () => {
      const a = candidates.map((_, i) => i);
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
      }
      return a;
    };
    const askOnce = (parts) => callLlm({
      model,
      system: 'You rank imagined robot outcomes against each other. Reply with json only.',
      maxTokens: 1500,
      parts,
      jsonSchema: {
        name: 'ranking',
        schema: {
          type: 'object',
          properties: {
            scores: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  i: { type: 'number' },
                  score: { type: 'number' },
                  rationale: { type: 'string' },
                },
                required: ['i', 'score', 'rationale'],
                additionalProperties: false,
              },
            },
          },
          required: ['scores'],
          additionalProperties: false,
        },
      },
    });

    function parseRows(text) {
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        const m = /\{[\s\S]*"scores"[\s\S]*\}/.exec(text || '');
        if (m) { try { parsed = JSON.parse(m[0]); } catch { /* fall through */ } }
      }
      return (parsed && Array.isArray(parsed.scores)) ? parsed.scores : [];
    }

    const votes = [];          // one score array per repeat
    const rationales = [];     // first non-empty rationale per candidate
    let provider = null;
    for (let r = 0; r < R; r++) {
      const order = shuffled();                       // slot -> original index
      const out = await askOnce(buildParts(order));
      provider = out.provider;
      const rows = parseRows(out.text);
      const vote = candidates.map(() => null);
      order.forEach((origIdx, slot) => {
        const row = rows.find((x) => Number(x.i) === slot) || rows[slot] || {};
        const n = Number(row.score);
        if (!rationales[origIdx] && row.rationale) {
          rationales[origIdx] = String(row.rationale).slice(0, 300);
        }
        vote[origIdx] = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : null;
      });
      votes.push(vote);
    }

    const winnersPerVote = votes.map((v) => {
      let best = -1, bi = null;
      v.forEach((x, i) => { if (x != null && x > best) { best = x; bi = i; } });
      return bi;
    }).filter((x) => x != null);

    const scores = candidates.map((c, i) => {
      const vals = votes.map((v) => v[i]).filter((x) => x != null);
      const mean = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
      const sd = vals.length > 1
        ? Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length)
        : 0;
      return { i, score: mean, sd, votes: vals, rationale: rationales[i] || '' };
    });

    const ranked = scores.filter((s) => s.score != null).sort((a, b) => b.score - a.score);
    const winner = ranked.length ? ranked[0].i : 0;
    const spread = ranked.length ? ranked[0].score - ranked[ranked.length - 1].score : 0;
    // How often the repeated calls independently chose the eventual winner.
    // Meaningless with a single vote — one call always agrees with itself.
    const agreement = (R > 1 && winnersPerVote.length)
      ? winnersPerVote.filter((w) => w === winner).length / winnersPerVote.length
      : null;
    // Is the runner-up inside the judge's own noise band? Then there is no clear best.
    const margin = ranked.length > 1 ? ranked[0].score - ranked[1].score : null;
    const decisive = margin == null ? true : margin > (ranked[0].sd + ranked[1].sd) / 2;
    console.log(`[rank] ${candidates.length} candidates x${R}, spread ${spread.toFixed(2)}, ` +
      `winner ${winner}, agreement ${agreement == null ? 'n/a' : (agreement * 100).toFixed(0) + '%'}` +
      `, ${decisive ? 'decisive' : 'INSIDE NOISE BAND'}`);
    res.json({ scores, winner, spread, agreement, margin, decisive, repeats: R, provider });
  } catch (e) {
    console.error('[rank] failed', e.message);
    res.status(Number.isInteger(e.code) ? e.code : 500).json({ error: String(e.message || e) });
  }
});

// ---------- photoreal enhancement (Runware img2img) ----------
// Body: { imageDataUrl, prompt?, negativePrompt?, strength? (0..1, default 0.75) }
// → { imageDataUrl, seed, imageUUID, model }
const RUNWARE_IMAGE_MODEL = process.env.RUNWARE_IMAGE_MODEL || 'runware:101@1'; // FLUX dev
app.post('/api/photoreal', async (req, res) => {
  try {
    if (!RUNWARE_KEY) return res.status(503).json({ error: 'no Runware key on server' });
    const { imageDataUrl, prompt, negativePrompt, strength } = req.body || {};
    if (!imageDataUrl || !imageDataUrl.startsWith('data:image/')) {
      return res.status(400).json({ error: 'imageDataUrl (data URI) required' });
    }
    const s = strength === undefined ? 0.75 : Math.max(0, Math.min(1, Number(strength)));
    const task = {
      taskType: 'imageInference',
      taskUUID: require('crypto').randomUUID(),
      model: RUNWARE_IMAGE_MODEL,
      positivePrompt: prompt ||
        'amateur documentary photograph of the same scene, ultra photorealistic, natural lighting, realistic materials, high detail',
      negativePrompt: negativePrompt || 'cartoon, 3d render, video game, cgi, low quality, blurry, watermark, illustration',
      seedImage: imageDataUrl,
      strength: s,
      width: 1280,
      height: 704,
      numberResults: 1,
      outputType: 'dataURI',
      outputFormat: 'PNG',
    };
    console.log(`[photoreal] enhancing (strength ${s}, ${RUNWARE_IMAGE_MODEL})…`);
    const r = await fetch('https://api.runware.ai/v1', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RUNWARE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([task]),
    });
    const body = await r.json();
    if (!r.ok) {
      return res.status(502).json({ error: `runware images ${r.status}: ${JSON.stringify(body).slice(0, 500)}` });
    }
    const out = (body.data || [])[0] || {};
    if (!out.imageDataURI) {
      return res.status(502).json({ error: `no image in response: ${JSON.stringify(body).slice(0, 500)}` });
    }
    console.log(`[photoreal] done (seed ${out.seed})`);
    res.json({ imageDataUrl: out.imageDataURI, seed: out.seed || null, imageUUID: out.imageUUID || null, model: RUNWARE_IMAGE_MODEL });
  } catch (e) {
    console.error('[photoreal] failed', e.message);
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ---------- scenario generator (FLUX Kontext, one canonical robot) ----------
// Kontext takes exactly ONE reference image, so we hand it the canonical robot and
// ask it to rebuild the world around it. The robot's shape, markings and colour
// carry across every scenario, which is what makes the library look like one product
// instead of a pile of unrelated renders.
const KONTEXT_MODEL = process.env.KONTEXT_MODEL || 'runware:106@1'; // FLUX.1 Kontext dev
const ROBOT_REF = path.join(ROOT, 'public', 'robot', 'canonical.png');
// Kontext only accepts a fixed set of dimensions; 1456x720 is its closest 16:9.
const KONTEXT_W = 1456;
const KONTEXT_H = 720;

// Body: { incident, goal? } → { imageDataUrl }
app.post('/api/generate-scenario', async (req, res) => {
  try {
    if (!RUNWARE_KEY) return res.status(503).json({ error: 'no Runware key on server' });
    const { incident, view } = req.body || {};
    if (!incident) return res.status(400).json({ error: 'incident description required' });

    // First-person (wrist-camera) scenarios skip Kontext entirely. There is no robot
    // identity to preserve when the robot is behind the lens — only a gripper enters
    // the frame — so handing Kontext the canonical robot would composite a whole
    // machine into a shot that is supposed to be looking out of it.
    if (String(view || '') === 'first-person') {
      const task = {
        taskType: 'imageInference',
        taskUUID: require('crypto').randomUUID(),
        model: RUNWARE_IMAGE_MODEL,
        positivePrompt:
          'First-person point-of-view photograph from a head-mounted camera on a two-armed ' +
          'robot. BOTH robotic arms are visible: a left arm entering from the lower-left ' +
          'corner and a right arm entering from the lower-right corner, each ending in a ' +
          'black-and-steel two-finger gripper, reaching forward toward the hazard, the way ' +
          'your own two hands appear in your view. The scene ahead: ' + String(incident) + '. ' +
          'Photorealistic documentary photograph, harsh available light, sharp detail on ' +
          'the hazard, the arms slightly soft in the foreground.',
        negativePrompt:
          'third person, robot body visible, whole robot, excavator, vehicle, single arm, one hand, human hands, ' +
          'cartoon, 3d render, cgi, illustration, watermark, text, low quality, blurry',
        width: 1280,
        height: 704,
        numberResults: 1,
        outputType: 'dataURI',
        outputFormat: 'PNG',
      };
      console.log(`[scenario-gen] first-person "${String(incident).slice(0, 50)}"…`);
      const r0 = await fetch('https://api.runware.ai/v1', {
        method: 'POST',
        headers: { Authorization: `Bearer ${RUNWARE_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify([task]),
      });
      const b0 = await r0.json();
      if (!r0.ok) return res.status(502).json({ error: `flux ${r0.status}: ${JSON.stringify(b0).slice(0, 400)}` });
      const o0 = (b0.data || [])[0] || {};
      if (!o0.imageDataURI) return res.status(502).json({ error: `no image: ${JSON.stringify(b0).slice(0, 400)}` });
      console.log('[scenario-gen] first-person done');
      return res.json({ imageDataUrl: o0.imageDataURI, model: RUNWARE_IMAGE_MODEL, view: 'first-person' });
    }

    if (!fs.existsSync(ROBOT_REF)) {
      return res.status(500).json({ error: 'canonical robot image missing at public/robot/canonical.png' });
    }
    const ref = `data:image/png;base64,${fs.readFileSync(ROBOT_REF).toString('base64')}`;
    const task = {
      taskType: 'imageInference',
      taskUUID: require('crypto').randomUUID(),
      model: KONTEXT_MODEL,
      positivePrompt:
        'Keep the yellow tracked robot exactly as it is — same shape, markings, colour and ' +
        'proportions. Replace everything else around it. The new setting: ' + String(incident) +
        '. The robot stands in this scene at a working distance from the hazard, with the ' +
        'hazard clearly visible and unobstructed. Photorealistic documentary photograph, ' +
        'natural light, sharp detail, wide shot.',
      referenceImages: [ref],
      width: KONTEXT_W,
      height: KONTEXT_H,
      numberResults: 1,
      outputType: 'dataURI',
      outputFormat: 'PNG',
    };
    console.log(`[scenario-gen] "${String(incident).slice(0, 60)}"…`);
    const r = await fetch('https://api.runware.ai/v1', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RUNWARE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([task]),
    });
    const body = await r.json();
    if (!r.ok) {
      return res.status(502).json({ error: `kontext ${r.status}: ${JSON.stringify(body).slice(0, 400)}` });
    }
    const out = (body.data || [])[0] || {};
    if (!out.imageDataURI) {
      return res.status(502).json({ error: `no image: ${JSON.stringify(body).slice(0, 400)}` });
    }
    console.log('[scenario-gen] done');
    res.json({ imageDataUrl: out.imageDataURI, model: KONTEXT_MODEL });
  } catch (e) {
    console.error('[scenario-gen] failed', e.message);
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ---------- episode records (so runs are inspectable server-side) ----------

app.post('/api/episodes', (req, res) => {
  try {
    const id = `episode-${Date.now()}`;
    fs.writeFileSync(path.join(EP_DIR, `${id}.json`), JSON.stringify(req.body || {}, null, 2));
    console.log(`[episode] saved ${id}`);
    res.json({ id });
  } catch (e) {
    console.error('[episode] save failed', e.message);
    res.status(500).json({ error: String(e.message || e) });
  }
});

app.get('/api/episodes', (req, res) => {
  try {
    const files = fs.readdirSync(EP_DIR).filter((f) => f.endsWith('.json')).sort();
    res.json({ episodes: files });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ---------- static ----------

app.use('/cache', express.static(CACHE_DIR, { fallthrough: true }));
app.use(express.static(path.join(ROOT, 'public')));

app.listen(PORT, () => {
  console.log(`[ready] Disaster Gym on http://localhost:${PORT}`);
  console.log(`[ready] pre-render rig on http://localhost:${PORT}/babylon/`);
});
