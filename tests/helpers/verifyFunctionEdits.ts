// Copyright 2026 The MathWorks, Inc.

// From the server root, run node --import tsx tests/helpers/verifyFunctionEdits.ts
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CodeInfo } from '../../src/indexing/FileInfoIndex'
import updateFunctionParse from '../../src/indexing/UpdateFunctionParse'

const sequences: string[][] = []
const bodies = [
    'y = CALL(x);',
    'y = CALL(CALL(x));',
    'y = CALL(x) + CALL(x + NUM);',
    'y = abs(CALL(x));',
    'if CALL(x) > NUM, y = x; elseif x > 0, y = CALL(1); else, y = 0; end',
    'switch CALL(x)\ncase NUM\n    y = x;\notherwise\n    y = 0;\nend',
    'y = [CALL(x), CALL(1), NUM*x];',
    'y = CALL(x.field);',
    'y = CALL(x(NUM).field) + x(NUM).other;',
    'y = CALL(x([1,\n        NUM]).field);',
    'y = x; y(NUM).field = CALL(x(NUM));',
    'apply = @(v) CALL(v); y = apply(x);',
    'y = CALL(x).field;',
    'y = x; for k = 1:NUM, y = CALL(y); end',
    'try, y = CALL(x); catch err, disp(err); end',
    'y = CALL(NUM) + x.^NUM;',
    'y = {x, CALL(x)};',
    'y = CALL(x);\n    %% Extra section\n    y = y + 1;',
    'y = CALL(x);\n    function z = other(v)\n        z = CALL(v);\n    end',
    'y = CALL(x);\n' + '    y = y + x;\n'.repeat(500)
]

function source (name: string, value: number, body: string): string {
    const code = body.replaceAll('CALL', name).replaceAll('NUM', String(value))
    return `function y = trial(x)\n    ${code}\n    function z = ${name}(v)\n        z = v + ${value};\n    end\nend\n`
}

// Include successive edits so range changes must compose in both directions.
for (const body of bodies) {
    const sequence: string[] = []
    for (const [name, value] of [['step9', 9], ['step10', 10], ['calculate', 123], ['f', 2],
        ['f', 1234], ['f', 1235], ['g', 1236], ['step9', 9]] as const) {
        sequence.push(source(name, value, body))
    }
    sequences.push(sequence)
}

// Rename direct calls across successive revisions with no nested declaration of the callee.
for (const body of bodies) {
    sequences.push(['step9', 'step10', 'calculate', 'f', 'sqrt', 'step9'].map((name, i) =>
        'function y = trial(x)\n    y = x + ' + (8 + i) + ';\n    ' +
        body.replaceAll('CALL', name).replaceAll('NUM', String(i)) + '\nend\n'))
}
const rotating = Array.from({ length: 53 }, (_, i) =>
    'function y = trial(x)\n    y = x + ' + i + ';\n    y = inner(1);\n' +
    '    function z = inner(v)\n        z = gain' + Math.max(0, Math.floor((i - 1) / 2)) + '(v);\n    end\nend\n')
sequences.push(rotating)

const structuralBodies = [
    'y = abs(y);',
    'y = x + 1;',
    'y = y - x;',
    'y = x * 5;\n    y = y / 2;',
    'y = 10;\n    x = sin(y);\n    y = x;',
    'if y > 0\n        y = abs(y);\n    end',
    'if x <= -1\n        y = x;\n        y = sin(y);\n    end'
]
const contexts = [
    'y = CALL(x);\nHERE',
    'y = CALL(x);\nHERE    y = y + 1;',
    'if x > 0\nHERE        y = CALL(x);\n    else\n        y = 0;\n    end',
    'y = CALL(x);\nHERE    if y > 1\n        y = abs(y);\n    end',
    'y = CALL(x);\n' + '    y = y + x;\n'.repeat(500) + 'HERE'
]
for (const context of contexts) {
    const sequence = [source('f9', 9, context.replace('HERE', '').trimEnd())]
    for (const body of structuralBodies) {
        const inserted = context.replace('HERE', '    ' + body + '\n').trimEnd()
        sequence.push(source('advance10', 10, inserted), sequence[0])
    }
    sequences.push(sequence)
}

// Change the name, the numeric value and the number of inner assignments together.
const nested: string[] = []
for (let n = 0; n <= 12; n++) {
    const extra = '        z = z + 1;\n'.repeat(n)
    nested.push(source('step' + n, n, 'y = CALL(x);').replace('    end\nend', extra + '    end\nend'))
}
sequences.push([...nested, ...nested.slice(0, -1).reverse()])

// Move calls, nested declarations, multiline references and block keywords in both directions.
for (const body of bodies.filter(body => !body.includes('%%'))) {
    const original = source('step9', 9, body)
    const indent = original.replace(/^    /gm, '\t')
    const notes = indent.replace('\n', '\n    % Apply the update.\n')
        .replace('\tfunction z', '\n% Local calculation.\n  function z')
    const revised = notes.replace('Apply the update.', 'Use the next value.')
    sequences.push([original, indent, notes, revised, original])
}

for (const body of [
    'if x > 0\n    y = x;\nelseif x < 0\n    y = -x;\nelse\n    y = 1;\nend',
    'y = x([1,\n    2]).field;\ny = abs(y);',
    'for k = 1:3\n    y(k) = sin(x(k));\nend',
    'try\n    y = x;\ncatch err\n    disp(err);\nend',
    'y = "a % string";\ndisp(y);',
    'y = x;\nend\nfunction z = other(v)\nz = abs(v);'
]) {
    const head = 'function y = trial(x)\n'
    const original = head + body + '\nend'
    const moved = head + body.split('\n').map(line => '\n    % Text\n  ' + line).join('\n') + '\nend'
    sequences.push([original, moved, original])
}

// Replace whole statements in either direction, including calls and complete branches.
const replacements = [
    'y = y + 1;',
    'y = abs(x);',
    'y = sin(x);',
    'y = y - x;',
    'y = x + 2;\n    y = abs(y);\n    y = y + x;',
    'y = sin(y);',
    'if y > 0\n        y = abs(y);\n    end',
    'y = x * 3;',
    'x = x + 10;\n    y = x;',
    'y = y + 1;'
]
for (const context of [
    'y = CALL(x);\n    HERE',
    'HERE\n    y = CALL(y);',
    'y = CALL(x);\n    if x > 0\n        HERE\n    else\n        y = 0;\n    end',
    'y = CALL(x);\n    HERE\n    if y > 1\n        y = abs(y);\n    end',
    'y = CALL(x);\n    HERE\n    function z = other(v)\n        z = abs(v);\n    end',
    'y = CALL(x);\n' + '    y = y + x;\n'.repeat(500) + '    HERE'
]) {
    sequences.push(replacements.map(body => source('step9', 9, context.replace('HERE', body))))
}
sequences.push(replacements.map(body => source('step9', 9, 'y = CALL(x);')
    .replace('z = v + 9;', body.replace(/\by\b/g, 'z').replace(/\bx\b/g, 'v'))))

// Extract and inline temporaries, then repeat the operation in a nested function.
const localChanges = [
    'offset = x + 1;\n    y = y - offset;',
    'offset = abs(x);\n    y = sin(offset);',
    'offset = x + 2;\n    adjusted = abs(offset);\n    y = y - adjusted;',
    'offset = x;\n    offset = offset + x;\n    y = offset;',
    'y = offset + x;\n    offset = x;',
    'if x > 0\n        step = x + 1;\n        y = abs(step);\n    end'
]
for (const frame of [
    'HERE\n    y = CALL(y);',
    'y = CALL(x);\n    HERE',
    'y = CALL(x);\n    % Apply the offset and step.\n    HERE',
    'y = CALL(x);\n    if x > 0\n        HERE\n    else\n        y = 0;\n    end',
    'y = CALL(x);\n    HERE\n    if x > 0\n        y = abs(y);\n    end',
    'y = CALL(x);\n' + '    y = y + x;\n'.repeat(500) + '    HERE'
]) {
    const render = (body: string): string => source('step9', 9, frame.replace('HERE', body))
    const initial = render('y = abs(x);')
    sequences.push([initial, ...localChanges.flatMap(change => [render(change), initial])])
}
const withoutLocal = source('step9', 9, 'y = CALL(x);')
sequences.push([withoutLocal, ...localChanges.flatMap(change => [
    withoutLocal.replace('z = v + 9;', change.replace(/\by\b/g, 'z').replace(/\bx\b/g, 'v')), withoutLocal
])])
const fromLocal = source('step9', 9, 'y = CALL(x);\n    scale = x + 1;\n    y = sin(y);')
sequences.push([fromLocal, fromLocal.replace('y = sin(y);', 'offset = scale + 2;\n    y = y - offset;'), fromLocal])
const insert = source('step9', 9, 'y = CALL(x);\n    y = y + x;')
sequences.push([insert, insert.replace('y = y + x;', 'offset = abs(x);\n    y = y - offset;\n    y = y + x;'), insert])

// Grow the set of bindings without revisiting a previous buffer, then remove them in reverse.
const growing = ['function y = trial(x)\n    y = x;\nend\n']
for (let i = 1; i <= 24; i++) {
    const name = 'term' + i
    const block = '    ' + name + ' = x + ' + i + ';\n    y = y + ' + name + ';\n'
    growing.push(growing[i - 1].replace('end\n', block + 'end\n'))
}
sequences.push([...growing, ...growing.slice(0, -1).reverse()])

// The same retained expression changes from a direct call to variable indexing.
const unbound = 'function y = trial(x)\n    y = inner(x);\n    function z = inner(v)\n        z = abs(v);\n    end\nend\n'
const bound = unbound.replace('    y = inner(x);', '    abs = x;\n    y = inner(x);')
const expressions = [
    'abs(v)', 'abs(1)', 'abs', 'abs + v',
    'abs(v) + abs(v)', 'v + abs(v)', 'abs(v, v)', 'abs(v+1)',
    'abs(x)', 'sin(abs(v))', 'abs()', 'abs(v)+sin(v)',
    'abs(v) + abs', 'abs(v) * 2', 'abs(v(1))', 'abs(v) + v + abs(v)',
    'v', 'f(abs)', 'abs(v) + abs(1)', 'abs(1, v)',
    'abs(end)', 'g((abs))', 'abs((v))', 'g((abs), x)',
    'abs( (v), 1)', 'abs (v)', 'abs( v )', 'f( abs ,v)',
    'f(abs + 2, v)', 'abs (v, abs(v))', 'abs(foo)', 'f((v),abs)',
    'abs(1e3)', 'abs((1+v))', 'abs(v + 1,2)', 'abs(abs(v))',
    'abs ( -v )', 'abs((v + 1),v)', 'abs(v) + exp( v )', 'abs(v) + 1i',
    'abs(v)+2e+3', 'f(abs(1)) + abs(v)', 'abs(v) + 2*abs((v))', 'abs(v) + f((x))',
    'abs(v) + g(x, abs)', 'abs(v) + f(x+1)', 'abs(v) + f(abs)', 'abs(v) + abs(end)',
    'abs((v), x)', 'abs(foo(v))', 'abs ( foo )', 'abs(v,v(1))',
    'abs(v) + i',
    'abs(v).field', 'abs.v', 'abs(v); z = abs(v)', 'abs(v) % abs',
    'abs([1 v])', 'abs(1:2)', 'abs(v)\n        z = z + abs(1)',
    'abs.v(v)', 'abs.v.w(v)', 'v.abs', 'abs(v).abs', 'abs(v) + v.abs(v)',
    'abs . v', 'abs.v + f(abs.v)', 'f(abs(v).field)', 'abs.v; z = f(abs)',
    'abs(v) + foo.x(v)', 'abs(v) % abs = 2;', 'abs([1 v]).field; z = z + abs(1:2)',
    'abs(1:2:end)', 'abs(v:2:v)', 'abs(1:v)', 'abs([v, v])', 'abs([v])',
    'abs(v); z = z + abs(1) % note', 'abs(v) % retained\n        z = abs(1)'
]
const unsupported = [
    'abs(:)', 'abs(v,:)', 'abs(:,v) + f(abs)', 'abs(1:2); z = abs(:)',
    'abs([1;v])', 'abs(v); abs = x', 'abs(v); abs.v = x', 'abs(v); z = @abs',
    'abs(v); z = @(abs) abs(1)', 'abs(v); z = "abs"'
]

for (const expression of expressions) {
    sequences.push([unbound, bound, unbound].map(text => text.replace('abs(v)', expression)))
}

// Switch both bindings at once. The outer call retains its spelling.
const mixed = unbound.replace('abs(v)', 'abs(v) + sin(v) + apply(abs)')
sequences.push(['abs', 'sin', 'abs', 'sin'].map(name => mixed.replace('    y = inner', '    ' + name + ' = x;\n    y = inner')))

// Check siblings, grandchildren, an edit inside the middle scope and a declaration after a child.
const sibling = unbound.replace('    end\nend', '    end\n    function t = other(w)\n        t = abs(w) + abs(1);\n    end\nend')
const deep = unbound.replace('z = abs(v);', 'z = sub(v);\n        function t = sub(w)\n            t = abs(w);\n        end')
for (const text of [sibling, deep, unbound.replace('abs(v);', 'abs(v);\n        z = z + abs(1);')]) {
    const capture = text.replace('    y = inner', '    abs = x;\n    y = inner')
    sequences.push([text, capture, text])
}
sequences.push([deep, deep.replace('z = sub(v);', 'abs = v;\n        z = sub(v);'), deep])
const late = unbound.replace('    end\nend', '    end\n    y = x;\nend')
sequences.push([late, late.replace('    y = x;', '    abs = x;'), late])

// Keep editing the same snapshot. Every revision is new, even when the binding flips back.
const changing = unbound.replace('    y = inner(x);', '    y = x;\n    HERE\n    y = inner(1);')
sequences.push(Array.from({ length: 49 }, (_, n) =>
    changing.replace('HERE', n % 2 === 0 ? 'y = x + ' + n + ';' : 'abs = x + ' + n + ';\n    y = y - abs;')))
const originalControl = changing.replace('HERE', 'y = abs(x);')
const shadow = changing.replace('HERE', 'abs = x + 1;\n    y = y - abs;')
sequences.push([originalControl, shadow, originalControl, shadow, changing.replace('HERE', 'y = sin(y);')])

// A bare colon implies indexing on both sides. Other excluded forms include writes and handles.
const deferred = unsupported.map(rhs => [unbound, bound].map(text => text.replace('abs(v)', rhs)))
const collision = 'function y = trial(x)\n    y = abs(step9(x));\nend\n'
deferred.push([collision, collision.replace('step9', 'abs')])
const versions = [...sequences.flat(), ...deferred.flat()]

const folder = mkdtempSync(join(tmpdir(), 'matlab-edits-'))
try {
    writeFileSync(join(folder, 'edits.json'), JSON.stringify(versions))
    execFileSync('matlab', ['-batch', "addpath('matlab','tests/helpers'); parseEditSamples"], {
        env: { ...process.env, MATLABLS_EDIT_SAMPLES: folder },
        stdio: 'inherit'
    })
    const results: CodeInfo[] = JSON.parse(readFileSync(join(folder, 'results.json'), 'utf8'))
    let start = 0
    let compared = 0
    for (const sequence of sequences) {
        let current = results[start]
        assert.ok(!current.errorInfo, current.errorInfo)
        for (let i = start + 1; i < start + sequence.length; i++) {
            const copy = structuredClone(current)
            const updated = updateFunctionParse(current, versions[i - 1], versions[i])
            assert.deepEqual(current, copy)
            assert.ok(updated, versions[i])
            assert.deepEqual(updated, results[i], versions[i])
            current = updated
            compared++
        }
        start += sequence.length
    }
    for (const [before, after] of deferred) {
        assert.equal(updateFunctionParse(results[start], before, after), undefined, before)
        assert.equal(updateFunctionParse(results[start + 1], after, before), undefined, after)
        start += 2
    }
    console.log('Deferred ' + 2 * deferred.length + ' edits to MATLAB.')
    console.log(`All ${compared} incremental results match the MATLAB handler.`)
} finally {
    rmSync(folder, { recursive: true, force: true })
}
