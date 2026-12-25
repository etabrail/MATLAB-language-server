// Copyright 2022 - 2024 The MathWorks, Inc.

// Start up the LSP server
import './utils/InitProxyEnv'
import { assertSupportedNodeRuntime } from './NodeVersionGuard'
import ClientConnection from './ClientConnection'
import * as server from './server'

assertSupportedNodeRuntime()

// Start up the language server
void server.startServer()

// Listen on the client connection
ClientConnection.getConnection().listen()
