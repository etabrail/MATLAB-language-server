// Copyright 2026 The MathWorks, Inc.

import { cacheAndClearProxyEnvironmentVariables } from './ProxyUtils'

// Keep Faye traffic to local MATLAB off the proxy. MatlabSession passes the cached settings to MATLAB.
cacheAndClearProxyEnvironmentVariables()
