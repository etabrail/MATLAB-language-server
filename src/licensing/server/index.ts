// Copyright 2024 The MathWorks, Inc.

import { Server as HttpServer } from 'http';
import { AddressInfo } from 'net';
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

let app: express.Express | null = null;
let httpServer: HttpServer | null = null;
let port: number | null = null;
let startPromise: Promise<string> | null = null;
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

    startPromise = (async () => {
        try {
            // If in a codespaces environment, getExistingUrl() will return
            // a previously started licensing server in the event of a page reload.
            const existingUrl = await getExistingUrl();
            if (existingUrl !== '') {
                url = existingUrl;
                return url;
            }

            matlabLifecycleManager = mLM;

            app = express();
            addMiddlwares(app, buildPath);

            // Add routes
            addRoutes(app);

            // Start the server on a random loopback port.
            const listeningServer = app.listen(0, '127.0.0.1');
            httpServer = listeningServer;
            const address = listeningServer.address() as AddressInfo;
            port = address.port;

            // Generate auth token
            const authToken = generateAuthToken(MWI_AUTH_TOKEN_LENGTH);

            url = `http://127.0.0.1:${port}/index.html?${MWI_AUTH_TOKEN_NAME_FOR_HTTP}=${authToken}`;

            // Write url to a user-private file for handling new server start on page reload.
            await createDirectoryIfNotExist(path.dirname(licensingUrlFilePath), { mode: 0o700 });
            await writeJSONDataToFile(licensingUrlFilePath, { url }, { mode: 0o600 });

            return url;
        } finally {
            startPromise = null;
        }
    })();

    return await startPromise;
}

/**
 * Stops the running server.
 */
export function stopLicensingServer (): void {
    if (httpServer != null) {
        const activeServer = httpServer;
        httpServer = null;
        app = null;
        port = null;
        url = null;
        startPromise = null;
        activeServer.close(() => {
            console.log('Server stopped successfully');
        });
        void deleteFile(licensingUrlFilePath);
    } else {
        app = null;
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
