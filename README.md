# Disaster Gym — rehearse the recovery before the robot moves

Built in one day at the IFM PAN 2 World Model Build Day (13 Dec 2026).

A robot sent to a wrecked substation, a downed conductor or a snapped rail catenary gets
one first move, and it can't take it back. Disaster Gym lets it rehearse that move inside
**FastPAN 2** before it commits. The simulator is the world model: one photograph of the
scene plus one sentence of intent, and PAN 2 shows what happens next. No mesh, no rig, no
authored physics.

## The loop

Each step of an episode is tree search, with a world model as the environment:

1. **Propose** — an LLM reads the current frame and the objective and writes K physically
   distinct actions, each phrased as something PAN 2 can depict.
2. **Imagine** — all K go to FastPAN 2 concurrently from the same frame, at S rehearsal
   seeds. Four futures land in about 25 seconds.
3. **Judge** — each clip becomes a four-frame filmstrip (ffmpeg), and a vision LLM ranks
   the candidates against the objective. Each ranking is voted three times with the
   presentation order shuffled, and the spread is reported.
4. **Commit** — the winner is executed at a **held-out seed** that was never used in
   rehearsal, so the result is not a replay of a clip that was already graded.
5. **Chain** — the committed clip's last frame becomes the next step's starting frame.

Every episode is a controlled A/B. **Lane A** takes one of the K proposed actions at random,
like a robot with no world model. **Lane B** rehearses all K and commits the winner. Both
start from the same frame with the same step budget, and both execute at the held-out seed.
The app writes its verdict in words, including when rehearsal loses, and it says why.

## What we measured

Everything below came from running it:

- **Determinism exists only in `raw` prompt mode.** The default `rewrite` mode re-writes
  your caption with an LLM, so the same seed gives a different world. In `raw` mode the same
  caption and seed produce a bit-identical file (same md5).
- **One ranking call is not stable.** Five calls on the same clips scored one action anywhere
  from 0.25 to 0.98, and three different actions won. Hence three votes.
- **The judge was biased by position.** Two byte-identical clips were scored 0.95 and 0.67;
  it favoured whichever it saw first. Shuffling the order on every vote took the mean gap on
  identical clips from −0.193 to −0.003.
- **First-person scenes render far more coherently.** When only two arms are in frame (no
  whole machine to keep consistent), the judge's spread between futures rose from 0.23 to
  0.51.
- **PAN 2 renders the robot's motion well, but rarely the world's reaction.** In a scene
  built so that a careless pull would topple a tower of cans, the tower never fell in any
  imagined future. When the seed changes the outcome as much as the action does, rehearsal
  can't beat a random pick, and our episodes say so. The natural next step is a physics
  simulator for consequences, with the world model rendering the appearance.

## 3D replay

`/sim/` (http://localhost:3000/sim/) takes the future the judge picked and rebuilds it in
Babylon.js with Havok physics, side by side with the PAN 2 clip on one scrubber. The first
replay is the snapped-catenary clip that scored 0.93 (episode-1797203003332, step 0, lane B).

- The camera is matched once to the clip's static view. Overlaying the video on the sim shows
  the alignment.
- The arm follows the gripper's path through two-link IK. The cable is five Havok ropes that
  only the gripper touches, so the cable's motion is computed physics, not copied from the
  video.
- **Orbit 3D** leaves the clip's camera to show that it is a full 3D scene. The cyan line is
  the gripper's path, which is the motion a real robot would execute.
- **Export trajectory** writes per-frame gripper position, joint angles and grip state as
  JSON.

Caveats: the gripper path is hand-keyed from the video (8 keys), and the robot is primitive
geometry. Recovering the keys automatically, with point tracking and monocular depth, is the
next step. Replays are listed in `public/sim/sims.json`, and a picker in the header switches between them.

There are two replays. The second is first person (`/sim/?scenario=cylinder-in-the-walkway`): the camera is the
robot's head, matched to the clip, and two arms reach in with 3D two-bone IK, close on a red gas cylinder and lift
it. The cylinder is a Havok rigid body that rests under gravity until both hands close, then is welded to the grip.
It is a probe clip, not from a judged episode, and its keys are hand-placed too (6 per arm plus wrist pitch).
Orbit 3D eases out to a wide shot and hides the corridor walls, so you see the whole robot and both hand paths.

## Run it

```bash
npm install
node server.js
# http://localhost:3000             the gym: incident library + episodes
# http://localhost:3000/api/health  key status (never values)
```

Keys go in `.env`, which is never committed:

- `REACTOR_INC_ADMIN_API_KEY`: required. FastPAN 2 clip generation.
- `RUNWARE_API_KEY`: recommended. Proposer and vision judge (OpenAI-compatible endpoint),
  plus FLUX for scenario authoring. `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` also work.
  With no LLM key the app runs in human-pick mode, where you click the winning branch.

**The incident library is not in the repo.** `cache/` and `public/scenarios/` are
gitignored, so a fresh clone starts empty. Author an incident from the library screen
(describe it in a sentence, optionally in first person), or upload a real site photo.
Third-person scenes keep one canonical robot across the library via FLUX Kontext, and
first-person scenes put two arms in the foreground.

## Notes

- Every Reactor and LLM call goes through `server.js`. Keys never reach the browser.
- Clips are cached to disk immediately, because signed URLs expire in about 5 minutes.
- Actions are constrained to what PAN 2 depicts reliably: the robot stays put and works
  with its arms, and the camera is forced static.
