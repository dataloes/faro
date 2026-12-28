# Practice provider

A small stand-in for a model service, for offline runs and tests. It is **not a model**: it replies with what a
scenario file scripts (text, tool calls, errors, delays), scores nothing, and listens on loopback only.
It speaks the OpenAI and Anthropic wire styles, standard library only. `harness/pi` uses it for its mock routes.

Start it: `python3 harness/mock/serve.py --scenario harness/mock/sample.json --port 0 --log /tmp/mock.jsonl`
The first output line says which port it got. Check a log: `serve.py --verify-log FILE`.

Scenario format: `mp_scenario.py`. Log format: `mp_chainlog.py`. Tests: `python3 harness/mock/test_mock.py`.
