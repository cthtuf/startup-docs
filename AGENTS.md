# Agent instructions

Norm records live in `spec/<product>/<domain>/` — format, lifecycle and structured `basis` in
[spec/README.md](spec/README.md). After changing `spec/`, `requirements/` or `plans/`, run
`spec-check norm --docs .` (`tools/spec-check`). After writing or changing a plan, run
`spec-check ac --docs . --plan <slug>`: section 10 has the acceptance-criteria table
([plans/README.md](plans/README.md#acceptance-criteria)).

Asked to fork this repository or to sync a fork with upstream — follow [FORKING.md](FORKING.md) step by step.
