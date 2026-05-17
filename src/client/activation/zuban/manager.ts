// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as path from 'path';
import { spawnSync } from 'child_process';
import '../../common/extensions';

import { ICommandManager } from '../../common/application/types';
import { IDisposable, Resource } from '../../common/types';
import { debounceSync } from '../../common/utils/decorators';
import { IServiceContainer } from '../../ioc/types';
import { PythonEnvironment } from '../../pythonEnvironments/info';
import { captureTelemetry } from '../../telemetry';
import { EventName } from '../../telemetry/constants';
import { Commands } from '../commands';
import { ZubanLanguageClientMiddleware } from './languageClientMiddleware';
import { ILanguageServerAnalysisOptions, ILanguageServerManager, ILanguageServerProxy } from '../types';
import { traceDecoratorError, traceDecoratorVerbose, traceVerbose } from '../../logging';

export class ZubanLanguageServerManager implements ILanguageServerManager {
    private resource!: Resource;

    private interpreter: PythonEnvironment | undefined;

    private middleware: ZubanLanguageClientMiddleware | undefined;

    private disposables: IDisposable[] = [];

    private static commandDispose: IDisposable;

    private connected = false;

    private lsVersion: string | undefined;

    constructor(
        private readonly serviceContainer: IServiceContainer,
        private readonly analysisOptions: ILanguageServerAnalysisOptions,
        private readonly languageServerProxy: ILanguageServerProxy,
        commandManager: ICommandManager,
    ) {
        if (ZubanLanguageServerManager.commandDispose) {
            ZubanLanguageServerManager.commandDispose.dispose();
        }
        ZubanLanguageServerManager.commandDispose = commandManager.registerCommand(Commands.RestartLS, () => {
            this.restartLanguageServer().ignoreErrors();
        });
    }

    private static versionTelemetryProps(instance: ZubanLanguageServerManager) {
        return {
            lsVersion: instance.lsVersion,
        };
    }

    public dispose(): void {
        this.stopLanguageServer().ignoreErrors();
        ZubanLanguageServerManager.commandDispose.dispose();
        this.disposables.forEach((d) => d.dispose());
    }

    @traceDecoratorError('Failed to start language server')
    public async start(resource: Resource, interpreter: PythonEnvironment | undefined): Promise<void> {
        this.resource = resource;
        this.interpreter = interpreter;
        this.analysisOptions.onDidChange(this.restartLanguageServerDebounced, this, this.disposables);

        try {
            const command = interpreter ? path.join(path.dirname(interpreter.path), 'zuban') : 'zuban';
            this.lsVersion = spawnSync(command, ['--version']).output.join('\n');
        } catch (ex) {
            // Getting version here is best effort and does not affect how LS works and
            // failing to get version should not stop LS from working.
            traceVerbose('Failed to get Zuban version: ', ex);
        }

        await this.analysisOptions.initialize(resource, interpreter);
        await this.startLanguageServer();
    }

    public connect(): void {
        if (!this.connected) {
            this.connected = true;
            this.middleware?.connect();
        }
    }

    public disconnect(): void {
        if (this.connected) {
            this.connected = false;
            this.middleware?.disconnect();
        }
    }

    @debounceSync(1000)
    protected restartLanguageServerDebounced(): void {
        this.restartLanguageServer().ignoreErrors();
    }

    @traceDecoratorError('Failed to restart language server')
    @traceDecoratorVerbose('Restarting language server')
    protected async restartLanguageServer(): Promise<void> {
        await this.stopLanguageServer();
        await this.startLanguageServer();
    }

    @captureTelemetry(
        EventName.ZUBAN_LANGUAGE_SERVER_STARTUP,
        undefined,
        true,
        undefined,
        ZubanLanguageServerManager.versionTelemetryProps,
    )
    @traceDecoratorVerbose('Starting language server')
    protected async startLanguageServer(): Promise<void> {
        const options = await this.analysisOptions.getAnalysisOptions();
        this.middleware = new ZubanLanguageClientMiddleware(this.serviceContainer, this.lsVersion);
        options.middleware = this.middleware;

        // Make sure the middleware is connected if we restart and we we're already connected.
        if (this.connected) {
            this.middleware.connect();
        }

        // Then use this middleware to start a new language client.
        await this.languageServerProxy.start(this.resource, this.interpreter, options);
    }

    @traceDecoratorVerbose('Stopping language server')
    protected async stopLanguageServer(): Promise<void> {
        if (this.languageServerProxy) {
            await this.languageServerProxy.stop();
        }
    }
}
