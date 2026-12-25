// Copyright 2024 The MathWorks, Inc.

import * as fs from 'fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as path from 'path';
import Logger from '../logging/Logger';

const execFilePromise = promisify(execFile);

/**
 * Creates a directory if it does not exist.
 * @param directoryPath - The path of the directory to create.
 * @returns {Promise<void>}
 */
export async function createDirectoryIfNotExist (directoryPath: string, options?: { mode?: number }): Promise<void> {
    try {
        await fs.mkdir(directoryPath, { recursive: true, ...(options?.mode != null ? { mode: options.mode } : {}) });
        if (options?.mode != null && process.platform !== 'win32') {
            await fs.chmod(directoryPath, options.mode).catch(() => undefined);
        }
        Logger.log(`Directory created or already exists: ${directoryPath}`);
    } catch (error) {
        Logger.error(`Error creating directory: ${(error as NodeJS.ErrnoException).message}`);
    }
}

/**
 * Writes JSON data to a file.
 * @param filePath - The path of the file to write to.
 * @param data - The data to write to the file.
 * @returns {Promise<void>}
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
export async function writeJSONDataToFile (filePath: string, data: any, options?: { mode?: number }): Promise<void> {
    try {
        const dataString = JSON.stringify(data, null, 4);
        await fs.writeFile(filePath, dataString, {
            encoding: 'utf8',
            ...(options?.mode != null ? { mode: options.mode } : {})
        });
        if (options?.mode != null && process.platform !== 'win32') {
            await fs.chmod(filePath, options.mode).catch(() => undefined);
        }
        Logger.log(`File written successfully to ${filePath}`);
    } catch (error) {
        Logger.error(`Error writing file: ${(error as NodeJS.ErrnoException).message}`);
    }
}

/**
 * Deletes a file.
 * @param filePath - The path of the file to delete.
 * @returns {Promise<void>}
 */
export async function deleteFile (filePath: string): Promise<void> {
    try {
        await fs.unlink(filePath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            Logger.log(`File at path ${filePath} does not exist`);
        } else {
            Logger.error(`Error deleting file: ${String(error)}`);
        }
    }
}

/**
 * Resolves a symbolic link to its target path.
 * @param executablePath - The path of the symbolic link.
 * @returns {Promise<string>} The resolved target path.
 */
export async function resolveSymlink (executablePath: string | null): Promise<string> {
    if (executablePath === null || executablePath === undefined || executablePath === '') {
        return '';
    }
    try {
        return await fs.realpath(executablePath);
    } catch (error) {
        return path.resolve(executablePath);
    }
}

/**
 * Asynchronously finds the path of an executable on the system's PATH.
 *
 * @param executable - The name of the executable to find.
 * @returns {Promise<string|null>} A promise that resolves to the path of the executable if found, or null if not found.
 */
export async function findExecutableOnPath (executable: string): Promise<string | null> {
    try {
        const lookupCommand = process.platform === 'win32' ? 'where' : 'which';
        const { stdout } = await execFilePromise(lookupCommand, [executable]);
        const firstLine = stdout.split(/\r?\n/).map(line => line.trim()).find(line => line.length > 0);
        return firstLine ?? null;
    } catch (err) {
        return null;
    }
}
