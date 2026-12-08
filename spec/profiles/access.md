# Profile `access` — access rules

For a domain where the product decides who may do what: which subject can or cannot perform which action on
which resource, under which condition. Directory: `spec/<product>/access/`.

| File | Kind | Contents |
|---|---|---|
| `rules.yaml` | records | Access rules |
| `default.yaml` | records | The stated default: what happens to a request no rule allows |
| `subjects.yaml` | vocabulary | Roles and actors |
| `resources.yaml` | vocabulary | Resources and the actions on them |

## How rules combine

- **Deny by default, stated.** A request that no active rule allows is denied. `default.yaml` says so in one active
  record with `effect: deny`; the check fails without it, and an `allow` default is a finding.
- **Order-free.** No two active rules with the same subject, action and resource have opposite effects under
  overlapping conditions. Where an allow and a deny meet, their conditions are written to be disjoint, so the
  outcome never depends on which rule is read first.
- **Per subject.** A person acting in several roles is allowed when one of their subjects is allowed and none is
  denied.

## Rule

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Latin key; labels in code and tests cite it |
| `statement` | yes | The rule as an observable fact: who can or cannot do what, on which resource, under which condition |
| `subject` | yes | Subject id from `subjects.yaml` |
| `action` | yes | Action name; one of the resource's `actions` when it lists them |
| `resource` | yes | Resource id from `resources.yaml` |
| `effect` | yes | `allow` \| `deny` |
| `conditions` | no | `<attribute>: <value>` or `<attribute>: [<value>, …]`; all must hold. No conditions — always |
| `basis` | yes | Structured basis |
| `status` | yes | Common lifecycle |
| `examples` | no | `request → outcome` lines that hold |
| `counterexamples` | no | `request → not this outcome` lines: tempting wrong answers |

Two rules' conditions **overlap** unless an attribute both of them name has no value in common: an attribute only one
rule names constrains nothing in the other. Attributes are domain words (`same_organization`, `invoice_state`),
not code names.

## Default

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Usually `default` |
| `statement` | yes | What is denied, in domain words |
| `effect` | yes | `deny` |
| `basis`, `status` | yes | As for a rule |
| `examples` | no | Requests no rule allows |

## Subject and resource

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Latin key |
| `name` | yes | Name as a person sees it |
| `actions` | no (resource) | Action names a rule may use on this resource |

## Binding

The service's block `domains.access` of `spec-binding.yaml` ([spec README](../README.md#service-binding)):

```yaml
domains:
  access:
    rules:                            # only the records that need more than a label
      <id>:
        enforced_by: [<path>[::<name>], …]   # enforcement points that cannot carry a label (a gateway config, a table)
        deviations:                   # where the code contradicts the rule, while a task is open
          - task: <task url>
            note: <what differs>
    exclude: [<id>, …]                # active records another service enforces
    watch: [<path prefix>, …]         # impact lists, under these prefixes, changed unlabelled functions in code
                                      # and changed lines of other files (a threshold YAML) that name no record
```

- **Enforcement points** are code labels: `@access("<id>")` on the function that decides or enforces the record
  (`from spec_check.runtime import access`), or a `spec: access/<id>` tag in any language. The default record is
  labelled where the final deny happens.
- **Tests** carry `@pytest.mark.access("<id>", kind=…)` or a `spec: access/<id>` tag. Kinds: `definition` (the
  default) — the record's own effect; `allow` / `deny` — that outcome for a case of the record (an allow rule's
  counterexample is a `deny` test); `deviation` — as in [calc](calc.md#binding), under a strict `xfail` whose
  reason is a task of the record's `deviations`.
- There is no `tests: todo`: an access rule goes active with its test.

What `spec-check check` holds for every active record in scope (rules and the default):

- it has an enforcement point: a label, an `enforced_by` entry or a deviation; `enforced_by` paths exist;
- it has at least one test of kind `definition`, `allow` or `deny`; a deviated record may have only its deviation test;
- each deviation has its `deviation` test, and such a test without a matching deviation is a finding;
- labels cite records of the domain that are not `superseded` or `deprecated`.

`spec-check norm` adds the docs side: required fields, subjects, resources and actions from the vocabularies,
well-formed `conditions`, no conflicting active rules, exactly one active default and it is `deny`.

## MAP

The default, the rules with their conditions, enforcement points and tested outcomes, the subject × (resource,
action) grid of active rules (an empty cell is the default), the deviations and the verification matrix.

## Not here

Role assignment, the code that evaluates the rules, and the test data stay in the service repository.

Example: [`spec/example/access/`](../example/access/).
