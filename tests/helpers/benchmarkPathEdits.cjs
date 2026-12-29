// Copyright 2026 The MathWorks, Inc.

// Run from the updated server root. Supply the baseline checkout, then the variants.
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { resolve } = require('node:path')

const variants = process.argv.slice(2).map(root => {
    const from = createRequire(resolve(root, 'package.json'))
    from('tsx/cjs')
    return from('./src/providers/navigation/PathResolver.ts').default
})

async function measure (Resolver, requests) {
    let lookups = 0
    const resolver = new Resolver({
        isReady: () => true,
        async feval (name, count, [wire]) {
            assert.equal(name, 'matlabls.handlers.navigation.resolveNamesToPaths')
            const items = JSON.parse(wire)
            lookups += items.length
            const paths = items.map(item => item.name.startsWith('missing') ? '' : '/repo/' + item.name + '.m')
            return { result: [JSON.stringify({ paths })] }
        }
    })

    const initial = await resolver.resolvePathsBatch(requests)
    assert.equal(lookups, requests.length)
    lookups = 0
    const start = performance.now()
    resolver.invalidateCache('buffer')
    const editUs = (performance.now() - start) * 1000
    const next = await resolver.resolvePathsBatch(requests)
    assert.deepEqual(next, initial)
    return [editUs.toFixed(3), lookups]
}

async function main () {
    console.log('entries,missing,round,position,variant,edit_us,repeat_lookups')
    for (const size of [1, 64, 1024, 1025, 4096]) {
        for (const missing of new Set([0, Math.floor(size / 4)])) {
            const requests = Array.from({ length: size }, (_, i) => ({
                identifier: (i < missing ? 'missing' : 'gain') + i,
                contextFileUri: 'file:///repo/trial.m'
            }))
            for (let round = -5; round <= 24; round++) {
                for (let pos = 0; pos < variants.length; pos++) {
                    const variant = (pos + round + 5) % variants.length
                    const row = await measure(variants[variant], requests)
                    if (round > 0) console.log([size, missing, round, pos + 1, variant, ...row].join(','))
                }
            }
        }
    }
}

main().catch(error => {
    console.error(error)
    process.exitCode = 1
})
