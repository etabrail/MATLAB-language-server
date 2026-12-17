// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import yargs from 'yargs'

import { Argument } from '../../src/lifecycle/ConfigurationManager'
import { getCliArgs } from '../../src/utils/CliUtils'

describe('CliUtils', () => {
    const originalArgv = process.argv

    afterEach(() => {
        process.argv = originalArgv
    })

    it('parses process.argv when called without an explicit argument list', () => {
        process.argv = [
            process.execPath,
            'index.js',
            '--stdio',
            '--matlabConnectionTiming',
            'never',
            '--indexWorkspace'
        ]

        const parsed = getCliArgs()

        assert.strictEqual(parsed[Argument.MatlabConnectionTiming], 'never')
        assert.strictEqual(parsed[Argument.ShouldIndexWorkspace], true)
    })

    it('parses explicit arguments without sharing state with the yargs singleton', async () => {
        const externalParse = yargs(['--shared-flag']).option('shared-flag', { type: 'boolean' }).parseAsync()
        const parsed = getCliArgs([
            '--matlabInstallPath',
            'C:/MATLAB/R2026b',
            '--matlabConnectionTiming',
            'onDemand',
            '--matlabUrl',
            'https://127.0.0.1:12345',
            '--matlabLaunchCommandArgs=-batch',
            '--snippetIgnoreList',
            'foo bar'
        ])
        await externalParse

        assert.strictEqual(parsed[Argument.MatlabInstallationPath], 'C:/MATLAB/R2026b')
        assert.strictEqual(parsed[Argument.MatlabConnectionTiming], 'onDemand')
        assert.strictEqual(parsed[Argument.MatlabUrl], 'https://127.0.0.1:12345')
        assert.strictEqual(parsed[Argument.MatlabLaunchCommandArguments], '-batch')
        assert.strictEqual(parsed[Argument.SnippetIgnoreList], 'foo bar')
        assert.strictEqual(parsed[Argument.ShouldIndexWorkspace], false)
    })
})
