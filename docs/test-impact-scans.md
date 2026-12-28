# MATLAB test-impact scans

See [workspace reuse across reverse searches](impact-workspace.md) for the next set of trials.

A test-impact search with 32 callers and 224 unrelated functions took
**17.5 ms** in the median RPC, down from **76.4 ms**. The complete Serena
request fell from 95.2 to 30.8 ms. Each caller had its own test script.
The server traced 33 non-test functions and returned all 32 test chains.

## Locate the cost

A reverse search starts at every non-test function in this example.
Each search prepared the same 289 files. The traversal therefore made
9,537 file preparation visits per request. A separate Node CPU profile
recorded 272 samples with `prepareReferenceFiles` on the stack and 112
with `collectCandidatesForFile`. The 1,061 samples include process startup,
four warmups and ten measured requests. Async stacks overlap. We used
this trace to select trials and excluded it from the timings.

## Test one hypothesis at a time

The [samples](test-impact-scans.csv) give elapsed times in ms.
The following table shows median RPC times with the control client.
The changes are cumulative. Each workload used one named seed, one
call per caller and a separate test script per caller.

| Trial | Other functions | Callers | Rounds | Base | Prepare once | Filter names | Skip empty passes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| passes-small | 8 | 1 | 24 | 4.049 | 3.105 | 2.672 | 2.658 |
| passes | 256 | 32 | 24 | 83.623 | 48.384 | 29.961 | 22.596 |
| passes-wide | 64 | 64 | 20 | 80.504 | 46.821 | 32.750 | 26.997 |

1. **Reuse file analysis** (`prep`). Keep scopes and dynamic call analysis
   on the test-impact graph for one attempt. Rebuild each scan's map in
   search order. Recompute files with path builtins that can be shadowed.
   Recompute ambiguous import events because `clear(which(...))` can name
   the current definition. Failed and skipped entries still use the current
   scan's diagnostics. This step won 24 of 24 `passes` rounds.
2. **Filter unrelated files** (`filter`). A reference or exact import of
   a public function contains its terminal name. Skip the identifier
   search when the source lacks that name and has no ambiguous imports.
   Keep the full search for missing source text and other target kinds.
   Dynamic dispatch runs separately. This step beat `prep` in all 24
   `passes` rounds.
3. **Skip empty passes** (`skip`). Test for global clears, eval calls,
   directory changes, path mutations and string dispatch before building
   per-scope helpers. The separate script execution pass still handles
   `run`. This step beat `filter` in 23 of 24 `passes` rounds and only
   13 of 24 small rounds.
4. **Reuse the key and import decision** (`key`). Pass the existing
   canonical key into the read tracker. Record import ambiguity during
   preparation. In a new group of 24 rounds per workload, the RPC median
   fell from 24.022 to 17.067 ms on 32 callers and from 22.156 to
   20.053 ms on 64 callers. These trials won 20 and 18 rounds. The small
   case won 11 rounds. Keep both changes for larger traversals.

The graph releases its map after the attempt. During traversal the map
holds one entry per reusable file. The server still checks the tracked
reads and workspace snapshot. A retry creates a new graph. A regression
test traces an indirect call through `feval`, retains a coverage gap from
an unrelated `clear import` and checks both results after disk edits.

### Rejected trial

We tried building a set of words from each source in place of the
substring test. The prototype used `new Set(text.match(/[A-Za-z]\w*/g))`
on the ASCII fixtures. Both variants used the new client. The control
used the final substring search. Each trial had 24 rounds.

| Trial | Other functions | Callers | Substring RPC | Word set RPC | Word set wins |
| --- | ---: | ---: | ---: | ---: | ---: |
| index | 256 | 32 | 16.739 | 14.953 | 19 |
| indexSparse | 1024 | 4 | 12.985 | 13.942 | 6 |
| indexDense | 64 | 64 | 19.169 | 20.020 | 12 |

The word set helped the first workload. The other two RPC medians rose.
It also retained a set per file. We kept the substring test. Client time
varied between workers even with identical client code. We used the RPC
interval to decide between server variants.

## Confirmation

The [paired study](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_impact_performance.md)
reports total request costs and live MATLAB results. Its `branch` run
compared the complete builds over 32 rounds. The final RPC won all
32 rounds. The p95 fell from 99.730 to 24.358 ms.

The filter and empty-pass changes also apply to individual reference
queries. We checked these with the original reference workload. On 512
functions with four callers (`references`), median RPC time fell from
6.206 to 4.785 ms. The complete request won only 18 of 32 rounds. On
256 callers (`refsDense`), the RPC fell from 15.564 to 14.382 ms.
Total p95 rose from 87.154 to 91.109 ms. These figures do not establish
a consistent tail latency improvement for ordinary navigation.

## Repeat the measurements

The control used this repository at `60d71a6` and Serena at `d737c11f`.
The Windows host used an Intel Core Ultra 9 285H, Node 26.15.1 and
Python 3.13.18. Each indexed worker ran a separate Node harness and
Python client on the same tree. The harness supplied parsed declarations
and a fixed MATLAB path map. The driver rotated the first worker after
each round, discarded four warmups and compared full result representations
outside the timers. RPC time includes stdio and JSON conversion. It
excludes source capture and client admission.

Use the checkout setup and commands in the paired study. To reconstruct
the intermediate builds, start with the control. Apply the graph,
dependency and file preparation changes for `prep`. Initially check for
ambiguous events directly in the cache condition. For `filter`, add
the public function check to `WorkspaceReferenceScan.ts` with the same
inline event test. Add the empty-pass check for `skip`. All three
intermediate builds still use `getEntry(prep.uri)`. The final build
shares the ambiguity flag and uses the canonical key.

Use the following from Serena with its Python environment. The
`$prep`, `$filter` and `$skip` variables point to those server checkouts.

```powershell
$trials = @('--pair','base',$c,$b,'--pair','prep',$c,$prep,'--pair','filter',$c,$filter,'--pair','skip',$c,$skip)
python $f @trials --impact --files 256 --callers 32 --rounds 24 --output passes.csv
python $f @trials --impact --files 8 --callers 1 --rounds 24 --output passes-small.csv
python $f @trials --impact --files 64 --callers 64 --rounds 20 --output passes-wide.csv
python $f --pair base $c $skip --pair key $c $m --impact --files 256 --callers 32 --rounds 24 --output key.csv
python $f @pair --files 512 --callers 4 --rounds 32 --output references.csv
python $f @pair --files 256 --callers 256 --rounds 24 --output refsDense.csv
```

The CSV includes the earlier three-way `filter` and `short` pilots.
They used the first three builds for 18 rounds. The `key-small` and
`key-wide` runs used the same trees as `passes-small` and `passes-wide`.
