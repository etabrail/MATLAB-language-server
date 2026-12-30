// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { connect } from 'node:net'
import ConfigurationManager, { Settings } from '../../src/lifecycle/ConfigurationManager'
import sinon from 'sinon'
import { Range, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import DocumentIndexer from '../../src/indexing/DocumentIndexer'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import Indexer from '../../src/indexing/Indexer'
import localCodeInfo from '../../src/indexing/local/LocalCodeInfo'
import updateFunctionParse from '../../src/indexing/UpdateFunctionParse'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import { MatlabConnection } from '../../src/lifecycle/MatlabCommunicationManager'
import NavigationSupportProvider from '../../src/providers/navigation/NavigationSupportProvider'
import PathResolver from '../../src/providers/navigation/PathResolver'
import NotificationService from '../../src/notifications/NotificationService'
import { RequestType } from '../../src/indexing/SymbolSearchService'
import getMockMvm from '../mocks/Mvm.mock'

interface Deferred {
    promise: Promise<void>
    resolve: () => void
}

function createDeferred (): Deferred {
    let resolvePromise!: () => void
    const promise = new Promise<void>(resolve => {
        resolvePromise = resolve
    })
    return { promise, resolve: resolvePromise }
}

function nextEventLoopTurn (): Promise<void> {
    return new Promise(resolve => {
        setImmediate(resolve)
    })
}

function createRawCodeInfo (functionName: string, line: number): CodeInfo {
    return {
        package: '',
        sections: [],
        classReferences: [],
        conditionalBlocks: [],
        hasClassInfo: false,
        globalScope: {
            variableDefinitions: [],
            variableReferences: [],
            functionOrUnboundReferences: [],
            globals: [],
            functionScopes: [{
                declarationNameId: {
                    name: functionName,
                    range: [line, 9, line, 9 + functionName.length]
                },
                range: [line, 0, line + 1, 3],
                isPublic: true,
                isPrototype: false,
                isConstructor: false,
                isStaticMethod: false,
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                nestedScopes: [],
                inputArgs: [],
                outputArgs: [],
                argumentsBlocks: []
            }]
        }
    }
}

describe('DocumentIndexer', () => {
    const uri = 'file:///test.m'

    let fileInfoIndex: FileInfoIndex
    let matlabLifecycleManager: MatlabLifecycleManager
    let indexer: Indexer
    let documentIndexer: DocumentIndexer

    beforeEach(() => {
        fileInfoIndex = new FileInfoIndex()
        matlabLifecycleManager = new MatlabLifecycleManager()
        indexer = new Indexer(matlabLifecycleManager, getMockMvm(), fileInfoIndex)
        documentIndexer = new DocumentIndexer(indexer, fileInfoIndex)
        sinon.stub(NotificationService, 'sendNotification')
    })

    afterEach(() => {
        sinon.restore()
    })

    it('commits a new local function before an older MATLAB fallback and ignores its late reply', async () => {
        sinon.stub(matlabLifecycleManager, 'isLocalSession').get(() => true)
        sinon.stub(matlabLifecycleManager, 'getMatlabRelease').returns('R2026b')
        sinon.stub(matlabLifecycleManager, 'getEstablishedSessionRevision').returns('1:1')
        sinon.stub(ConfigurationManager, 'getConfiguration').resolves({ maxFileSizeForAnalysis: 0 } as Settings)
        const mvm = getMockMvm()
        mvm.isReady.returns(true)
        indexer = new Indexer(matlabLifecycleManager, mvm, fileInfoIndex)
        const started = createDeferred()
        const release = createDeferred()
        mvm.feval.callsFake(async () => {
            started.resolve()
            await release.promise
            return { result: [createRawCodeInfo('old', 0)] }
        })
        const before = TextDocument.create(uri, 'matlab', 1, 'function y = test(x)\nload("values.mat", "scale");\ny = scale*x;\nend')
        const after = TextDocument.create(uri, 'matlab', 2, 'function y = test(x)\r\ny = callee(x);\r\nend\r\n')
        const first = indexer.indexDocumentWithResult(before, fileInfoIndex.markDocumentOpen(uri, 1))
        await started.promise
        try {
            const second = await indexer.indexDocumentWithResult(after, fileInfoIndex.markDocumentChanged(uri, 2))
            assert.strictEqual(second.status, 'ok')
        } finally {
            release.resolve()
        }
        assert.strictEqual((await first).status, 'stale')
        const entry = fileInfoIndex.getEntry(uri)
        assert.strictEqual(entry?.indexedOpenVersion, 2)
        assert.strictEqual(entry.rawCodeInfo?.globalScope.functionScopes[0].functionOrUnboundReferences[0].name, 'callee')
        sinon.assert.calledOnce(mvm.feval)
    })

    it('matches a fresh parse across edits to loops, declarations and function-first scripts', async () => {
        sinon.stub(matlabLifecycleManager, 'isLocalSession').get(() => true)
        sinon.stub(matlabLifecycleManager, 'getMatlabRelease').returns('R2026b')
        sinon.stub(matlabLifecycleManager, 'getEstablishedSessionRevision').returns('1:1')
        sinon.stub(ConfigurationManager, 'getConfiguration').resolves({ maxFileSizeForAnalysis: 0 } as Settings)
        const mvm = getMockMvm()
        mvm.isReady.returns(true)
        indexer = new Indexer(matlabLifecycleManager, mvm, fileInfoIndex)
        let version = 0
        for (const [body, from, to] of [
            ['y = 0;\nfor i = 1:3\n    y = y + i;\nend\ny = y + 1;\nend', 'y + 1', 'y * x'],
            ['for i = 1:3\n    disp(i);\nend\ny = x;\nend', 'y = x;', 'y = x + 1;'],
            ['scale = 1;\npersistent last\nlast = x;\ny = last + x;\nend', 'scale = 1', 'scale = x'],
            ['scale = 1;\nglobal last\nlast = x;\ny = last + x;\nend', 'scale = 1', 'scale = x'],
            ['y = x + 1;\nend\nitem = 3;\nz = callee(item);', 'y = x', '% note\ny = x']
        ]) {
            const before = 'function y = test(x)\n' + body + '\n'
            const after = before.replace(from, to)
            for (const text of [before, after, before]) {
                const doc = TextDocument.create(uri, 'matlab', ++version, text)
                const token = version === 1 ? fileInfoIndex.markDocumentOpen(uri, version) : fileInfoIndex.markDocumentChanged(uri, version)
                assert.strictEqual((await indexer.indexDocumentWithResult(doc, token)).status, 'ok')
                const expected = await localCodeInfo(text, '/test.m')
                assert.ok(expected)
                assert.deepStrictEqual(fileInfoIndex.getEntry(uri)?.rawCodeInfo, expected, text)
            }
        }
        sinon.assert.notCalled(mvm.feval)
    })

    it('applies the analysis limit to normalized UTF-16 length before parsing locally', async () => {
        sinon.stub(matlabLifecycleManager, 'isLocalSession').get(() => true)
        sinon.stub(matlabLifecycleManager, 'getMatlabRelease').returns('R2026b')
        sinon.stub(matlabLifecycleManager, 'getEstablishedSessionRevision').returns('1:1')
        const configuration = sinon.stub(ConfigurationManager, 'getConfiguration')
        const mvm = getMockMvm()
        mvm.isReady.returns(true)
        indexer = new Indexer(matlabLifecycleManager, mvm, fileInfoIndex)
        const normalized = 'function y = test(x)\ny = "🧮" + callee(x);\nend\n'
        const text = normalized.replaceAll('\n', '\r\n')
        for (const [version, limit, status] of [
            [1, normalized.length - 1, 'skippedSizeLimit'],
            [2, normalized.length, 'ok']
        ] as const) {
            configuration.resolves({ maxFileSizeForAnalysis: limit } as Settings)
            const doc = TextDocument.create(uri, 'matlab', version, text)
            const result = await indexer.indexDocumentWithResult(doc, fileInfoIndex.markDocumentOpen(uri, version))
            assert.strictEqual(result.status, status)
        }
        sinon.assert.notCalled(mvm.feval)
    })

    it('uses MATLAB for remote sessions, unverified releases and an explicit local parser opt-out', async () => {
        const local = sinon.stub(matlabLifecycleManager, 'isLocalSession')
        const release = sinon.stub(matlabLifecycleManager, 'getMatlabRelease')
        const revision = sinon.stub(matlabLifecycleManager, 'getEstablishedSessionRevision')
        sinon.stub(ConfigurationManager, 'getConfiguration').resolves({ maxFileSizeForAnalysis: 0 } as Settings)
        const mvm = getMockMvm()
        mvm.isReady.returns(true)
        mvm.feval.resolves({ result: [createRawCodeInfo('fromMatlab', 0)] })
        indexer = new Indexer(matlabLifecycleManager, mvm, fileInfoIndex)
        const original = process.env.MATLABLS_LOCAL_PARSER
        try {
            for (let n = 1; n <= 3; n++) {
                local.get(() => n !== 1)
                release.returns(n === 2 ? 'R2025a' : 'R2026b')
                revision.returns(String(n))
                if (n === 3) process.env.MATLABLS_LOCAL_PARSER = 'off'
                const doc = TextDocument.create(uri, 'matlab', n, 'function y=test(x)\ny=f(x);\nend\n')
                const result = await indexer.indexDocumentWithResult(doc, fileInfoIndex.markDocumentOpen(uri, n))
                assert.strictEqual(result.status, 'ok')
                assert.ok(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('fromMatlab'))
            }
        } finally {
            if (original === undefined) delete process.env.MATLABLS_LOCAL_PARSER
            else process.env.MATLABLS_LOCAL_PARSER = original
        }
        sinon.assert.callCount(mvm.feval, 3)
    })

    function nestedParse (): CodeInfo {
        const raw = createRawCodeInfo('main', 0)
        const root = raw.globalScope.functionScopes[0]
        const child = createRawCodeInfo('f1', 2).globalScope.functionScopes[0]
        root.range = [0, 0, 5, 3]
        child.range = [2, 0, 4, 3]
        child.isPublic = false
        child.inputArgs = ['v']
        root.nestedScopes.push(child)
        root.functionOrUnboundReferences.push({
            name: 'f1', range: [1, 0, 1, 2], components: [{ name: 'f1', range: [1, 0, 1, 2] }]
        })
        return raw
    }

    const source = 'function main()\nf1(1);\nfunction f1(v)\ndisp(v);\nend\nend\n'

    it('commits nested renames and literal edits across open versions without changing old ranges', async () => {
        sinon.stub(ConfigurationManager, 'getConfiguration').resolves({ maxFileSizeForAnalysis: 0 } as Settings)
        const mvm = getMockMvm()
        mvm.isReady.returns(true)
        const raw = nestedParse()
        mvm.feval.resolves({ result: [raw] })
        indexer = new Indexer(matlabLifecycleManager, mvm, fileInfoIndex)
        const renamed = source.replaceAll('f1', 'advance')
        const edited = renamed.replace('(1)', '(123)')
        const doc = (v: number, text: string): TextDocument => TextDocument.create(uri, 'matlab', v, text)
        await indexer.indexDocumentWithResult(doc(1, source), fileInfoIndex.markDocumentOpen(uri, 1))
        await indexer.indexDocumentWithResult(doc(2, renamed), fileInfoIndex.markDocumentChanged(uri, 2))
        await indexer.indexDocumentWithResult(doc(3, edited), fileInfoIndex.markDocumentChanged(uri, 3))
        const entry = fileInfoIndex.getEntry(uri)
        assert.strictEqual(entry?.indexedOpenVersion, 3)
        assert.strictEqual(entry.normalizedSourceText, edited)
        const current = entry.rawCodeInfo?.globalScope.functionScopes[0]
        assert.deepStrictEqual(current?.nestedScopes[0].declarationNameId, { name: 'advance', range: [2, 9, 2, 16] })
        assert.deepStrictEqual(current?.functionOrUnboundReferences[0].components, [{ name: 'advance', range: [1, 0, 1, 7] }])
        assert.deepStrictEqual(raw, nestedParse())
        sinon.assert.calledOnce(mvm.feval)

        const inserted = edited.replace('disp(v);', 'v = v + 1;\ndisp(v);')
        await indexer.indexDocumentWithResult(doc(4, inserted), fileInfoIndex.markDocumentChanged(uri, 4))
        sinon.assert.calledTwice(mvm.feval)
    })

    it('indexes a new if block in a nested function and restores the original ranges on removal', async () => {
        const raw = nestedParse()
        raw.sections.push({ name: 'Section1', range: [0, 0, 6, 0], isExplicit: false })
        const original = structuredClone(raw)
        sinon.stub(ConfigurationManager, 'getConfiguration').resolves({ maxFileSizeForAnalysis: 0 } as Settings)
        const mvm = getMockMvm()
        mvm.isReady.returns(true)
        mvm.feval.resolves({ result: [raw] })
        indexer = new Indexer(matlabLifecycleManager, mvm, fileInfoIndex)
        const doc = (v: number, text: string): TextDocument => TextDocument.create(uri, 'matlab', v, text)
        const inserted = source.replace('end\nend', 'if v > 0\n  v = abs(v);\nend\nend\nend')
        await indexer.indexDocumentWithResult(doc(1, source), fileInfoIndex.markDocumentOpen(uri, 1))
        await indexer.indexDocumentWithResult(doc(2, inserted), fileInfoIndex.markDocumentChanged(uri, 2))
        const updated = fileInfoIndex.getEntry(uri)?.rawCodeInfo
        const child = updated?.globalScope.functionScopes[0].nestedScopes[0]
        assert.deepStrictEqual(child?.range, [2, 0, 7, 3])
        assert.deepStrictEqual(child?.variableDefinitions.map(ref => ref.range), [[5, 2, 5, 3]])
        assert.deepStrictEqual(child?.variableReferences.map(ref => ref.range), [[4, 3, 4, 4], [5, 2, 5, 3], [5, 10, 5, 11]])
        assert.deepStrictEqual(child?.functionOrUnboundReferences, [{
            name: 'abs', firstArgIdName: 'v', range: [5, 6, 5, 9], components: [{ name: 'abs', range: [5, 6, 5, 9] }]
        }])
        assert.deepStrictEqual(updated?.conditionalBlocks[0].range, [4, 0, 6, 3])
        assert.deepStrictEqual(updated?.sections[0].range, [0, 0, 9, 0])
        assert.deepStrictEqual(raw, original)

        await indexer.indexDocumentWithResult(doc(3, source), fileInfoIndex.markDocumentChanged(uri, 3))
        const entry = fileInfoIndex.getEntry(uri)
        assert.strictEqual(entry?.indexedOpenVersion, 3)
        assert.deepStrictEqual(entry.rawCodeInfo, original)
        sinon.assert.calledOnce(mvm.feval)
    })

    it('replaces assignments and calls inside a branch and keeps the previous snapshot', () => {
        const raw = nestedParse()
        raw.sections.push({ name: 'Section1', range: [0, 0, 6, 0], isExplicit: false })
        const original = source.replace('end\nend', 'if v > 0\n  v = v + 1;\nend\nend\nend')
        const parsed = updateFunctionParse(raw, source, original)
        assert.ok(parsed)
        const saved = structuredClone(parsed)

        const single = original.replace('v + 1;', 'abs(v);')
        const called = updateFunctionParse(parsed, original, single)
        assert.ok(called)
        const child = called.globalScope.functionScopes[0].nestedScopes[0]
        assert.deepStrictEqual(child.functionOrUnboundReferences, [{
            name: 'abs', firstArgIdName: 'v', range: [5, 6, 5, 9], components: [{ name: 'abs', range: [5, 6, 5, 9] }]
        }])
        assert.deepStrictEqual(child.variableReferences.map(ref => ref.range), [[4, 3, 4, 4], [5, 2, 5, 3], [5, 10, 5, 11]])

        const pair = single.replace('abs(v);', 'v * 2;\n  v = sin(v);')
        const changed = updateFunctionParse(called, single, pair)
        assert.ok(changed)
        const scope = changed.globalScope.functionScopes[0].nestedScopes[0]
        assert.deepStrictEqual(scope.functionOrUnboundReferences.map(call => call.name), ['sin'])
        assert.deepStrictEqual(scope.variableDefinitions.map(ref => ref.range), [[5, 2, 5, 3], [6, 2, 6, 3]])
        assert.deepStrictEqual(changed.conditionalBlocks[0].endKeywordRange, [7, 0, 7, 3])
        assert.deepStrictEqual(updateFunctionParse(changed, pair, original), saved)
        assert.deepStrictEqual(parsed, saved)
        const extracted = single.replace('v = abs(v);', 't = v;\n  v = t;')
        const local = updateFunctionParse(called, single, extracted)
        assert.ok(local)
        const nested = local.globalScope.functionScopes[0].nestedScopes[0]
        assert.deepStrictEqual(nested.variableDefinitions.map(ref => ref.name), ['t', 'v'])
        assert.deepStrictEqual(nested.variableReferences.filter(ref => ref.name === 't').map(ref => ref.range),
            [[5, 2, 5, 3], [6, 6, 6, 7]])
        assert.deepStrictEqual(updateFunctionParse(local, extracted, single), called)
    })

    it('moves nested symbols and calls across full-line comments and indentation without changing the old parse', () => {
        const raw = nestedParse()
        raw.sections.push({ name: 'Section1', range: [0, 0, 6, 0], isExplicit: false })
        const original = structuredClone(raw)
        const formatted = source.replace('\nf1', '\n    % Invoke the helper.\n  f1')
            .replace('\nfunction f1', '\n\n\tfunction f1')
        const updated = updateFunctionParse(raw, source, formatted)
        assert.ok(updated)
        const scope = updated.globalScope.functionScopes[0]
        assert.deepStrictEqual(scope.range, [0, 0, 7, 3])
        assert.deepStrictEqual(scope.functionOrUnboundReferences[0].components[0].range, [2, 2, 2, 4])
        assert.deepStrictEqual(scope.nestedScopes[0].declarationNameId.range, [4, 10, 4, 12])
        assert.deepStrictEqual(updated.sections[0].range, [0, 0, 8, 0])
        assert.deepStrictEqual(raw, original)
        assert.deepStrictEqual(updateFunctionParse(updated, formatted, source), original)
    })

    it('refreshes a trailing section column when the last statement changes width', async () => {
        const before = 'function probe(x)\nx=1;\n%% Last\nfunction y=helper\ny=2;\n'
        const after = before.replace('y=2;', 'y=20;')
        const info = await localCodeInfo(before, '/work/probe.m')
        assert.ok(info)
        const updated = updateFunctionParse(info, before, after) ?? await localCodeInfo(after, '/work/probe.m')
        assert.deepStrictEqual(updated?.sections[1].range, [2, 0, 5, 5])
        assert.deepStrictEqual(info.sections[1].range, [2, 0, 5, 4])
    })

    it('leaves section headings, block comments and changed expressions to MATLAB', () => {
        const raw = nestedParse()
        raw.sections.push({ name: 'Section1', range: [0, 0, 6, 0], isExplicit: false })
        for (const replacement of ['%% Run\nf1(1);', '%{\nf1(1);\n%}', '  f1(1 + 2);', '% f1(1);']) {
            assert.strictEqual(updateFunctionParse(raw, source, source.replace('f1(1);', replacement)), undefined)
        }
    })

    it('updates the nested call, index and outer argument metadata across a parent edit', () => {
        const raw = nestedParse()
        raw.sections.push({ name: 'Section1', range: [0, 0, 6, 0], isExplicit: false })
        const child = raw.globalScope.functionScopes[0].nestedScopes[0]
        const ref = (name: string, col: number): typeof child.variableReferences[number] => {
            const range: typeof child.range = [3, col, 3, col + name.length]
            return { name, range, components: [{ name, range }] }
        }
        const text = source.replace('disp(v);', 'z = t(v) + f(t);')
        child.variableDefinitions.push(ref('z', 0))
        child.variableReferences.push(ref('z', 0), ref('v', 6))
        child.functionOrUnboundReferences.push({ ...ref('t', 4), firstArgIdName: 'v' }, ref('f', 11), ref('t', 13))
        const saved = structuredClone(raw)
        const bound = text.replace('function f1', 't = 1;\nfunction f1')
        const updated = updateFunctionParse(raw, text, bound)
        assert.ok(updated)
        const inner = updated.globalScope.functionScopes[0].nestedScopes[0]
        assert.deepStrictEqual(inner.variableReferences.map(r => [r.name, ...r.range]), [
            ['z', 4, 0, 4, 1], ['t', 4, 4, 4, 5], ['v', 4, 6, 4, 7], ['t', 4, 13, 4, 14]
        ])
        assert.deepStrictEqual(inner.functionOrUnboundReferences.map(r => [r.name, r.firstArgIdName]), [['f', 't']])
        assert.deepStrictEqual(updateFunctionParse(updated, bound, text), saved)
        assert.deepStrictEqual(raw, saved)
    })

    it('rebinds the root of a dotted read and keeps the field of an unrelated variable', () => {
        const raw = nestedParse()
        raw.sections.push({ name: 'Section1', range: [0, 0, 6, 0], isExplicit: false })
        const child = raw.globalScope.functionScopes[0].nestedScopes[0]
        const text = source.replace('disp(v);', 'z = t.v; z = v.t; % t')
        child.functionOrUnboundReferences.push({
            name: 't.v', range: [3, 4, 3, 7],
            components: [{ name: 't', range: [3, 4, 3, 5] }, { name: 'v', range: [3, 6, 3, 7] }]
        })
        child.variableReferences.push({
            name: 'v.t', range: [3, 13, 3, 16],
            components: [{ name: 'v', range: [3, 13, 3, 14] }, { name: 't', range: [3, 15, 3, 16] }]
        })
        const saved = structuredClone(raw)
        const bound = text.replace('function f1', 't = 1;\nfunction f1')
        const updated = updateFunctionParse(raw, text, bound)
        assert.ok(updated)
        const inner = updated.globalScope.functionScopes[0].nestedScopes[0]
        assert.deepStrictEqual(inner.variableReferences.map(r => r.name), ['t.v', 'v.t'])
        assert.deepStrictEqual(inner.variableReferences[0].components[1].range, [4, 6, 4, 7])
        assert.deepStrictEqual(updateFunctionParse(updated, bound, text), saved)
        assert.deepStrictEqual(raw, saved)
    })

    it('leaves retained uses in the same scope or nested command statements to MATLAB', () => {
        const raw = nestedParse()
        raw.sections.push({ name: 'Section1', range: [0, 0, 6, 0], isExplicit: false })
        const body = source.replace('disp(v);', 'disp(t);')
        const inside = body.replace('end\nend', 't = v;\nend\nend')
        const outer = body.replace('function f1', 't = 1;\nfunction f1')
        assert.strictEqual(updateFunctionParse(raw, body, inside), undefined)
        assert.strictEqual(updateFunctionParse(raw, body, outer), undefined)
    })

    it('leaves variable indexing and loop declarations to MATLAB', () => {
        const raw = nestedParse()
        raw.sections.push({ name: 'Section1', range: [0, 0, 6, 0], isExplicit: false })
        const child = raw.globalScope.functionScopes[0].nestedScopes[0]
        child.variableDefinitions.push({ name: 'v', range: [2, 12, 2, 13], components: [{ name: 'v', range: [2, 12, 2, 13] }] })
        for (const statement of ['t = v;\nv = t(v);', 'v = v(v);', 'for i = 1:3\nv = v + i;\nend']) {
            const after = source.replace('end\nend', statement + '\nend\nend')
            assert.strictEqual(updateFunctionParse(raw, source, after), undefined, statement)
        }
    })

    it('leaves partial renames, existing names and changes to syntax to MATLAB', () => {
        const raw = nestedParse()
        for (const after of [
            source.replace('f1', 'g'),
            source.replaceAll('f1', 'v'),
            source.replaceAll('f1', 'if'),
            source.replace('main', 'other'),
            source.replace('f1(1)', 'f1(1 + 2)')
        ]) {
            assert.strictEqual(updateFunctionParse(raw, source, after), undefined, after)
        }
    })

    if (process.platform === 'win32') {
        it('commits the current local parse before the regular reply and ignores late versions', async () => {
            sinon.stub(matlabLifecycleManager, 'isLocalSession').get(() => true)
            sinon.stub(ConfigurationManager, 'getConfiguration').resolves({ maxFileSizeForAnalysis: 0 } as Settings)
            const mvm = getMockMvm()
            mvm.isReady.returns(true)
            indexer = new Indexer(matlabLifecycleManager, mvm, fileInfoIndex)
            const releaseOld = createDeferred()
            const releaseMvm = createDeferred()
            const started = createDeferred()
            mvm.feval.callsFake(async (_handler: string, _outputs: number, [text, , , id]: string[]) => {
                const name = text.includes('first') ? 'first' : 'second'
                const data = createRawCodeInfo(name, 1)
                data.sections.push({ name: 'Caf\u00e9 \u{1F600}', range: [0, 0, 3, 0], isExplicit: true })
                if (name === 'first') {
                    started.resolve()
                    await releaseOld.promise
                }
                const pipe = connect('\\\\.\\pipe\\matlabls-index-' + id)
                const bytes = Buffer.from(JSON.stringify(data))
                const split = bytes.indexOf(0xF0) + 1
                pipe.write(bytes.subarray(0, split))
                pipe.end(bytes.subarray(split))
                await releaseMvm.promise
                return { result: [data] }
            })

            const doc = (version: number, name: string): TextDocument =>
                TextDocument.create(uri, 'matlab', version, `%% Caf\u00e9 \u{1F600}\nfunction ${name}()\nend\n`)
            const first = indexer.indexDocumentWithResult(doc(1, 'first'), fileInfoIndex.markDocumentOpen(uri, 1))
            await started.promise
            const second = await indexer.indexDocumentWithResult(doc(2, 'second'), fileInfoIndex.markDocumentChanged(uri, 2))
            assert.strictEqual(second.status, 'ok')
            releaseOld.resolve()
            assert.strictEqual((await first).status, 'stale')
            releaseMvm.resolve()
            await nextEventLoopTurn()
            const entry = fileInfoIndex.getEntry(uri)
            assert.strictEqual(entry?.indexedOpenVersion, 2)
            assert.strictEqual(entry?.rawCodeInfo?.sections[0].name, 'Caf\u00e9 \u{1F600}')
            assert.ok(entry?.codeInfo?.globalScopeInfo.functionScopes.has('second'))
        })

        it('indexes the normal MATLAB response when there is no early reply', async () => {
            sinon.stub(matlabLifecycleManager, 'isLocalSession').get(() => true)
            sinon.stub(ConfigurationManager, 'getConfiguration').resolves({ maxFileSizeForAnalysis: 0 } as Settings)
            const mvm = getMockMvm()
            mvm.isReady.returns(true)
            mvm.feval.resolves({ result: [createRawCodeInfo('regular', 0)] })
            indexer = new Indexer(matlabLifecycleManager, mvm, fileInfoIndex)
            const doc = TextDocument.create(uri, 'matlab', 1, 'function regular()\nend\n')
            const result = await indexer.indexDocumentWithResult(doc, fileInfoIndex.markDocumentOpen(uri, 1))
            assert.strictEqual(result.status, 'ok')
            assert.ok(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('regular'))
        })
    }

    it('returns fresh symbol ranges when documentSymbol immediately follows didOpen', async () => {
        fileInfoIndex.parseAndStoreCodeInfo(uri, createRawCodeInfo('oldFunction', 0))

        const modifiedDocument = TextDocument.create(uri, 'matlab', 2, 'function newFunction()\nend')
        const allowIndexingToFinish = createDeferred()
        sinon.stub(indexer, 'indexDocument').callsFake(async textDocument => {
            await allowIndexingToFinish.promise
            fileInfoIndex.parseAndStoreCodeInfo(textDocument.uri, createRawCodeInfo('newFunction', 7))
        })

        sinon.stub(matlabLifecycleManager, 'isMatlabConnected').returns(true)
        sinon.stub(matlabLifecycleManager, 'getMatlabConnection').resolves({} as MatlabConnection)
        const documentManager = new TextDocuments(TextDocument)
        sinon.stub(documentManager, 'get').returns(modifiedDocument)
        const navigationSupportProvider = new NavigationSupportProvider(
            matlabLifecycleManager, fileInfoIndex, indexer, documentIndexer, {} as PathResolver
        )

        // Match the unawaited didOpen handler followed immediately by a documentSymbol request.
        documentIndexer.indexDocument(modifiedDocument)
        const symbolsPromise = navigationSupportProvider.handleDocumentSymbol(
            uri, documentManager, RequestType.DocumentSymbol
        )

        // Let a provider which fails to await indexing return the stale cached symbols.
        await nextEventLoopTurn()
        allowIndexingToFinish.resolve()
        const symbols = await symbolsPromise

        assert.strictEqual(symbols.length, 1)
        assert.strictEqual(symbols[0].name, 'newFunction')
        assert.deepStrictEqual(symbols[0].location.range, Range.create(7, 0, 8, 3))
    })

    it('prevents a stale asynchronous completion from overwriting newer content', async () => {
        fileInfoIndex.parseAndStoreCodeInfo(uri, createRawCodeInfo('cachedFunction', 0))

        const indexingRequests: Array<{ functionName: string, completion: Deferred }> = []
        sinon.stub(indexer, 'indexDocument').callsFake(textDocument => {
            const completion = createDeferred()
            const functionName = textDocument.getText()
            indexingRequests.push({ functionName, completion })
            return completion.promise.then(() => {
                const line = functionName === 'newFunction' ? 5 : 1
                fileInfoIndex.parseAndStoreCodeInfo(uri, createRawCodeInfo(functionName, line))
            })
        })

        documentIndexer.indexDocument(TextDocument.create(uri, 'matlab', 1, 'oldFunction'))
        documentIndexer.indexDocument(TextDocument.create(uri, 'matlab', 2, 'newFunction'))
        const updatedDocument = TextDocument.create(uri, 'matlab', 2, 'newFunction')
        const ensureUpdatedPromise = documentIndexer.ensureDocumentIndexIsUpdated(updatedDocument)

        // If indexing overlaps, complete the newer parse first to expose the stale overwrite.
        indexingRequests[1]?.completion.resolve()
        await nextEventLoopTurn()

        indexingRequests[0].completion.resolve()
        await nextEventLoopTurn()

        // With serialized indexing, the newer request starts only after the stale request finishes.
        assert.strictEqual(indexingRequests[1].functionName, 'newFunction')
        indexingRequests[1].completion.resolve()
        await ensureUpdatedPromise

        const cachedFunctions = fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes
        assert.strictEqual(cachedFunctions?.has('newFunction'), true)
        assert.strictEqual(cachedFunctions?.has('oldFunction'), false)
    })

    it('coalesces update requests onto the current indexing task', async () => {
        const allowIndexingToFinish = createDeferred()
        const indexDocumentStub = sinon.stub(indexer, 'indexDocument').callsFake(async textDocument => {
            await allowIndexingToFinish.promise
            fileInfoIndex.parseAndStoreCodeInfo(textDocument.uri, createRawCodeInfo('newFunction', 3))
        })
        const textDocument = TextDocument.create(uri, 'matlab', 1, 'function newFunction()\nend')

        documentIndexer.indexDocument(textDocument)
        const firstUpdate = documentIndexer.ensureDocumentIndexIsUpdated(textDocument)
        const secondUpdate = documentIndexer.ensureDocumentIndexIsUpdated(textDocument)
        allowIndexingToFinish.resolve()
        await Promise.all([firstUpdate, secondUpdate])

        assert.strictEqual(indexDocumentStub.callCount, 1)
    })

    it('canonicalizes Windows URI casing into a single DocumentIndexer queue', async () => {
        if (process.platform !== 'win32') {
            return
        }

        const upperUri = 'file:///C:/workspace/SameFile.m'
        const lowerUri = 'file:///c%3A/workspace/samefile.m'
        const firstDeferred = createDeferred()
        const indexStub = sinon.stub(indexer, 'indexDocument').callsFake(async (doc, token) => {
            await firstDeferred.promise
            fileInfoIndex.commitCodeInfo(doc.uri, createRawCodeInfo('sameFn', 0), token)
        })

        const docUpper = TextDocument.create(upperUri, 'matlab', 1, 'function sameFn()\nend')
        const docLower = TextDocument.create(lowerUri, 'matlab', 1, 'function sameFn()\nend')

        documentIndexer.handleDocumentOpened(docUpper)
        const ensureLower = documentIndexer.ensureDocumentIndexIsUpdated(docLower)

        firstDeferred.resolve()
        await ensureLower

        assert.strictEqual(indexStub.callCount, 1)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(lowerUri), true)
    })

    it('rejects stale close-triggered disk re-index when file is immediately reopened', async () => {
        const diskDeferred = createDeferred()
        sinon.stub(indexer, 'indexDocument').callsFake(async (doc, token) => {
            const fnName = doc.getText()
            fileInfoIndex.commitCodeInfo(doc.uri, createRawCodeInfo(fnName, 0), token)
        })
        sinon.stub(indexer, 'indexFileFromDisk').callsFake(async (targetUri, token) => {
            await diskDeferred.promise
            const committed = fileInfoIndex.commitCodeInfo(targetUri, createRawCodeInfo('staleFromDisk', 0), token)
            return committed != null ? { status: 'ok' } : { status: 'stale' }
        })

        const doc1 = TextDocument.create(uri, 'matlab', 1, 'openBeforeClose')
        documentIndexer.handleDocumentOpened(doc1)
        await documentIndexer.ensureDocumentIndexIsUpdated(doc1)
        assert.strictEqual(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('openBeforeClose'), true)

        // Close starts disk re-index, then file immediately reopens before disk re-index resolves
        const closePromise = documentIndexer.handleDocumentClosed(uri)
        const docReopen = TextDocument.create(uri, 'matlab', 1, 'reopenedFresh')
        documentIndexer.handleDocumentOpened(docReopen)

        diskDeferred.resolve()
        const closeResult = await closePromise
        await documentIndexer.ensureDocumentIndexIsUpdated(docReopen)

        assert.strictEqual(closeResult.status, 'stale')
        assert.strictEqual(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('reopenedFresh'), true)
        assert.strictEqual(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('staleFromDisk'), false)
    })

    it('flushes all open MATLAB documents via ensureAllOpenDocumentsIndexed', async () => {
        const uriA = 'file:///C:/workspace/a.m'
        const uriB = 'file:///C:/workspace/b.m'
        const uriTxt = 'file:///C:/workspace/notes.txt'

        sinon.stub(indexer, 'indexDocument').callsFake(async (doc, token) => {
            fileInfoIndex.commitCodeInfo(doc.uri, createRawCodeInfo(doc.getText(), 0), token)
        })

        const docA = TextDocument.create(uriA, 'matlab', 1, 'fnA')
        const docB = TextDocument.create(uriB, 'matlab', 1, 'fnB')
        const docTxt = TextDocument.create(uriTxt, 'plaintext', 1, 'hello')

        documentIndexer.handleDocumentChanged(docA, true)
        documentIndexer.handleDocumentChanged(docB, true)

        await documentIndexer.ensureAllOpenDocumentsIndexed([docA, docB, docTxt])

        assert.strictEqual(fileInfoIndex.getCodeInfo(uriA)?.globalScopeInfo.functionScopes.has('fnA'), true)
        assert.strictEqual(fileInfoIndex.getCodeInfo(uriB)?.globalScopeInfo.functionScopes.has('fnB'), true)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(uriTxt), false)
    })

    it('parses v2 TextDocument (never stale v1 text) when v2 arrives during ensureDocumentIndexIsUpdated(v1) (#1)', async () => {
        const v1Deferred = createDeferred()
        const parsedHistory: Array<{ text: string, version: number, tokenVersion?: number }> = []

        sinon.stub(indexer, 'indexDocument').callsFake(async (doc, token) => {
            parsedHistory.push({ text: doc.getText(), version: doc.version, tokenVersion: token?.version })
            if (doc.version === 1) {
                await v1Deferred.promise
            }
            fileInfoIndex.commitCodeInfo(doc.uri, createRawCodeInfo(doc.getText(), doc.version), token)
        })

        const docV1 = TextDocument.create(uri, 'matlab', 1, 'funcV1')
        const docV2 = TextDocument.create(uri, 'matlab', 2, 'funcV2')

        documentIndexer.handleDocumentOpened(docV1)
        const flushV1Promise = documentIndexer.ensureDocumentIndexIsUpdated(docV1)
        await nextEventLoopTurn()

        // v2 arrives while v1 parse is still in flight
        documentIndexer.handleDocumentChanged(docV2, true)
        v1Deferred.resolve()

        const flushed = await flushV1Promise
        assert.strictEqual(flushed, true)

        // Exact token-document pairing: v2's token MUST parse docV2 ('funcV2'), never docV1 ('funcV1')
        assert.strictEqual(parsedHistory.length, 2)
        assert.strictEqual(parsedHistory[1].text, 'funcV2')
        assert.strictEqual(parsedHistory[1].version, 2)
        assert.strictEqual(parsedHistory[1].tokenVersion, 2)

        const entry = fileInfoIndex.getEntry(uri)
        assert.strictEqual(entry?.indexedOpenVersion, 2)
        assert.strictEqual(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('funcV2'), true)
        assert.strictEqual(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('funcV1'), false)
    })

    it('returns false from ensureDocumentIndexIsUpdated when MVM is unavailable instead of claiming completion (#1/#3)', async () => {
        sinon.stub(indexer, 'indexDocument').resolves()
        const doc = TextDocument.create(uri, 'matlab', 1, 'unindexedFn')
        documentIndexer.handleDocumentOpened(doc)

        const ok = await documentIndexer.ensureDocumentIndexIsUpdated(doc)
        assert.strictEqual(ok, false)
        assert.strictEqual(fileInfoIndex.getEntry(uri)?.indexedOpenVersion, undefined)
    })

    it('preserves reopened lower-version document when close+reopen occurs during ensureDocumentIndexIsUpdated(v5) and ensureDocumentParsed(v5) (R3 #1)', async () => {
        for (const parseOnly of [false, true]) {
            sinon.restore()
            fileInfoIndex = new FileInfoIndex()
            indexer = new Indexer(matlabLifecycleManager, getMockMvm(), fileInfoIndex)
            documentIndexer = new DocumentIndexer(indexer, fileInfoIndex)

            const v5Deferred = createDeferred()
            const parsedHistory: Array<{ text: string, version: number, tokenGeneration?: number }> = []

            sinon.stub(indexer, 'indexDocument').callsFake(async (doc, token) => {
                parsedHistory.push({ text: doc.getText(), version: doc.version, tokenGeneration: token?.generation })
                if (doc.getText() === 'stalePreCloseV5') {
                    await v5Deferred.promise
                }
                fileInfoIndex.commitCodeInfo(doc.uri, createRawCodeInfo(doc.getText(), doc.version), token)
            })
            sinon.stub(indexer, 'indexFileFromDisk').callsFake(async (targetUri, token) => {
                const committed = fileInfoIndex.commitCodeInfo(targetUri, createRawCodeInfo('diskSnapshot', 0), token)
                return committed != null ? { status: 'ok' } : { status: 'stale' }
            })

            const docV5 = TextDocument.create(uri, 'matlab', 5, 'stalePreCloseV5')
            documentIndexer.handleDocumentOpened(docV5)

            const flushPromise = parseOnly
                ? documentIndexer.ensureDocumentParsed(docV5)
                : documentIndexer.ensureDocumentIndexIsUpdated(docV5)
            await nextEventLoopTurn()

            // Close at v5 and immediately reopen at lower version v1 while v5 parse is still in flight
            void documentIndexer.handleDocumentClosed(uri)
            const docReopenV1 = TextDocument.create(uri, 'matlab', 1, 'reopenedFreshV1')
            documentIndexer.handleDocumentOpened(docReopenV1)

            v5Deferred.resolve()
            const flushed = await flushPromise
            assert.strictEqual(flushed, true)

            // Reopened v1 MUST remain authoritative; stale v5 MUST NEVER be re-parsed or overwrite v1
            assert.strictEqual(parsedHistory.filter(h => h.text === 'stalePreCloseV5').length, 1)
            assert.strictEqual(fileInfoIndex.getEntry(uri)?.lifecycleState, 'open')
            assert.strictEqual(fileInfoIndex.getEntry(uri)?.indexedOpenVersion, 1)
            assert.strictEqual(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('reopenedFreshV1'), true)
            assert.strictEqual(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('stalePreCloseV5'), false)
        }
    })

    it('returns false and never resurrects a closed document during flush (R3 #1)', async () => {
        for (const parseOnly of [false, true]) {
            sinon.restore()
            fileInfoIndex = new FileInfoIndex()
            indexer = new Indexer(matlabLifecycleManager, getMockMvm(), fileInfoIndex)
            documentIndexer = new DocumentIndexer(indexer, fileInfoIndex)

            const v3Deferred = createDeferred()
            const parsedTexts: string[] = []
            sinon.stub(indexer, 'indexDocument').callsFake(async (doc, token) => {
                parsedTexts.push(doc.getText())
                if (doc.getText() === 'closingV3') {
                    await v3Deferred.promise
                }
                fileInfoIndex.commitCodeInfo(doc.uri, createRawCodeInfo(doc.getText(), doc.version), token)
            })
            sinon.stub(indexer, 'indexFileFromDisk').callsFake(async (targetUri, token) => {
                const committed = fileInfoIndex.commitCodeInfo(targetUri, createRawCodeInfo('diskAfterClose', 0), token)
                return committed != null ? { status: 'ok' } : { status: 'stale' }
            })

            const docV3 = TextDocument.create(uri, 'matlab', 3, 'closingV3')
            documentIndexer.handleDocumentOpened(docV3)

            const flushPromise = parseOnly
                ? documentIndexer.ensureDocumentParsed(docV3)
                : documentIndexer.ensureDocumentIndexIsUpdated(docV3)
            await nextEventLoopTurn()

            // Close without reopening while v3 parse is still in flight
            const closePromise = documentIndexer.handleDocumentClosed(uri)
            v3Deferred.resolve()

            const [flushed] = await Promise.all([flushPromise, closePromise])
            assert.strictEqual(flushed, false)
            assert.strictEqual(parsedTexts.length, 1)
            assert.strictEqual(fileInfoIndex.getEntry(uri)?.lifecycleState, 'closed')
            assert.strictEqual(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('diskAfterClose'), true)
            assert.strictEqual(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('closingV3'), false)

            // A subsequent flush attempt on the stale closed TextDocument MUST ALSO return false without resurrection
            const postCloseFlush = parseOnly
                ? await documentIndexer.ensureDocumentParsed(docV3)
                : await documentIndexer.ensureDocumentIndexIsUpdated(docV3)
            assert.strictEqual(postCloseFlush, false)
            assert.strictEqual(fileInfoIndex.getEntry(uri)?.lifecycleState, 'closed')
            assert.strictEqual(parsedTexts.length, 1)
        }
    })

    it('evicts closed non-.m file:// entries without calling indexFileFromDisk', async () => {
        const mlxUri = 'file:///C:/workspace/notebook.mlx'
        const indexDocStub = sinon.stub(indexer, 'indexDocument').callsFake(async (doc, token) => {
            fileInfoIndex.markFileFailed(doc.uri, 'Binary .mlx file failed parse', token)
        })
        const indexDiskStub = sinon.stub(indexer, 'indexFileFromDisk').resolves({ status: 'error' })

        const mlxDoc = TextDocument.create(mlxUri, 'matlab', 1, 'PK\u0003\u0004binary')
        documentIndexer.handleDocumentOpened(mlxDoc)
        await documentIndexer.ensureDocumentParsed(mlxDoc)
        assert.strictEqual(indexDocStub.callCount, 1)
        assert.strictEqual(fileInfoIndex.getEntry(mlxUri)?.status, 'error')

        const closeResult = await documentIndexer.handleDocumentClosed(mlxUri)
        assert.deepStrictEqual(closeResult, { status: 'deleted' })
        assert.strictEqual(indexDiskStub.callCount, 0)
        assert.strictEqual(fileInfoIndex.getEntry(mlxUri), undefined)
    })
})
