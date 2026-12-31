'use strict'

const { isIP, isIPv6 } = require('node:net')
const { domainToASCII, urlToHttpOptions } = require('node:url')

// Keep the socket host for certificate checks. Only DNS names can be sent as SNI.
function serverName (host) {
    return isIP(host) ? undefined : host
}

// The WebSocket client receives absolute URLs for the proxy and MATLAB origin.
exports.parse = function parse (address) {
    const { protocol, hostname, port } = urlToHttpOptions(new URL(address))
    return { protocol, hostname, port, servername: serverName(hostname) }
}

// The HTTPS tunnel receives a bare hostname. CONNECT requires IPv6 brackets,
// whereas the TLS socket uses the address without them.
exports.authority = function authority (host, port) {
    return (isIPv6(host) ? '[' + host + ']' : domainToASCII(host)) + ':' + port
}

exports.tunnelOptions = function tunnelOptions (hostname, socket) {
    const host = isIPv6(hostname) ? hostname : domainToASCII(hostname)
    return { host, servername: serverName(host), socket }
}
