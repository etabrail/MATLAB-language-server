import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { applyPatch, parsePatch } from 'diff'
import esbuild from 'esbuild'

const lifecycle = path.join(import.meta.dirname, '../src/lifecycle')
// tsx would load the old module before the TypeScript source. Webpack does the opposite.
if (fs.existsSync(path.join(lifecycle, 'MatlabCommunicationManager.js'))) {
    throw new Error('Remove the upstream MatlabCommunicationManager.js after reviewing its changes against MatlabCommunicationManager.ts')
}

const require = createRequire(import.meta.url)
const entry = require.resolve('faye/src/protocol/client')
const patches = new Map()
for (const name of ['faye', 'faye-websocket', 'tunnel-agent']) {
    const file = path.join(import.meta.dirname, 'patches', name + '.patch')
    for (const patch of parsePatch(fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n'))) {
        const source = require.resolve(patch.oldFileName, { paths: [path.dirname(entry)] })
        patches.set(source, patch)
    }
}

// Apply the transport fixes only to this client. Leave the npm installation intact.
const { outputFiles } = await esbuild.build({
    entryPoints: [entry],
    platform: 'node',
    target: 'node26',
    bundle: true,
    write: false,
    plugins: [{
        name: 'matlab-transports',
        setup (build) {
            build.onLoad({ filter: /\.js$/ }, ({ path: source }) => {
                const patch = patches.get(source)
                if (!patch) return
                const contents = applyPatch(fs.readFileSync(source, 'utf8'), patch)
                if (contents === false) throw new Error('Update the MATLAB transport patch for ' + patch.oldFileName)
                patches.delete(source)
                return { contents }
            })
        }
    }]
})

if (patches.size) throw new Error('Unused MATLAB transport patches for ' + [...patches.keys()].join(', '))
fs.writeFileSync(path.join(lifecycle, 'faye.generated.cjs'), outputFiles[0].contents)
