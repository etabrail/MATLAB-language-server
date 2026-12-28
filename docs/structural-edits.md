# Inserting and removing statements in an open MATLAB buffer

The [fresh edit study](fresh-edits.md) sped up changes to names and
numbers. A change to the line count still sent the whole buffer to
MATLAB. This study asks which statements the server can insert or
remove while keeping the same symbol data as MATLAB.

The final comparison added one new assignment per edit to a function
with 500 existing assignments. The median time to the first workspace
symbol fell from **289.988 to 3.303 ms**. The update won all 32 pairs.
Toggling a `for` loop still required MATLAB. That test gave no consistent
gain. See the [workloads and results](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_structural_edits.md)
and [individual observations](https://github.com/etabrail/serena/blob/main/docs/_static/matlab-structural-edits.csv).

See [replacing assignments](assignment-edits.md) for changes to existing expressions.

## Does the old structure repeat?

We kept `calc0.m` open. Each change renamed a nested function and its
call, changed a number and alternated inserting and removing
`y = abs(y);`. On `893bc05`, 32 changes took 21.070 ms at the median
and 42.496 ms at p95. The next query on an unchanged file took
1.913 / 2.643 ms. These measurements used 64 files across eight packages.

We tested keeping one earlier parse. On a miss, the `history` build
tried the previous source and raw parse for the same URI, session and
analysis limit. It applied the existing name and digit update to that
parse. It then retained the current input for the next miss.

| Trial | Change | Baseline | History | Wins |
| --- | --- | ---: | ---: | ---: |
| `toggle` | Alternate two statement counts | 20.692 / 28.625 | 2.369 / 3.501 | 32/32 |
| `monotonic` | Append one assignment per version | 23.336 / 32.751 | 23.410 / 26.820 | 14/24 |

Timing cells give median / inclusive p95 in ms. History helped when
the same two structures recurred. Growing the function produced a
different structure on every edit. We dropped the extra retained parse.

## Can we update the affected rows directly?

We compared raw MATLAB results for successive versions. An assignment
to an existing parameter adds a definition and a reference at the
target. A call such as `abs(y)` adds a call with `firstArgIdName`
and a reference to `y`. The enclosing ranges and later statements
move by the number of lines added. We tested these rules against the
same growing workload, then added a complete `if` block per version.

| Initial trial | Rounds | Baseline | History | Direct update |
| --- | ---: | ---: | ---: | ---: |
| `three`, assignments | 24 | 21.579 / 49.728 | 22.809 / 50.484 | 2.201 / 3.801 |
| `branch`, conditionals | 16 | 27.714 / 36.247 | 28.803 / 34.258 | 2.610 / 3.366 |
| `several`, 500 existing assignments | 12 | 254.225 / 302.310 | n/a | 3.250 / 5.258 |

The direct update won every pair in these pilots. We found two
problems when we tried more contexts.

1. **Nested blocks came back in the wrong order.** The first version
   inserted each block at its opening line. Ten comparisons failed
   inside existing control flow. MATLAB lists inner blocks before
   their enclosing block. Sorting by the closing position when
   inserting and removing entries fixed all ten comparisons.
2. **A numeric edit hid a later insertion.** The next build found the
   first different line after accounting for renamed calls. When a
   number changed above the new statement in a nested function, the
   server still asked MATLAB to parse it. The `ordered` run of
   `nestedAB` took 21.115 ms at the median against 21.912 ms, with
   15/24 wins. The final version ignores digit changes while locating
   the insertion. It checks each aligned token before it accepts the
   update. We repeated all five `ordered` runs on the final build.

## What qualifies?

[StatementEdit](../src/indexing/StatementEdit.ts) locates one span of
whole lines in a function or nested function. The next retained line
must be a known statement boundary, a nested declaration or the function
end. The changed lines can contain assignments to input or output
parameters. Operands can be parameters or decimal integers. The
updater accepts a single binary arithmetic operation or a direct call
with one parameter. It can also add or remove one `if` block around
the assignments. Its condition compares a parameter with an integer.

[UpdateFunctionParse](../src/indexing/UpdateFunctionParse.ts) checks
the other lines for a consistent nested rename and digit changes.
It updates references, declarations, sections, scope ranges and
control flow. It preserves the old parse and uses the existing commit
path for the new version. The protocol remains at 56.

MATLAB handles new bindings, loops, variable indexing in an inserted
expression, changes to explicit sections and other unsupported edits.
A change to a file with a script body, a class, a continuation marker
or an arguments block also uses MATLAB.

## Verification

Run `npm test` and `npm run lint`. With MATLAB on the path, run
`node --import tsx tests/helpers/verifyFunctionEdits.ts`. The helper
checks each previous result for mutation. It compares each new result
with a separate MATLAB parse, excluding only `timeToIndex`.

- All 234 successive updates matched MATLAB R2026b. The suite includes
  140 name and digit edits, 70 insertions and removals in five contexts
  and 24 edits to a nested function body.
- Two exploratory sets covered 628 before/after pairs. Two starting
  versions had parse errors. The final updater accepted 566 changes.
  All matched. It left 60 to MATLAB.
- All 1,460 server tests, the TypeScript check and lint passed.
  Webpack reported seven warnings on both builds. The live bundle
  probe resolved `bundleProbe.m`.
