// Copyright 2026 The MathWorks, Inc.

/**
 * Runs the real server entry point with a stand-in for MATLAB, which writes its process ID to the file
 * given in STAND_IN_MATLAB_PID_FILE and then runs until it is terminated.
 */

import { ChildProcess, spawn } from 'child_process'
import MatlabCommunicationManager, { MatlabConnection } from '../../src/lifecycle/MatlabCommunicationManager'

const matlab = [
    `require('fs').writeFileSync(${JSON.stringify(process.env.STAND_IN_MATLAB_PID_FILE)}, String(process.pid))`,
    'setInterval(() => {}, 1000)'
].join('\n')

// On Windows, bin\matlab.exe starts the actual MATLAB as a process that survives its launcher.
// Node.js needs `detached` for that, because it otherwise ends its child processes with itself.
const launcher = [
    `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(matlab)}], { detached: true, stdio: 'ignore', windowsHide: true })`,
    'setInterval(() => {}, 1000)'
].join('\n')

MatlabCommunicationManager.launchNewMatlab = () => {
    const matlabProcess: ChildProcess = spawn(process.execPath, ['-e', process.platform === 'win32' ? launcher : matlab], { windowsHide: true })
    const matlabConnection = { close: () => {}, setLifecycleListener: () => {} } as unknown as MatlabConnection
    return { matlabProcess, matlabConnection }
}

void import('../../src/index')
