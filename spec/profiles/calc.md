# Profile `calc` — calculation

For a domain where the product shows people numbers: what is computed, from what, and where a person
sees it. Directory: `spec/<product>/calc/`.

| File | Kind | Contents |
|---|---|---|
| `principles.yaml` | records | Cross-cutting rules that no quantity may break |
| `quantities.yaml` | records | Quantities and their definitions |
| `surfaces.yaml` | vocabulary | Places where a number reaches a person: screens, reports, assistant answers |
| `stages.yaml` | vocabulary | Layers of the calculation, in order from input to text |

## Principle

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | `P<n>` |
| `name` | no | Short name |
| `statement` | yes | The rule, in domain words |
| `basis` | yes | Structured basis |
| `status` | yes | Common lifecycle |

## Quantity

One definition for every surface where the quantity is shown.

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Latin key; labels in code and tests cite it |
| `name` | yes | Name as a person sees it |
| `unit` | yes | Unit as a person sees it |
| `definition` | yes | How the value is obtained, in words. Observable rules, not mechanism |
| `basis` | yes | Structured basis |
| `status` | yes | Common lifecycle |
| `stage` | when `active` | Layer id from `stages.yaml`. A quantity depends only on its own or earlier layers |
| `depends_on` | no | Quantity ids it is computed from |
| `principles` | no | Principle ids that apply to it |
| `shown_on` | no | Surface ids where it is shown; empty for an internal quantity |
| `examples` | no | `given → expected` lines that hold |
| `counterexamples` | no | `given → not this` lines: tempting wrong answers |

`depends_on` and `stage` are added by `dev-plan` on activation; the product agent may leave them out.

## Surface and stage

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Latin key |
| `name` | yes | Name as a person sees it |

## Binding

The service's block `domains.calc` of `spec-binding.yaml` ([spec README](../README.md#service-binding)):

```yaml
domains:
  calc:
    surfaces:                         # where each surface enters the code
      <surface>: {code: <path>}
    quantities:                       # only the quantities that need more than a label
      <id>:
        params: [<module.path>:<Name>[.<field>], …]   # thresholds by name, never copied values
        variants: <why several implementations, and which test keeps them equal>
        deviations:                   # where the code contradicts the definition, while a task is open
          - task: <task url>
            note: <what differs>
            awaits: decision          # optional: the definition waits for the owner; no deviation test yet
        tests: todo                   # no labelled test yet; never added to an existing quantity
    principles:
      <id>: {tests: todo}
    exclude: [<id>, …]                # active records another service implements
    watch: [<path prefix>, …]         # impact lists, under these prefixes, changed unlabelled functions in code
                                      # and changed lines of other files (a threshold YAML) that name no record
    probes: <path>                    # probe registry (below), optional
    golden:                           # reference set (below), optional
      file: <path>
      test: <path of the golden test>
      update_env: CALC_GOLDEN_UPDATE  # the test rewrites the file instead of comparing
      database_env: <VAR>             # optional: the command refuses to run without it
      args: [<pytest arg>, …]         # optional
```

What `spec-check check` holds for every active quantity in scope:

- it has a labelled implementation (`@calc("<id>")`), a param or a deviation; params resolve in the source;
- several implementations need `variants` (with a test of kind `variants`) or a deviation; `on=` names surfaces
  from its `shown_on`;
- it has a test of kind `definition`, or `tests: todo` — and `tests: todo` goes once such a test exists;
- each deviation without `awaits` has its test of kind `deviation` under a strict `xfail` with the task as reason;
  such a test without a matching deviation is a finding;
- with `probes`: each (quantity, surface of `shown_on`) has exactly one probe or one «no probe» entry with a reason;
- with `golden`: the file has an entry for every probe and nothing else.

### Probes and the reference set

A probe reads a quantity from a surface of the service's demo object: what a person sees, not a recomputation.
The registry is a Python module the scan reads as text:

```python
@probe("<quantity>", "<surface>", breaks={"<principle>": "<task url>"})   # breaks: principles it violates now
def amount_on_overview(demo): ...

@reference("<quantity>")            # the value by definition from the raw data
def amount_by_definition(demo): ...

no_probe("<quantity>", "<surface>", "<why the surface cannot be probed>")
```

`breaks` names a principle of the quantity and a task of its `deviations`. The reference set (`golden.file`) holds
every probe's value; its diff in a PR shows which numbers a person sees have moved. The service's golden test uses
the helpers of `spec_check.profiles.calc_golden` (four digits, an absolute tolerance of one unit of the last).

## Not here

The values of params, the code, its labels and the reference values stay in the service repository.

Example: [`spec/example/calc/`](../example/calc/).
