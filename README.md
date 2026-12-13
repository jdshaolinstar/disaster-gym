# Disaster Gym — rehearse the recovery before the robot moves

Built for the IFM PAN 2 Build Day. An agent imagines K futures in a world
model before it commits to a move, then executes the winner. Lane A acts
without rehearsal; Lane B rehearses. Same candidates, same seeds — the policy
is the only difference.

## Run

```bash
npm install
node server.js
# → http://localhost:3000        (gym: library + episode)
# → http://localhost:3000/babylon/ (3D scenario pre-render rig)
# → http://localhost:3000/api/health (key status, no values)
```

## Keys (`.env`, never committed)

- `REACTOR_INC_ADMIN_API_KEY` — required. FastPAN2 clip generation.
- `RUNWARE_API_KEY` — recommended. Serves OpenAI/Claude/etc. models through
  Runware's OpenAI-compatible endpoint for the branch proposer, raw-mode
  caption freezing, and the VLM judge. Direct `ANTHROPIC_API_KEY` or
  `OPENAI_API_KEY` also work and take precedence when present. With none of
  these the app runs in human-pick mode (you click the winning branch).
- `LLM_MODEL` — optional. Overrides the model id (or type it in the UI).
  Runware default: `openai-gpt-5-4-mini` (override with `RUNWARE_MODEL`).

## Flow

1. Pre-render scenario PNGs in `/babylon/` (or upload a field photo).
2. Pick a card, type a goal, Run. K actions × S seeds fan out in parallel.
3. Winner executes at a held-out seed; losers stay on screen as evidence.
4. Export the episode JSON. Videos are cached under `cache/<id>/`.

## Notes

- All Reactor/LLM calls go through `server.js` — keys never reach the browser.
- Clips cache to disk immediately; signed URLs expire in ~5 minutes.
- Record the demo against cached clips, not live generation.
