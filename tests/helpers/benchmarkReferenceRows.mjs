// Copyright 2026 The MathWorks, Inc.

// Measure only the changing response fields. Omit file revisions and the RPC envelope.
import { encodeReferenceRuns } from '../../src/providers/navigation/ReferenceRuns.ts'
import { strict as assert } from 'node:assert'

const range = (line, character, endLine, endCharacter) => ({
    start: { line, character },
    end: { line: endLine, character: endCharacter }
})
const files = Array.from({ length: Number(process.argv[2]) }, (_, index) => {
    const name = 'caller' + String(index + 1).padStart(4, '0')
    const id = 'e' + (index + 1)
    const owner = {
        id,
        entityKind: 'symbol',
        name,
        namePath: name,
        containerName: '',
        symbolKind: 12,
        range: range(0, 0, 37, 3),
        selectionRange: range(0, 13, 0, 13 + name.length),
        declarationRole: 'definition'
    }
    return {
        entities: [owner],
        sites: [{ role: 'identifier', ownerId: id, span: range(1, 8, 1, 14) }]
    }
})

function encode (format) {
    return JSON.stringify(files.map(file => encodeReferenceRuns(file, format)))
}

const modes = ['runs', 'rows']
const objects = JSON.parse(encode('runs'))
const rows = JSON.parse(encode('rows'))
for (const [i, file] of rows.entries()) {
    assert.deepEqual(file.runs, objects[i].runs)
    assert.equal(file.entities[0][0], file.runs[0].ownerId)
}
console.log('callers,round,position,format,bytes,ms')
for (let round = -19; round <= 100; round++) {
    for (const [position, format] of modes.entries()) {
        const start = performance.now()
        const result = encode(format)
        const elapsed = performance.now() - start
        if (round > 0) {
            console.log([files.length, round, position + 1, format, Buffer.byteLength(result), elapsed.toFixed(6)].join(','))
        }
    }
    modes.reverse()
}
