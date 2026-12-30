'use strict'

const path = require('path')

const config = {
    target: 'node',
    mode: 'none',
    node: {
        __dirname: false
    },
    entry: './src/index.ts',
    output: {
        path: path.resolve(__dirname, 'out'),
        filename: 'index.js',
        libraryTarget: 'commonjs2'
    },
    devtool: 'source-map',
    resolve: {
        extensions: ['.ts', '.js']
    },
    // Keep the parser runtime beside its WASM assets in the standalone release.
    externals: ['chokidar', 'web-tree-sitter', '@lumis-sh/wasm-matlab'],
    module: {
        rules: [
            {
                test: /\.ts$/,
                exclude: /node_modules/,
                use: [
                    {
                        loader: 'ts-loader'
                    }
                ]
            },
            {
                test: /\.node$/,
                loader: 'node-loader'
            }
        ]
    }
}

module.exports = config
