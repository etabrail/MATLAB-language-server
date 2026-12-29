# Fourteen nested binding edits

The [path lookup study](path-edits.md) follows the restored calls after binding removal.

All 14 edits that the [nested binding study](nested-bindings.md)
sent to MATLAB now use the incremental updater. Each result matched
an independent MATLAB R2026b parse. The seven expressions below
stay in the child. Only the parent changes.

```matlab
function y = trial(x)
    abs = x;  % Insert or remove this line.
    y = inner(x);
    function z = inner(v)
        z = abs(v).field;
    end
end
```

On baseline `b048d5c`, the first nested symbol took 18.898 ms at
the median and 57.190 ms at p95 across 98 initial edits. In the
first paired run the median fell from 26.370 to 3.358 ms. The
[Serena study](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_binding_expressions.md)
includes both launch orders, fresh revisions and navigation results.

## What changed in the parse?

| Case | Code in the nested function | Observation |
| --- | --- | --- |
| result_field | `z = abs(v).field;` | The parser records `abs` and its argument separately. |
| dotted | `z = abs.v;` | The parser records `abs.v` with two components. The first component determines the binding. |
| same_line | `z = abs(v); z = abs(v);` | Both reads change. Both assignments still define `z`. |
| comment | `z = abs(v) % abs;` | Only the first `abs` is code. |
| row_vector | `z = abs([1 v]);` | The vector has no simple first argument name. |
| range | `z = abs(1:2);` | A range can be a call argument or an index. |
| two_lines | `z = abs(v)` followed by `z = z + abs(1);` | The first line has no semicolon. Both lines need new reference records. |

## Trials and decisions

For each trial we added and removed the parent assignment. We
compared all fields except `timeToIndex`. We also checked that
the previous parse stayed unchanged. The wider sample included
the 14 original edits, 126 related edits and 128 additional edits.
These include combinations of fields, calls, vector indices,
comments, assignments and controls. The counts describe this
sample only.

| Trial | Original matches | All matches | Incorrect | Deferred |
| --- | ---: | ---: | ---: | ---: |
| Baseline | 0/14 | 10 | 0 | 258 |
| Accept more assignment forms | 12/14 | 161 | 83 | 24 |
| Use the first component | 14/14 | 235 | 9 | 24 |
| Exclude bare colons | 14/14 | 224 | 0 | 44 |

1. **Test the line grammar.** We removed trailing comment text,
   allowed an omitted final semicolon and checked each assignment
   separately. We allowed dots, square brackets and ranges. This
   failed in both directions for `abs.v`. The full name did not
   equal the parent variable name.
2. **Test the binding and call metadata.** We compared the first
   component with the parent variable. This transfers `abs.v`
   without transferring `v.abs`. MATLAB gives the direct call
   `abs(v)` a first argument name. It omits that field for the
   qualified call `abs.v(v)`. Applying both rules fixed the 14
   cases. The wider sample still found nine incorrect removals.
3. **Separate ranges from bare colons.** In `abs(:)`, MATLAB
   records a variable even after removal of the assignment. The
   same issue affected `abs(v,:)` and other reads in that scope.
   We left assignments with a bare colon to MATLAB. This removed
   all nine mismatches and deferred 11 additional matches. We
   kept that tradeoff. Both directions of `abs(1:2)` still use the
   updater.

The [decision log](binding-expression-decisions.csv) gives the
expression and direction for each trial. The four result columns
follow the trial order. Each row substitutes its `rhs` in
`z = RHS;` above. Expand a literal `\n` as a line break. The
semicolon after a percent sign is part of the comment.

[CaptureEdit](../src/indexing/CaptureEdit.ts) uses the stored
identifier and component ranges on retained lines. It checks the
left side of every assignment. A write to a name under review
still requires MATLAB. The full parser also handles quoted text,
function handles and array rows separated by semicolons.
The change uses the existing protocol and cache policy.

## Isolated updater cost

The [benchmark](../tests/helpers/benchmarkNestedBindings.cjs)
measures the Node updater alone. Each cell gives median / inclusive
p95 in **microseconds** over 120 additions and 120 removals.
Each direction has 30 discarded warmups per build. The first
warmup checks accepted output against MATLAB. The builds alternate
first position. A deferred time stops before the MATLAB call.

| Expression | Baseline | Updated |
| --- | ---: | ---: |
| result_field | 11.500 / 45.400 defer | 22.000 / 75.030 |
| dotted | 9.300 / 32.585 defer | 17.800 / 60.040 |
| same_line | 7.400 / 11.800 defer | 15.750 / 33.835 |
| comment | 7.300 / 42.670 defer | 13.700 / 65.215 |
| row_vector | 6.700 / 10.315 defer | 13.350 / 20.005 |
| range | 7.000 / 10.115 defer | 13.450 / 24.540 |
| two_lines | 8.350 / 25.065 defer | 18.200 / 34.485 |
| bare_colon | 9.350 / 50.640 defer | 9.100 / 60.185 defer |
| direct | 16.400 / 42.505 | 16.500 / 47.210 |
| large | 153.100 / 543.675 | 147.850 / 452.265 |
| many | 30.050 / 68.255 | 26.200 / 59.295 |
| argument | 16.550 / 30.235 | 16.900 / 29.615 |
| composed | 16.400 / 35.845 | 17.000 / 46.905 |
| vector | 6.500 / 14.230 defer | 12.400 / 28.240 |
| local | 11.500 / 15.910 | 13.000 / 16.305 |

The updated routine spent 13.350 to 22.000 microseconds at the
median on the seven target expressions. The baseline returned
sooner because it deferred the work. The `vector` control is
`abs([v])` from the previous live study. The `row_vector` case
uses `abs([1 v])`. The [7,200 samples](binding-expression-costs.csv)
identify the baseline as 0 and the update as 1. Pair by expression,
direction and round.

## Reproduce

Set `$base` to a checkout at `b048d5c`. Install dependencies in both
checkouts. Put MATLAB on the path. Run from the updated server root.

```powershell
node tests/helpers/benchmarkNestedBindings.cjs $base .
node --import tsx tests/helpers/verifyFunctionEdits.ts
npm.cmd test
npm.cmd run lint
npm.cmd run package
node build/checkBundle.cjs --live
```

The [differential test](../tests/helpers/verifyFunctionEdits.ts)
matched 744 updates against MATLAB. This includes 52 new comparisons
and the two directions of each original expression. It also verified
20 deliberate deferrals. TypeScript, lint and 1,472 tests passed.
The live bundle resolved `bundleProbe.m` on protocol 56. Both
production builds reported seven webpack warnings.

Measurements used Windows 11 Pro, Intel Core Ultra 9 285H,
Node 26.15.1, MATLAB R2026b and Python 3.13.18. Other tests and
live comparisons overlapped some measurements.
