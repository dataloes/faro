HOW TO CHOOSE WHICH MODELS TAKE PART IN A BEAM

Nothing runs unless you list it.

1. See the menu: roster/available.json. Each entry has an "id" (harness:model:effort:skillset), the model, the harness,
   the effort level, the cost class and a status:
     available / enabled  can be selected
     blocked / parked     cannot (the reason is written next to it)
   Unknown values are null, never zero.

2. Pick: write a selection.json in your Beam folder:

   {"beam": "B1", "status": "selected by the owner", "selected": [
     {
       "config": "claude-code:claude-sonnet-5-6:medium:none",
       "wave": "first",
       "repeats": 1,
       "owner_approved_by": "<your name>",
       "owner_approved_at": "2026-01-01T12:00:00Z"
     }
   ]}

   Two optional lines: "requested_model_id" (copy it from the roster entry; if present it must match), and
   "substitution_acknowledged": true. The second is required for an entry whose id status says disclosed_substitution
   (the model that runs is not the one in the label).

3. Check: python3 tools/check_selection.py <beam folder>/selection.json
   It must print OK. It refuses an id that is not in the roster, a repeated id, a missing approval name or time,
   a blocked or parked model, a changed requested model id, and an unacknowledged substitution.

4. Selecting is not launching. Freeze the resolved configuration (model id, harness version, effort, skillset, route) and
   its hash when a run starts, so a later edit here never changes a run that already started.

To add a configuration (another effort level, for example), put it in roster/custom.json (same shape, ignored by Git).

A lens (lens/presets/, or your own in lens/custom/) assigns roster ids to disciplines and nothing else, so to offer
another effort level in a lens you add a roster entry for it.
