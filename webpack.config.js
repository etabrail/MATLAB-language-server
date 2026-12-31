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
    // Let Node resolve dynamic requires in Express and Yargs. The release archive
    // includes these packages and their dependencies alongside the parser and its WASM assets.
    externals: ['chokidar', 'express', 'yargs', 'web-tree-sitter', '@lumis-sh/wasm-matlab'],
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
