# CLI Behavior Evaluations

These evaluations launch the built CLI through a real terminal session and
check behavior at the user-visible boundary. They intentionally do not import
the Ink renderer or the queue implementation.

Run them with:

```bash
pnpm test:evals
```

The suite uses only local HTTP provider stubs and the system `expect` command.
It does not contact a model provider, publish a package, or change the user's
workspace. When `expect` is unavailable, the PTY cases are reported as skipped
so the normal package tests can still run.

Current coverage:

- Startup input during keyboard detection and a second intentional submission of the same text.
- Ink queue ordering and streamed answer ownership.
- Ink long-session PageUp/Home/End navigation and bounded live output.
- Ink idle Ctrl-C exit status.
- Approval denial and tool-loop continuation.
- ANSI fallback command completion at a narrow terminal width.
- EOF handling for the line-oriented boundary.
- Project skill discovery, explicit activation/deactivation, and Prompt
  isolation across consecutive requests.

## Coding evaluations

Run from the checkout root with workspace dependencies installed. The command builds the Desktop evaluator and its workspace dependencies. The older `pnpm test:evals` terminal tests remain independent.

```bash
pnpm eval:code --list
pnpm eval:code --run --cases merge-ranges,cart-total --attempts 2 --json
pnpm eval:code --config configs/model-routing.local.example.json --run --models default,reason --effort balanced --cases merge-ranges,cart-total --timeout-ms 120000
pnpm eval:code --history --json
pnpm eval:code --report <run-id> --json
```

With no arguments the command lists models and tasks. Only `--run` dispatches requests. The default is one attempt on each task, one model and a 90-second per-request timeout. Select one or two distinct model IDs from `--list`. The sample ID `reason` comes from the [local model example](../configs/model-routing.local.example.json). Both `--list` and `--run` accept an explicit `--config PATH` pointing at a trusted JSON configuration. Otherwise the user configuration applies. Explicit model environment settings pin the selection. Credential-less or disabled profiles may be unavailable.

The runner uses the same ordered cases and attempt limits for each model. It sends only the task description, starter and, on retry, a bounded reference to the same model's prior answer and a short failure summary. No repository code, session memory, tools or hidden answers go to the provider. The effort flag accepts `fast`, `balanced` (provider default) or `deep` and uses supported provider-specific controls. Keep effort, case selection, timeouts and attempt limits identical when comparing runs. Provider retries, model loading and other work on the host may affect wall time.

Some models use much of the completion budget for reasoning. For an `output-limit` result, consider **Allow longer answers for this run** or `--extended-output`. This can increase charges and latency. It applies equally to both models and leaves the shared session budget and sandbox limits in place. The report records `maxOutputTokens` and `timeoutMs`. The option resets after a successful launch in Desktop.

| Per-attempt setting | Output tokens | Default timeout | Maximum `--timeout-ms` |
| --- | ---: | ---: | ---: |
| Standard | 1,536 | 90 s | 120000 |
| Extended | 4,096 | 300 s | 300000 |

### Tasks and scoring

The first suite, `js-functions-v1`, asks the model to return a synchronous JavaScript function named `solve`. It tests small functions under fixed inputs. It does not measure repository navigation, patch review or multi-file integration.

| Task | Category | Acceptance focus |
| --- | --- | --- |
| `merge-ranges` | Bug fix | Overlapping inclusive ranges |
| `cart-total` | Bug fix | Discount rounding across a whole order |
| `balanced-brackets` | Feature | Mixed nesting and mismatched pairs |
| `group-expenses` | Feature | Aggregation and tie breaking |
| `dedupe-events` | Refactor | First-seen order and immutable inputs |
| `sort-releases` | Refactor | Semantic version ordering and immutable inputs |

- Each case has three original behavior checks and three hidden acceptance checks. A case passes only if all six checks pass. Refactoring acceptance also verifies that the answer preserves ordinary inputs and works with frozen ones.
- The overall rate divides passed cases by all selected cases. The first-pass rate counts only solutions accepted on the first attempt. Bug fix rate covers the selected bug fixes. Regressions count broken original checks in the retained assessments.
- Provider timeouts, provider errors and an unavailable sandbox are unjudged. If the reported completion count reaches the output limit without a usable answer, the report marks that attempt `output-limit` and unjudged. The remaining token budget can impose a lower limit on later requests. A local budget refusal stops the run as `failed` instead of recording a provider error; failed runs are kept for inspection but never used as routing evidence. An older single-attempt report with a receipt at the original per-request limit is recognized on read.
- A runnable solution returned at the limit is still tested. A malformed answer below the limit is an `invalid-response` failure because the task requires a specific function format. Unjudged outcomes count against end-to-end completion. If a later attempt cannot be judged, the previous assessed result is retained and the retry failure is recorded separately. A cancelled run is partial.
- Usage totals include reported tokens from all attempts. Missing usage and missing prices produce an unavailable cost. A budget is shared by the models in one run. The CLI exits with 2 for invalid options, 130 for cancelled runs and 1 for execution failures. Pass `--require-pass` to return 1 when a selected task does not pass.
- JSON reports contain aggregate counters and task outcomes. They exclude source code, responses, raw errors and prompts. The Desktop report download uses the same format. The last 20 project-scoped reports are kept in the user's `.dev-agent/coding-evals` directory.

### Repeat and compare

Use `--history` to find the IDs of saved reports in the current project. Substitute two IDs for `BASE_ID` and `NEW_ID`.

```bash
pnpm eval:code --from BASE_ID --json
pnpm eval:code --run --from BASE_ID --json
pnpm eval:code --compare BASE_ID,NEW_ID --json
pnpm eval:code --compare BASE_ID,NEW_ID --require-no-regressions
```

`--from` previews the original setup and maximum number of calls without contacting a provider. Add `--run` to repeat it. Both commands accept `--config PATH`. Renamed profiles are resolved by the exact provider and model label. If either original model is missing, the command stops. Repeats inherit the task list, model order, effort, timeout, output-token allowance and number of attempts. Supplying conflicting overrides is invalid. The new run gets its own ID and a `repeatOf` reference to the source. The shared per-run budget is fresh and uses the active configuration.

`--compare` reads saved results only. The first ID is the baseline and the second ID is the candidate. Reports must be complete and agree on the suite, case list, model identities, effort, attempt count and per-attempt limits. The comparison aligns model columns by provider and model name. A changed alias does not affect the comparison. The report identifies incompatible settings instead of computing scores across different conditions. Time and token differences are candidate minus baseline. Missing usage produces a null token difference.

| Before | After | Change |
| --- | --- | --- |
| Failed | Passed | Improved |
| Passed | Failed | Regressed |
| Same judged outcome | Same judged outcome | Unchanged |
| Either side unjudged, including an interrupted retry | Any | Excluded from score changes |

The comparison counts model and case pairs. This is separate from a single solution's regression count, which measures original checks broken inside that task. By default the command reports differences without failing the process. `--require-no-regressions` returns 1 when there is a regression, an unjudged pair, or incompatible settings. It permits unchanged failures. To require every task to pass, use `--require-pass` with `--run`. Invalid IDs or arguments return 2.

Human-readable run summaries and comparisons also show a per-model, per-category breakdown (`bugfix`, `feature`, `refactor`) with passed/total counts, unjudged cases and regressions. Comparison JSON includes the additive `categories` field; stored report fields and routing decisions are unchanged.

### Use results for routing

Set `routing.useEvaluations` to `true` to allow automatic routing to favor a stronger model over a cheaper one. Without this setting, enable it for a single session with `:route eval on` or **Model routing → Use coding evaluations**. The [local example](../configs/model-routing.local.example.json) already opts in. After a run, try these checks in the same project directory.

```bash
pnpm cli --config configs/model-routing.local.example.json --preview-route "Fix checkout rounding" --json
pnpm eval:code --history --json
```

The preview makes no model requests. A decisive result has `routing.reason` equal to `evaluation`. Each entry in `routing.evaluation.comparisons` identifies a report and includes the two pass counts. A tie or unjudged result between two models also provides a report ID under `routing.evaluation.reference`. Look it up with `pnpm eval:code --report <run-id>`.

- The selected tier must have at least two distinct models after budget and session reliability checks. A fixed model or manual tier bypasses scoring. A local heuristic recognizes explicit bug fixes, features and refactors. Other requests retain the normal ranking. Automatic fast mode ordinarily handles greetings and short text transformations. To use fast comparisons for coding, explicitly map a category to `fast` in `routing.taskTiers`. See the [fast example](../configs/model-routing.fast.example.json).
- The reader checks up to 20 current-project reports, using completed `js-functions-v1` runs from the last 30 days. For each exact provider/model pair it uses the newest run at the selected effort containing both tasks in the category. Each direct comparison shares task IDs, an attempt limit and a timeout. It never combines single-model runs or repeated attempts into artificial samples.
- A provider error or timeout, missing sandbox, exhausted output without a usable answer, or interrupted retry on either side invalidates that comparison. A candidate program timing out inside the sandbox counts as a failed solution.
- The preferred model must have more passes than each other eligible model in a direct comparison. A tie, missing comparison, cycle or unjudged pair that prevents such a winner leaves ordinary price, latency and configuration order in effect. No score authorizes another model, changes the budget or starts a new run.
- These small JavaScript tasks are a limited signal. Model names may refer to different weights after a provider update. Re-run comparisons after changing models or turn the preference off with `:route eval off`.

### Execution boundaries

A Node worker hosts QuickJS WebAssembly. Each assertion gets a fresh guest runtime with a 4 MiB memory limit, a 256 KiB stack and an interrupt deadline of 75 ms. The host also terminates a stalled worker. No filesystem, process, networking or host JavaScript bridge is installed. The parent compares only primitive results against its own expectations. Model answers are capped at 8 KiB and are never passed to a shell or evaluated by Node.

For offline regression coverage use the Desktop tests in `apps/desktop/tests/coding-eval*.test.ts` and `team-eval-routes.test.ts`. They exercise real candidate execution, local provider fixtures, cancellation, restart, report integrity and isolation. They do not require API keys.
