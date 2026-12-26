// Copyright 2024 The MathWorks, Inc.

import { Request, Response } from 'express';
import * as path from 'path';
import * as tokenAuth from './tokenAuth';
import { getMatlabVersion, staticFolderPath } from '../config';
import Licensing from '../index';
import { marshalErrorInfo, marshalLicensingInfo } from '../../utils/LicensingUtils';
import * as config from '../config'
import { CreateStatusResponse } from '../types';
import { InvalidTokenError } from '../errors';
import NotificationService, { Notification } from '../../notifications/NotificationService';
import { matlabLifecycleManager } from './index';
import Logger from '../../logging/Logger';

function isPlainObject (value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Creates a status response object containing MATLAB version, environment suffix, error information, warnings, and licensing information.
 * @param licensing - The Licensing object containing licensing data.
 * @returns {CreateStatusResponse} An object representing the status response with MATLAB version, environment suffix, error information, warnings, and licensing information.
 */
async function createStatusResponse (licensing: Licensing, includeSensitiveDetails: boolean = true): Promise<CreateStatusResponse> {
    return await getMatlabVersion().then(version => {
        return {
            matlab: {
                version
            },
            wsEnv: '',
            error: includeSensitiveDetails ? marshalErrorInfo(licensing.error) : null,
            warnings: [],
            licensing: includeSensitiveDetails ? marshalLicensingInfo(licensing.data) : {}
        }
    })
}

/**
 * Retrieves the environment configuration including the MATLAB version and supported versions.
 * @param req - The Express request object.
 * @param res - The Express response object.
 * @returns {Promise<void>} A promise that resolves when the environment config is sent as a response.
 */
export async function getEnvConfig (req: Request, res: Response): Promise<void> {
    try {
        const version = await getMatlabVersion();
        res.send({
            matlab: {
                version
            },
            authentication: {
                enabled: config.MWI_ENABLE_TOKEN_AUTH,
                status: tokenAuth.isRequestAuthentic(req)
            }
        });
    } catch (err) {
        Logger.error(`Licensing getEnvConfig failed: ${String(err)}`);
        res.sendStatus(500);
    }
}

/**
 * Retrieves the licensing status, including MATLAB version, licensing information, error information, and warnings.
 * @param req - The Express request object.
 * @param res - The Express response object.
 * @returns {Promise<void>} A promise that resolves when the server status is sent as a response.
 */
export async function getStatus (req: Request, res: Response): Promise<void> {
    try {
        const licensing = new Licensing();
        await licensing.ready();
        const includeSensitiveDetails = !config.MWI_ENABLE_TOKEN_AUTH || tokenAuth.isRequestAuthentic(req);
        res.send(await createStatusResponse(licensing, includeSensitiveDetails));
    } catch (err) {
        Logger.error(`Licensing getStatus failed: ${String(err)}`);
        res.sendStatus(500);
    }
}

/**
 * Fallback endpoint for handling requests coming from the React application.
 * Serves the index.html file from the build directory.
 * @param _req - The Express request object (not used).
 * @param res - The Express response object.
 */
export async function fallbackEndpoint (_req: Request, res: Response): Promise<void> {
    res.sendFile(path.join(staticFolderPath, 'index.html'));
}

/**
 * Sets the licensing information for MATLAB.
 * @param req - The Express request object containing the licensing information in the request body.
 * @param res - The Express response object.
 * @returns {Promise<void>} A promise that resolves when the server status is sent as a response.
 */
export async function setLicensingInfo (req: Request, res: Response): Promise<void> {
    try {
        if (!isPlainObject(req.body)) {
            res.status(400).send({ error: 'Invalid licensing request body' });
            return;
        }
        const licensing = new Licensing();
        await licensing.ready();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const jsonData = req.body as any;

        // If user needed to provide matlabVersion (as it was not determinable in getEnvConfig)
        // then update in config.
        if (typeof jsonData.matlabVersion === 'string') {
            config.setMatlabVersion(jsonData.matlabVersion);
        }

        await licensing.setLicensingInfo(jsonData);

        if (licensing.error == null && licensing.isLicensed()) {
            // Start licensed MATLAB once licensing is complete (for MHLM, after entitlement selection)
            matlabLifecycleManager?.eventEmitter.emit('StartLicensedMatlab');
        } else if (licensing.error != null) {
            // When there is a licensing error, unset the matlabVersion in config
            // if it was sent by the front-end
            if ('matlabVersion' in jsonData) {
                config.setMatlabVersion(null);
            }
        }

        res.send(await createStatusResponse(licensing, true));
        NotificationService.sendNotification(Notification.LicensingData, licensing.getMinimalLicensingInfo());
    } catch (err) {
        Logger.error(`Licensing setLicensingInfo failed: ${String(err)}`);
        res.status(400).send({ error: err instanceof Error ? err.message : 'Failed to set licensing info' });
    }
}

/**
 * Deletes the licensing information for MATLAB.
 * @param _req - The Express request object (not used).
 * @param res - The Express response object.
 * @returns {Promise<void>} A promise that resolves when the server status is sent as a response.
 */
export async function deleteLicensingInfo (_req: Request, res: Response): Promise<void> {
    try {
        const licensing = new Licensing();
        await licensing.ready();
        await licensing.unsetLicensing();

        res.send(await createStatusResponse(licensing, true));
    } catch (err) {
        Logger.error(`Licensing deleteLicensingInfo failed: ${String(err)}`);
        res.sendStatus(500);
    }
}

/**
 * Updates the user-selected entitlement information for MATLAB.
 * @param req - The Express request object containing the entitlement ID in the request body.
 * @param res - The Express response object.
 * @returns {Promise<void>} A promise that resolves when the server status is sent as a response.
 */
export async function updateEntitlement (req: Request, res: Response): Promise<void> {
    try {
        if (!isPlainObject(req.body) || typeof req.body.entitlement_id !== 'string') {
            res.status(400).send({ error: 'Invalid entitlement request body' });
            return;
        }
        const licensing = new Licensing();
        await licensing.ready();
        const entitlementId = req.body.entitlement_id;

        await licensing.updateUserSelectedEntitlementInfo(entitlementId);
        if (licensing.error == null && licensing.isLicensed()) {
            // Start licensed MATLAB if there's no error related to licensing
            matlabLifecycleManager?.eventEmitter.emit('StartLicensedMatlab');
        }

        res.send(await createStatusResponse(licensing, true));
        NotificationService.sendNotification(Notification.LicensingData, licensing.getMinimalLicensingInfo());
    } catch (err) {
        Logger.error(`Licensing updateEntitlement failed: ${String(err)}`);
        res.status(400).send({ error: err instanceof Error ? err.message : 'Failed to update entitlement' });
    }
}

/**
 * Authenticates the user based on the token provided in the request.
 * @param req - The Express request object containing the authentication token.
 * @param res - The Express response object.
 * @returns {Promise<void>} A promise that resolves when the authentication status is sent as a response.
 */
export async function authenticate (req: Request, res: Response): Promise<void> {
    try {
        const isAuthentic = tokenAuth.isRequestAuthentic(req);
        const authError = isAuthentic ? null : new InvalidTokenError('Token invalid. Please enter a valid token to authenticate');

        const status = {
            status: isAuthentic,
            error: marshalErrorInfo(authError)
        };

        res.send(status);
    } catch (err) {
        Logger.error(`Licensing authenticate failed: ${String(err)}`);
        res.sendStatus(500);
    }
}
