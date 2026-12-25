// Copyright 2026 The MathWorks, Inc.

import { cacheAndClearProxyEnvironmentVariables } from './ProxyUtils'

// Cache and clear proxy environment variables before modules such as MatlabCommunicationManager
// are imported and capture proxy settings at module evaluation time.
cacheAndClearProxyEnvironmentVariables()
