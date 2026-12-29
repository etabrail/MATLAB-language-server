# Changing a binding in a nested function

The [follow-up study](binding-expressions.md) covers all 14 deferred edits below.

The [local edit study](local-edits.md) left this case to MATLAB.
Adding the marked assignment makes `abs(v)` index the parent
variable. Removing it restores a function or unbound reference.
The nested source stays the same.

```matlab
function y = trial(x)
    abs = x;  % Add or remove this assignment.
    y = inner(1);
    function z = inner(v)
        z = abs(v);
    end
end
```

On server `411a447`, 32 edits of the original `local-capture`
workload took **20.109 ms** at the median and 60.078 ms at p95.
The next query for an unchanged neighbor took 1.849 / 2.500 ms.
The first working prototype reduced the median from 19.753 to
2.105 ms in a fresh paired run. It won 32/32 pairs. See the
[Serena study](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_nested_bindings.md)
for both launch orders, additional workloads and the cost of looking
up the external function after a removal.

## Which changes can reuse the previous MATLAB parse?

We tested 25 expressions in both directions. Each pair used the same
source except for the assignment in the parent. We compared the
nested scope with a fresh MATLAB result after making the line
positions relative to the nested declaration in the first trial.
Later trials compared the complete document, excluding only
`timeToIndex`.

1. **Move records with the same name.** We moved each matching
   identifier between the variable and call lists. On removal we
   took the first identifier in parentheses as the first argument.
   Only 45/50 results matched. In `f(abs)`, binding `abs` also changes
   the dispatch information on `f`. The field name `abs.v` did not
   match `abs`. In `abs(end)` the word `end` is not a variable
   argument. We rejected this version.
2. **Restrict the expression and track argument columns.** We
   accepted direct reads, numbers and one-argument calls in simple
   arithmetic assignments. We rebuilt the first argument from
   variable positions on the line. All 30 accepted results matched.
   We still deferred 20 edits, including `sin(abs(v))`.
3. **Use MATLAB's existing identifier ranges.** We used the old
   parse to find every identifier on the affected assignment lines.
   We collected the variable names after the edit before assigning
   call metadata. This handled 42/50 of the original comparisons.
   We extended the set to 60 expressions. All 106 accepted results
   matched. These include two control edits with no nested use.
   We left 14 edits to MATLAB.

The [expression results](nested-binding-expressions.csv) give each
right-hand side and edit direction. A blank means that the earlier
trial did not run that expression. A decline means that the updater
requested the full parser. The file displays a line break as `\n`.

## How does the updater decide?

[StatementEdit](../src/indexing/StatementEdit.ts) collects the old
and new assignment targets separately. A removed variable can become
a call in the replacement itself. The updater checks retained uses
before accepting that change.

[CaptureEdit](../src/indexing/CaptureEdit.ts) scans retained lines
for those names. It skips whole comment lines. Each affected code
line must belong to a descendant of the edited function and must
remain unchanged. The left side must be a simple assignment to a
different name. This excludes a shadowing parameter, a second write
and a retained use in the parent. An expression with fields, quoted
text, a vector subscript or an anonymous function still needs MATLAB.

The updater keeps the old ranges and components. It reclassifies
reads and restores `firstArgIdName` only for a simple variable in
the first argument position. It puts both lists in source order.
[UpdateFunctionParse](../src/indexing/UpdateFunctionParse.ts)
moves the ranges with the rest of the document. The old snapshot
remains valid. The protocol and cache policy stay the same.

## How much does this cost in Node?

Each cell gives median / inclusive p95 in **microseconds**.
Each build ran 30 warmups and 120 measured calls per direction.
The benchmark rotates build order. It checks each accepted result
against independent MATLAB output on the first warmup. A deferred
call excludes all subsequent MATLAB work.

| Expression | Baseline | First prototype | Final |
| --- | ---: | ---: | ---: |
| direct | 8.75 / 24.09 (defer) | 25.70 / 58.51 | 22.80 / 52.42 |
| large | 72.55 / 134.56 (defer) | 144.15 / 256.21 | 142.35 / 324.11 |
| many | 8.30 / 32.87 (defer) | 48.90 / 112.18 | 32.90 / 104.99 |
| argument | 6.80 / 13.65 (defer) | 19.25 / 34.83 | 17.60 / 30.90 |
| composed | 5.00 / 15.96 (defer) | 9.50 / 44.91 (defer) | 13.40 / 63.87 |
| vector | 5.10 / 7.30 (defer) | 9.55 / 13.21 (defer) | 8.60 / 12.00 (defer) |
| local | 16.85 / 34.71 | 14.05 / 37.82 | 13.70 / 26.52 |

The grouped name lookup reduced the median from 48.90 to 32.90
microseconds for 32 calls. Checking a vector subscript cost 3.50
microseconds more than the baseline. All three versions deferred it.
The local control adds or removes the same assignment with no use
of the name in the child.

The [5,040 timings](nested-binding-updates.csv) identify the
baseline as 0, the single-argument prototype as 1 and the final
version as 2. Pair by expression, edit and round. The prototype
results document an intermediate build. The command below compares
the two published builds, numbered 0 and 1 in that run.

## Reproduce

Use the server checkout at `411a447` for `$base`. Install
dependencies in both checkouts. Put MATLAB on the path. Run from
the updated checkout.

```powershell
node tests/helpers/benchmarkNestedBindings.cjs $base .
node --import tsx tests/helpers/verifyFunctionEdits.ts
npm.cmd test
npm.cmd run lint
npm.cmd run package
node build/checkBundle.cjs --live
```

The [differential test](../tests/helpers/verifyFunctionEdits.ts)
matched 692 incremental results with independent MATLAB parses.
It checked previous snapshots for mutation. The 171 additional
comparisons included a switch between two bindings, siblings,
grandchildren, an edit in the middle scope, a late assignment
and 48 successive changes with distinct source text. The test
also checked the 14 deferrals in both edit directions combined.

We also checked [44 transitions](nested-binding-fixtures.csv)
from the live Serena generators. We took revisions 0 through 4
of each workload and used the name `trial`. For each transition
we compared the update with a fresh MATLAB result and checked
the prior snapshot. All 36 accepted updates matched. The two
vector-subscript workloads deferred all eight transitions.

TypeScript, lint and 1,471 tests passed. The live bundle resolved
`bundleProbe.m` on protocol 56. The baseline, prototype and final
production builds each reported seven webpack warnings. We used
Windows 11 Pro, an Intel Core Ultra 9 285H, Node 26.15.1 and
MATLAB R2026b. Other comparisons ran on the same host. These
measurements describe the generated edits on that machine.
