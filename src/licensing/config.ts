// Copyright 2024 The MathWorks, Inc.

import { promises as fs } from 'fs';
import { findExecutableOnPath, resolveSymlink } from '../utils/FsUtils';
import * as path from 'path';
import * as xml2js from 'xml2js';
import { VersionInfoXML } from './types';
import Logger from '../logging/Logger';

const VERSION_INFO_FILENAME = 'VersionInfo.xml';

export const MWI_AUTH_TOKEN_NAME_FOR_HTTP = 'mwi-auth-token'

export const MWI_AUTH_TOKEN_LENGTH = 32

export const MWI_ENABLE_TOKEN_AUTH = true

export const MWI_LICENSING_SESSION_COOKIE_NAME = 'matlab-licensing-session'

let installPath: string | null = null;
let matlabVersion: string | null = null;
let versionLookupGeneration = 0;
let pendingVersionPromise: Promise<string | null> | null = null;
export const staticFolderPath: string = path.join(__dirname, 'licensing', 'static')

/**
 * Sets the MATLAB install path. Is called when:
 * 1) The LSP is initialzed
 * &
 * 2) The installPath setting changes by its config change handler
 * @param newInstallPath - The MATLAB install path
 */
export function setInstallPath (newInstallPath: string): void {
    const normalized = newInstallPath.trim();
    installPath = normalized.length > 0 ? normalized : null;
    matlabVersion = null;
    const gen = ++versionLookupGeneration;

    if (installPath === null) {
        pendingVersionPromise = null;
        return;
    }

    // When installPath changes, track the in-flight lookup so getMatlabVersion awaits it
    const lookup = getMatlabVersionFromInstallPath(installPath).then((version) => {
        if (versionLookupGeneration === gen) {
            matlabVersion = version;
        }
        return version;
    }, () => null).finally(() => {
        if (pendingVersionPromise === lookup) {
            pendingVersionPromise = null;
        }
    });
    pendingVersionPromise = lookup;
}

/**
 * Sets the MATLAB version. This function is called to update the current
 * MATLAB version in the application state.
 *
 * @param version - The MATLAB version to be set
 */
export function setMatlabVersion (version: string | null): void {
    versionLookupGeneration++;
    pendingVersionPromise = null;
    matlabVersion = version
}

/**
 * Gets the MATLAB version
 * @returns {Promise<string | null>} The MATLAB version or null if it cannot be determined
 */
export async function getMatlabVersion (): Promise<string | null> {
    if (pendingVersionPromise !== null) {
        await pendingVersionPromise;
    }
    // If MATLAB version was already determined (either by this function or the setInstallPath function), return it directly.
    if (matlabVersion !== null) {
        return matlabVersion
    } else if (installPath !== null) {
        const gen = versionLookupGeneration;
        const version = await getMatlabVersionFromInstallPath(installPath);
        if (versionLookupGeneration === gen) {
            matlabVersion = version;
        }
        return version;
    } else {
        const gen = versionLookupGeneration;
        const matlabExecutableOnPath = await findExecutableOnPath('matlab')
        // If there's no matlab executable on system PATH return null
        if (matlabExecutableOnPath === null) {
            return null;
        }

        const absoluteMatlabPath = await resolveSymlink(matlabExecutableOnPath);
        const matlabRoot = path.resolve(absoluteMatlabPath, '..', '..')

        // Update matlabVersion variable before returning to avoid recomputation.
        const version = await getMatlabVersionFromInstallPath(matlabRoot)
        if (versionLookupGeneration === gen) {
            matlabVersion = version
        }
        return version
    }
}

/**
 * Retrieves the MATLAB version from the installation path.
 *
 * @param pathToMatlabRoot - The path to the MATLAB ROOT.
 * @returns {Promise<string|null>} A promise that resolves to the MATLAB version as a string, or null if an error occurs.
 */
async function getMatlabVersionFromInstallPath (pathToMatlabRoot: string): Promise<string | null> {
    const versionInfoPath = path.join(pathToMatlabRoot, VERSION_INFO_FILENAME);

    try {
        const fileContent = await fs.readFile(versionInfoPath, { encoding: 'utf-8' })
        const xmlData = (await xml2js.parseStringPromise(fileContent)) as VersionInfoXML
        const versionInfo = xmlData.MathWorks_version_info.release[0]
        return versionInfo
    } catch (error) {
        Logger.error(`Failed to read version info file at path:${versionInfoPath} with error:${error as string}`)
        return null;
    }
}
