// Copyright 2024 The MathWorks, Inc.

import { Server as HttpServer } from 'http';
import express from 'express';
import os from 'os';
import fs from 'fs';
import path from 'path';

import { addRoutes } from './routes';
import { addMiddlwares } from './middlewares'
import { generateAuthToken } from './tokenAuth';
import { MWI_AUTH_TOKEN_LENGTH, MWI_AUTH_TOKEN_NAME_FOR_HTTP } from '../config';
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager';

import { createDirectoryIfNotExist, deleteFile, writeJSONDataToFile } from '../../utils/FsUtils';
import { isPortFree } from '../../utils/NetworkUtils';

let httpServer: HttpServer | null = null;
let port: number | null = null;
let startPromise: Promise<string> | null = null;
let stopGeneration = 0;
const licensingUrlFilePath: string = path.join(os.homedir(), '.matlab', 'MWI', 'hosts', os.hostname(), 'url.json');

export let matlabLifecycleManager: MatlabLifecycleManager | null = null;
/**
 * The URL of the running server.
 */
export let url: string | null = null;

/**
 * Starts the server and returns its URL.
 *
 * @param buildPath - The path to the build directory.
 * @returns {string} The URL of the running server.
 */
export async function startLicensingServer (buildPath: string, mLM: MatlabLifecycleManager): Promise<string> {
    if (url !== null) {
        return url;
    }
    if (startPromise !== null) {
        return await startPromise;
    }

    const myGeneration = stopGeneration;
    let currentStartPromise: Promise<string> | null = null;
    currentStartPromise = (async () => {
        let boundServer: HttpServer | null = null;
        try {
            // If in a codespaces environment, getExistingUrl() will return
            // a previously started licensing server in the event of a page reload.
            const existingUrl = await getExistingUrl();
            if (stopGeneration !== myGeneration) {
                throw new Error('Licensing server startup cancelled');
            }
            if (existingUrl !== '') {
                url = existingUrl;
                return url;
            }

            matlabLifecycleManager = mLM;

            const expressApp = express();
            addMiddlwares(expressApp, buildPath);

            // Add routes
            addRoutes(expressApp);

            // Start the server on a random loopback port and wait until bound so address() is populated.
            boundServer = await new Promise<HttpServer>((resolve, reject) => {
                const candidateServer = expressApp.listen(0, '127.0.0.1');
                const onListening = (): void => {
                    candidateServer.off('error', onError);
                    resolve(candidateServer);
                };
                const onError = (err: Error): void => {
                    candidateServer.off('listening', onListening);
                    reject(err);
                };
                candidateServer.once('listening', onListening);
                candidateServer.once('error', onError);
            });

            if (stopGeneration !== myGeneration) {
                boundServer.close();
                boundServer = null;
                throw new Error('Licensing server startup cancelled');
            }

            const address = boundServer.address();
            if (address == null || typeof address === 'string' || typeof address.port !== 'number') {
                boundServer.close();
                boundServer = null;
                throw new Error('Licensing server failed to obtain a loopback TCP port');
            }

            httpServer = boundServer;
            port = address.port;

            // Generate auth token
            const authToken = generateAuthToken(MWI_AUTH_TOKEN_LENGTH);
            const serverUrl = `http://127.0.0.1:${port}/index.html?${MWI_AUTH_TOKEN_NAME_FOR_HTTP}=${authToken}`;

            // Write url to a user-private file for handling new server start on page reload.
            await createDirectoryIfNotExist(path.dirname(licensingUrlFilePath), { mode: 0o700 });
            if (stopGeneration !== myGeneration) {
                if (httpServer === boundServer) {
                    httpServer = null;
                    port = null;
                    url = null;
                }
                boundServer.close();
                boundServer = null;
                throw new Error('Licensing server startup cancelled');
            }

            await writeJSONDataToFile(licensingUrlFilePath, { url: serverUrl }, { mode: 0o600 });
            if (stopGeneration !== myGeneration) {
                if (httpServer === boundServer) {
                    httpServer = null;
                    port = null;
                    url = null;
                }
                boundServer.close();
                boundServer = null;
                // Only remove url.json if no newer licensing server has started since this cancellation
                if (httpServer === null && (startPromise === null || startPromise === currentStartPromise)) {
                    void deleteFile(licensingUrlFilePath);
                }
                throw new Error('Licensing server startup cancelled');
            }

            url = serverUrl;
            return url;
        } catch (err) {
            if (boundServer != null) {
                if (httpServer === boundServer) {
                    httpServer = null;
                    port = null;
                    url = null;
                }
                boundServer.close();
            }
            throw err;
        } finally {
            if (startPromise === currentStartPromise) {
                startPromise = null;
            }
        }
    })();

    startPromise = currentStartPromise;
    return await currentStartPromise;
}

/**
 * Stops the running server.
 */
export function stopLicensingServer (): void {
    stopGeneration += 1;
    if (httpServer != null) {
        const activeServer = httpServer;
        httpServer = null;
        port = null;
        url = null;
        startPromise = null;
        activeServer.close(() => {
            console.log('Server stopped successfully');
        });
        void deleteFile(licensingUrlFilePath);
    } else {
        port = null;
        url = null;
        startPromise = null;
    }
}

/**
 * Retrieves an existing URL of the licensing server if it was started previously. Useful in Github codespaces.

 * @returns {Promise<string>} A promise resolving to the URL string if the port is occupied, or an empty string otherwise.
 */
async function getExistingUrl (): Promise<string> {
    try {
        const stat = fs.lstatSync(licensingUrlFilePath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
            return '';
        }
        const data = JSON.parse(fs.readFileSync(licensingUrlFilePath, 'utf8')) as { url?: unknown };
        if (typeof data?.url !== 'string') {
            return '';
        }
        const serverUrl = new URL(data.url);
        if (
            serverUrl.protocol !== 'http:' ||
            (serverUrl.hostname !== '127.0.0.1' && serverUrl.hostname !== 'localhost')
        ) {
            return '';
        }
        const parsedPort = Number(serverUrl.port);
        if (!Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65535) {
            return '';
        }
        if (await isPortFree(parsedPort)) {
            return '';
        }
        return serverUrl.toString();
    } catch {
        return '';
    }
}
