// Copyright 2022 - 2026 The MathWorks, Inc.

import ReadLeases from './ReadLeases'
import { DidChangeConfigurationNotification, DidChangeConfigurationParams } from 'vscode-languageserver'
import ClientCapabilitiesManager from './ClientCapabilitiesManager'
import { reportTelemetrySettingsChange } from '../logging/TelemetryUtils'
import { getCliArgs } from '../utils/CliUtils'
import ClientConnection from '../ClientConnection'

export enum Argument {
    // Basic arguments
    MatlabLaunchCommandArguments = 'matlabLaunchCommandArgs',
    MatlabInstallationPath = 'matlabInstallPath',
    MatlabConnectionTiming = 'matlabConnectionTiming',

    ShouldIndexWorkspace = 'indexWorkspace',

    // Advanced arguments
    MatlabUrl = 'matlabUrl',

    SnippetIgnoreList = 'snippetIgnoreList'
}

export enum ConnectionTiming {
    OnStart = 'onStart',
    OnDemand = 'onDemand',
    Never = 'never'
}

interface CliArguments {
    [Argument.MatlabLaunchCommandArguments]: string
    [Argument.MatlabUrl]: string
    [Argument.SnippetIgnoreList]: string
}

export interface Settings {
    installPath: string
    matlabConnectionTiming: ConnectionTiming
    indexWorkspace: boolean
    ignoredPaths: string[]
    ignoredPathsBaseUri?: string
    telemetry: boolean
    maxFileSizeForAnalysis: number
    workspaceIndexTimeoutMs?: number
    /** Send up to this many normalized sources per call. Omit to have MATLAB read the files. */
    workspaceIndexSourceBatchSize?: number
    /** The folder which keeps the parsed code of the workspace between sessions; it is not kept if this is not set. */
    indexCacheFolder?: string
    signIn: boolean
    /** Subscribe to MATLAB project open and close events on launch. Defaults to true. */
    projectNotifications?: boolean
    prewarmGraphics: boolean
    defaultEditor: boolean
    [otherKey: string]: unknown // Other settings not explicitly used by the language server
}

export const DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS = 180_000

const DEFAULT_SETTINGS: Settings = {
    installPath: '',
    matlabConnectionTiming: ConnectionTiming.OnStart,
    indexWorkspace: false,
    ignoredPaths: [],
    ignoredPathsBaseUri: undefined,
    telemetry: true,
    maxFileSizeForAnalysis: 0,
    workspaceIndexTimeoutMs: DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS,
    indexCacheFolder: undefined,
    signIn: false,
    prewarmGraphics: true,
    defaultEditor: true
}

function normalizeWorkspaceIndexTimeoutMs (value: unknown): number {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
        return Math.floor(value)
    }
    return DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS
}

export function resolveWorkspaceIndexTimeoutMs (override?: number, configured?: number): number {
    if (override != null && Number.isFinite(override) && override >= 1) {
        return Math.floor(override)
    }
    return normalizeWorkspaceIndexTimeoutMs(configured)
}

function normalizeIgnoredPaths (value: unknown): string[] {
    if (!Array.isArray(value)) {
        return []
    }
    return value.filter((item): item is string => typeof item === 'string')
}

function normalizeOptionalString (value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined
}

function areSettingValuesEqual (a: unknown, b: unknown): boolean {
    if (a === b) {
        return true
    }
    if (Array.isArray(a) && Array.isArray(b)) {
        if (a.length !== b.length) {
            return false
        }
        return a.every((val, idx) => val === b[idx])
    }
    return false
}

function cloneSettings (settings: Settings): Settings {
    return {
        ...settings,
        ignoredPaths: [...settings.ignoredPaths]
    }
}

export class ConfigurationManager {
    private readonly baseSettings: Settings
    private settings: Settings
    private hasFetchedInitialConfiguration = false
    private configUpdateQueue: Promise<void> = Promise.resolve()

    // Holds additional command line arguments that are not part of the configuration
    private readonly additionalArguments: CliArguments

    private hasConfigurationCapability = false

    // Map to keep track of callbacks to execute when a specific setting changes
    private readonly settingChangeCallbacks = new Map<string, Array<(configuration: Settings) => void | Promise<void>>>()

    constructor () {
        const cliArgs = getCliArgs()

        this.baseSettings = {
            installPath: cliArgs[Argument.MatlabInstallationPath] ?? DEFAULT_SETTINGS.installPath,
            matlabConnectionTiming: cliArgs[Argument.MatlabConnectionTiming] as ConnectionTiming ?? DEFAULT_SETTINGS.matlabConnectionTiming,
            indexWorkspace: cliArgs[Argument.ShouldIndexWorkspace] ?? DEFAULT_SETTINGS.indexWorkspace,
            ignoredPaths: [...DEFAULT_SETTINGS.ignoredPaths],
            ignoredPathsBaseUri: DEFAULT_SETTINGS.ignoredPathsBaseUri,
            telemetry: DEFAULT_SETTINGS.telemetry,
            maxFileSizeForAnalysis: DEFAULT_SETTINGS.maxFileSizeForAnalysis,
            workspaceIndexTimeoutMs: DEFAULT_SETTINGS.workspaceIndexTimeoutMs,
            indexCacheFolder: DEFAULT_SETTINGS.indexCacheFolder,
            signIn: DEFAULT_SETTINGS.signIn,
            prewarmGraphics: DEFAULT_SETTINGS.prewarmGraphics,
            defaultEditor: DEFAULT_SETTINGS.defaultEditor
        }
        this.settings = cloneSettings(this.baseSettings)

        this.additionalArguments = {
            [Argument.MatlabLaunchCommandArguments]: cliArgs[Argument.MatlabLaunchCommandArguments] ?? '',
            [Argument.MatlabUrl]: cliArgs[Argument.MatlabUrl] ?? '',
            [Argument.SnippetIgnoreList]: cliArgs[Argument.SnippetIgnoreList] ?? ''
        }
    }

    /**
     * Sets up the configuration manager
     */
    setup (): void {
        const connection = ClientConnection.getConnection()

        this.hasConfigurationCapability = ClientCapabilitiesManager.hasWorkspaceConfiguration()

        if (ClientCapabilitiesManager.hasDynamicConfigurationRegistration()) {
            void Promise.resolve(connection.client.register(DidChangeConfigurationNotification.type)).catch(err => {
                console.error(`Error registering DidChangeConfigurationNotification: ${String(err)}`)
            })
        }

        connection.onDidChangeConfiguration(params => {
            void this.handleConfigurationChanged(params).catch(err => {
                console.error(`Error handling configuration change: ${String(err)}`)
            })
        })
    }

    /**
     * Registers a callback for setting changes.
     *
     * @param settingName - The setting to listen for.
     * @param onSettingChangeCallback - The callback invoked on setting change.
     */
    addSettingCallback (settingName: string, onSettingChangeCallback: (configuration: Settings) => void | Promise<void>): void {
        let callbacks = this.settingChangeCallbacks.get(settingName)
        if (callbacks == null) {
            callbacks = []
            this.settingChangeCallbacks.set(settingName, callbacks)
        }
        if (!callbacks.includes(onSettingChangeCallback)) {
            callbacks.push(onSettingChangeCallback)
        }
    }

    /**
     * Gets the configuration for the language server
     *
     * @returns The current configuration
     */
    async getConfiguration (): Promise<Settings> {
        if (this.hasConfigurationCapability && !this.hasFetchedInitialConfiguration) {
            await this.enqueueConfigUpdate(async () => {
                if (!this.hasFetchedInitialConfiguration) {
                    await this.fetchConfiguration()
                }
            })
        } else {
            await this.configUpdateQueue
        }

        return cloneSettings(this.settings)
    }

    private pendingUpdates = 0

    canLease (): boolean {
        return this.pendingUpdates === 0
    }

    private enqueueConfigUpdate (operation: () => Promise<void>): Promise<void> {
        ReadLeases.revoke()
        this.pendingUpdates++
        const next = this.configUpdateQueue.then(operation, operation).finally(() => { this.pendingUpdates-- })
        this.configUpdateQueue = next.catch(() => undefined)
        return next
    }

    /**
     * Fetches the workspace configuration from the client and merges it into
     * the current settings. The workspace configuration takes priority over
     * the CLI-seeded initial values.
     */
    private async fetchConfiguration (): Promise<void> {
        const connection = ClientConnection.getConnection()
        const rawConfig = await connection.workspace.getConfiguration('MATLAB') as Partial<Settings> | null | undefined
        this.applyRawConfiguration(rawConfig)
        this.hasFetchedInitialConfiguration = true
    }

    private applyRawConfiguration (rawConfig: Partial<Settings> | null | undefined): void {
        const config = rawConfig ?? {}
        const rebuilt = cloneSettings(this.baseSettings)
        for (const [key, value] of Object.entries(config)) {
            if (value !== undefined) {
                rebuilt[key] = value
            }
        }
        // Normalize typed/collection fields so removed or malformed entries never corrupt consumers
        if (typeof rebuilt.installPath !== 'string') {
            rebuilt.installPath = this.baseSettings.installPath
        }
        rebuilt.ignoredPaths = normalizeIgnoredPaths(config.ignoredPaths)
        rebuilt.ignoredPathsBaseUri = normalizeOptionalString(config.ignoredPathsBaseUri)
        rebuilt.indexCacheFolder = normalizeOptionalString(config.indexCacheFolder)
        rebuilt.workspaceIndexTimeoutMs = normalizeWorkspaceIndexTimeoutMs(config.workspaceIndexTimeoutMs)

        ReadLeases.revoke()
        this.settings = rebuilt
    }

    /**
     * Gets the value of the given argument
     *
     * @param argument The argument
     * @returns The argument's value
     */
    getArgument (argument: Argument.MatlabLaunchCommandArguments | Argument.MatlabUrl | Argument.SnippetIgnoreList): string {
        return this.additionalArguments[argument]
    }

    /**
     * Handles a change in the configuration
     * @param params The configuration changed params
     */
    private async handleConfigurationChanged (params: DidChangeConfigurationParams): Promise<void> {
        await this.enqueueConfigUpdate(async () => {
            // If the initial configuration has not yet been fetched, skip the
            // comparison — the "old" values are just the CLI-seeded defaults and
            // there are no meaningful callbacks to fire.
            const shouldCompare = !this.hasConfigurationCapability || this.hasFetchedInitialConfiguration

            const oldConfig = cloneSettings(this.settings)

            if (this.hasConfigurationCapability) {
                await this.fetchConfiguration()
            } else if (params.settings?.MATLAB != null) {
                this.applyRawConfiguration(params.settings.MATLAB as Partial<Settings>)
            }

            if (shouldCompare) {
                this.compareSettingChanges(oldConfig, cloneSettings(this.settings))
            }
        })
    }

    private compareSettingChanges (oldConfiguration: Settings, newConfiguration: Settings): void {
        const keys = Array.from(new Set([
            ...Object.keys(oldConfiguration),
            ...Object.keys(newConfiguration)
        ]))

        for (const settingName of keys) {
            const oldValue = oldConfiguration[settingName]
            const newValue = newConfiguration[settingName]

            if (!areSettingValuesEqual(oldValue, newValue)) {
                reportTelemetrySettingsChange(
                    settingName,
                    String(newValue ?? ''),
                    String(oldValue ?? '')
                )

                // As the setting changed, execute all corresponding callbacks for it.
                const callbacks = this.settingChangeCallbacks.get(settingName)
                if (callbacks != null) {
                    for (const callback of callbacks) {
                        try {
                            void Promise.resolve(callback(newConfiguration)).catch(err => {
                                console.error(`Error in setting callback for '${settingName}': ${String(err)}`)
                            })
                        } catch (err) {
                            console.error(`Error in setting callback for '${settingName}': ${String(err)}`)
                        }
                    }
                }
            }
        }
    }
}

export default new ConfigurationManager()
