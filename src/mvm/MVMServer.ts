// Copyright 2024-2026 The MathWorks, Inc.

import Logger from '../logging/Logger'
import NotificationService, { Notification } from '../notifications/NotificationService'
import MVM, { IMVM, MatlabMVMConnectionState, EvalRequest, EvalResponse, FEvalRequest, FEvalResponse, BreakpointRequest, PromptState } from './impl/MVM'

function formatMvmError (id: string, err: unknown): { error: { id: string, msg: string } } {
    return {
        error: {
            id,
            msg: err instanceof Error ? err.message : String(err ?? 'MVM request failed')
        }
    };
}

interface PendingMvmRequest {
    readonly notification: Notification
    readonly errorId: string
    readonly wrapInResult: boolean
}

/**
 * Provides an interface for sending evals and fevals and listening to the results.
 */
export default class MVMServer {
    private readonly _mvm: MVM;
    private readonly _notificationService: typeof NotificationService;
    private readonly _pendingRequests = new Map<string | number, PendingMvmRequest>();

    constructor (mvm: MVM, notificationService: typeof NotificationService) {
        this._mvm = mvm;
        this._notificationService = notificationService;

        this._setupListeners();

        // Set up connection notification listeners
        this._notificationService.registerNotificationListener(Notification.MVMEvalRequest, this._doEval.bind(this));
        this._notificationService.registerNotificationListener(Notification.MVMFevalRequest, this._doFeval.bind(this));
        this._notificationService.registerNotificationListener(Notification.MVMInterruptRequest, this._doInterrupt.bind(this));
        this._notificationService.registerNotificationListener(Notification.MVMSetBreakpointRequest, this._doSetBreakpoint.bind(this));
        this._notificationService.registerNotificationListener(Notification.MVMClearBreakpointRequest, this._doClearBreakpoint.bind(this));
        this._notificationService.registerNotificationListener(Notification.MVMUnpauseRequest, this._doUnpause.bind(this));
    }

    private _setupListeners (): void {
        this._mvm.on(IMVM.Events.stateChange, this._handleMvmStateChange.bind(this))
        this._mvm.on(IMVM.Events.output, this._handleOutput.bind(this));
        this._mvm.on(IMVM.Events.clc, this._handleClc.bind(this));
        this._mvm.on(IMVM.Events.inputPrompt, this._handleInputPrompt.bind(this));
        this._mvm.on(IMVM.Events.promptChange, this._handlePromptChange.bind(this));
    }

    private _handleMvmStateChange (state: MatlabMVMConnectionState, release?: string): void {
        if (state === MatlabMVMConnectionState.DISCONNECTED) {
            this._failAllPendingRequests('MATLAB disconnected while request was in flight.');
        }
        this._notificationService.sendNotification(Notification.MVMStateChange, { state, release });
    }

    private _failAllPendingRequests (message: string): void {
        const entries = Array.from(this._pendingRequests.entries());
        this._pendingRequests.clear();
        for (const [requestId, pending] of entries) {
            const errPayload = formatMvmError(pending.errorId, message);
            if (pending.wrapInResult) {
                this._notificationService.sendNotification(pending.notification, {
                    requestId,
                    result: errPayload
                });
            } else {
                this._notificationService.sendNotification(pending.notification, {
                    requestId,
                    ...errPayload
                });
            }
        }
    }

    private _trackRequest (
        requestId: string | number,
        pending: PendingMvmRequest,
        promise: Promise<unknown> | undefined,
        onSuccess: (result: unknown) => void
    ): void {
        if (promise == null) {
            const errPayload = formatMvmError(pending.errorId, 'MATLAB MVM is not ready.');
            this._notificationService.sendNotification(
                pending.notification,
                pending.wrapInResult ? { requestId, result: errPayload } : { requestId, ...errPayload }
            );
            return;
        }
        this._pendingRequests.set(requestId, pending);
        void promise.then((result: unknown) => {
            if (this._pendingRequests.get(requestId) !== pending) {
                return;
            }
            this._pendingRequests.delete(requestId);
            onSuccess(result);
        }, (err: unknown) => {
            if (this._pendingRequests.get(requestId) !== pending) {
                return;
            }
            this._pendingRequests.delete(requestId);
            Logger.error(`MVM request ${String(requestId)} (${pending.errorId}) failed: ${String(err)}`);
            const errPayload = formatMvmError(pending.errorId, err);
            this._notificationService.sendNotification(
                pending.notification,
                pending.wrapInResult ? { requestId, result: errPayload } : { requestId, ...errPayload }
            );
        });
    }

    private _doEval (data: EvalRequest): void {
        const requestId = data.requestId;

        if (requestId === undefined) {
            return;
        }

        const pending: PendingMvmRequest = {
            notification: Notification.MVMEvalComplete,
            errorId: 'matlabls:mvm:evalFailed',
            wrapInResult: false
        };
        this._trackRequest(
            requestId,
            pending,
            this._mvm.eval(data.command, data.isUserEval, data.capabilitiesToRemove),
            () => {
                this._notificationService.sendNotification(Notification.MVMEvalComplete, {
                    requestId
                } as EvalResponse);
            }
        );
    }

    private _doFeval (data: FEvalRequest): void {
        const requestId = data.requestId;
        if (requestId === undefined) {
            return;
        }
        const pending: PendingMvmRequest = {
            notification: Notification.MVMFevalComplete,
            errorId: 'matlabls:mvm:fevalFailed',
            wrapInResult: true
        };
        this._trackRequest(
            requestId,
            pending,
            this._mvm.feval(data.functionName, data.nargout, data.args, data.isUserEval, data.capabilitiesToRemove),
            (result: unknown) => {
                this._notificationService.sendNotification(Notification.MVMFevalComplete, {
                    requestId,
                    result
                } as FEvalResponse);
            }
        );
    }

    private _doSetBreakpoint (data: BreakpointRequest): void {
        const requestId = data.requestId;
        if (requestId === undefined) {
            return;
        }
        const pending: PendingMvmRequest = {
            notification: Notification.MVMSetBreakpointComplete,
            errorId: 'matlabls:mvm:setBreakpointFailed',
            wrapInResult: true
        };
        this._trackRequest(
            requestId,
            pending,
            this._mvm.setBreakpoint(data.fileName, data.lineNumber, data.condition, data.anonymousIndex),
            (result: unknown) => {
                this._notificationService.sendNotification(Notification.MVMSetBreakpointComplete, {
                    requestId,
                    result
                });
            }
        );
    }

    private _doClearBreakpoint (data: BreakpointRequest): void {
        const requestId = data.requestId;
        if (requestId === undefined) {
            return;
        }
        const pending: PendingMvmRequest = {
            notification: Notification.MVMClearBreakpointComplete,
            errorId: 'matlabls:mvm:clearBreakpointFailed',
            wrapInResult: true
        };
        this._trackRequest(
            requestId,
            pending,
            this._mvm.clearBreakpoint(data.fileName, data.lineNumber, data.condition, data.anonymousIndex),
            (result: unknown) => {
                this._notificationService.sendNotification(Notification.MVMClearBreakpointComplete, {
                    requestId,
                    result
                });
            }
        );
    }

    private _doInterrupt (): void {
        this._mvm.interrupt();
    }

    private _doUnpause (): void {
        this._mvm.unpause();
    }

    private _handleOutput (data: unknown): void {
        this._notificationService.sendNotification(Notification.MVMText, data)
    }

    private _handleClc (): void {
        this._notificationService.sendNotification(Notification.MVMClc);
    }

    private _handleInputPrompt (promptString: string): void {
        this._notificationService.sendNotification(Notification.MVMInputPrompt, promptString);
    }

    private _handlePromptChange (state: PromptState, isIdle: boolean): void {
        this._notificationService.sendNotification(Notification.MVMPromptChange, {
            state,
            isIdle
        });
    }
}
