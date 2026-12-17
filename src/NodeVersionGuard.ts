// Copyright 2026 The MathWorks, Inc.

export const MINIMUM_NODE_MAJOR = 26

/**
 * Returns whether a Node.js version string (e.g. `process.versions.node`) meets the minimum runtime.
 */
export function isSupportedNodeVersion (version: string): boolean {
    const major = Number.parseInt(version.split('.')[0], 10)
    return Number.isInteger(major) && major >= MINIMUM_NODE_MAJOR
}

/**
 * Enforces the minimum supported Node.js runtime before the server opens stdio or spawns MATLAB.
 *
 * Older Node.js releases (such as Node 22 on Windows) can filter IPv4 loopback out of
 * `localhost` lookups, preventing the MVM bridge from reaching MATLAB's IPv4-only HTTPS server.
 */
export function assertSupportedNodeRuntime (
    version: string = process.versions.node,
    exit: (code: number) => never = code => process.exit(code)
): void {
    if (!isSupportedNodeVersion(version)) {
        process.stderr.write(
            `matlab-language-server requires Node.js >=${MINIMUM_NODE_MAJOR}.0.0 (found v${version}). Please upgrade Node.js.\n`
        )
        exit(1)
    }
}
