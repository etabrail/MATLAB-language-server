// Copyright 2025 The MathWorks, Inc.
import Logger from '../logging/Logger'

/* eslint-disable @typescript-eslint/no-explicit-any */

// Currently, parsing does not support n-dimensional matrices where n > 2
type Size = [nRows: number, nCols: number]

interface MatlabDataArray {
    mwtype: string
    mwsize: Size
    mwdata: any
}

function isMatlabDataArray (obj: any): obj is MatlabDataArray {
    return obj != null && typeof obj === 'object' && 'mwtype' in obj && 'mwsize' in obj && 'mwdata' in obj
}

/**
 * Parses a value returned by the MVM. This parser will remove the
 * MATLAB Data Array format and return a value which is much closer
 * to the data's format in MATLAB.
 *
 * Note: There are values which are representable in MATLAB but not
 * in JavaScript. This does not attempt to handle those cases, as
 * they are not currently necessary in the language server.
 *
 * @param obj A value or object returned by the MVM
 * @returns A parsed value or object
 */
export default function parse (obj: any): any {
    if (isMatlabDataArray(obj)) {
        if (!Array.isArray(obj.mwsize) || obj.mwsize.length !== 2) {
            if (Array.isArray(obj.mwsize) && obj.mwsize.some((d: number) => d === 0)) {
                return obj.mwtype === 'char' ? '' : []
            }
            Logger.error(`Unexpected size when parsing: [${Array.isArray(obj.mwsize) ? obj.mwsize.join(', ') : String(obj.mwsize)}]`)
            if (obj.mwtype === 'char') {
                return typeof obj.mwdata?.[0] === 'string' ? obj.mwdata[0] : ''
            }
            if (Array.isArray(obj.mwsize) && obj.mwsize.length > 2 && obj.mwsize.every((d: unknown) => typeof d === 'number' && Number.isInteger(d) && d > 0)) {
                const dims = obj.mwsize as number[]
                const pageSize = dims[0] * dims[1]
                const values = obj.mwtype === 'logical' && Array.isArray(obj.mwdata)
                    ? obj.mwdata.map(Boolean)
                    : (obj.mwtype === 'struct'
                            ? Array.from({ length: dims.reduce((a, b) => a * b, 1) }, (_, idx) => parseStruct(obj.mwdata, idx))
                            : (Array.isArray(obj.mwdata) ? obj.mwdata : []))
                const shouldParseElem = obj.mwtype === 'cell'
                const buildSlices = (dimIdx: number, offset: number): any => {
                    if (dimIdx === 1) {
                        return reformatData(values.slice(offset, offset + pageSize), [dims[0], dims[1]], shouldParseElem)
                    }
                    const stride = dims.slice(0, dimIdx).reduce((a, b) => a * b, 1)
                    const out: any[] = []
                    for (let i = 0; i < dims[dimIdx]; i++) {
                        out.push(buildSlices(dimIdx - 1, offset + i * stride))
                    }
                    return out
                }
                return buildSlices(dims.length - 1, 0)
            }
            if (obj.mwtype === 'struct') {
                const total = Array.isArray(obj.mwsize) ? (obj.mwsize as number[]).reduce((a, b) => a * b, 1) : 0
                const items: any[] = []
                for (let i = 0; i < total; i++) {
                    items.push(parseStruct(obj.mwdata, i))
                }
                return items
            }
            if (obj.mwtype === 'cell') {
                return Array.isArray(obj.mwdata) ? obj.mwdata.map(parse) : []
            }
            if (obj.mwtype === 'logical') {
                return Array.isArray(obj.mwdata) ? obj.mwdata.map(Boolean) : Boolean(obj.mwdata)
            }
            return Array.isArray(obj.mwdata) ? [...obj.mwdata] : obj.mwdata
        }

        switch (obj.mwtype) {
            case 'logical':
                return parseLogical(obj)
            case 'int8':
            case 'uint8':
            case 'int16':
            case 'uint16':
            case 'int32':
            case 'uint32':
            case 'int64':
            case 'uint64':
            case 'single':
            case 'double':
                return parseNumber(obj)
            case 'string':
                return reformatData(obj.mwdata, obj.mwsize, false)
            case 'char':
                return reformatCharVector(obj.mwdata[0] as string, obj.mwsize)
            case 'cell':
                return reformatData(obj.mwdata, obj.mwsize)
            case 'struct':
                return parseStructArray(obj)
            default:
                Logger.warn(`Unexpected mwtype encountered: ${obj.mwtype}`)
                Logger.warn('  An additional parser may be needed.')
                return obj
        }
    } else if (Array.isArray(obj)) {
        // Handle simple matrices
        return parseArray(obj)
    } else if (obj !== null && typeof obj === 'object') {
        // Handle structs
        return parseStruct(obj)
    } else {
        // Basic data types (e.g. numbers, 1-D char vectors, booleans)
        return obj
    }
}

/**
 * Parses an array, recursively parsing each item within the array.
 *
 * @param obj An array representing a basic MATLAB matrix
 * @returns A recursively parsed array
 */
function parseArray (obj: any[]): any[] {
    // 1-D arrays are wrapped in an extra array
    const values = obj.length === 1 && Array.isArray(obj[0]) ? obj[0] : obj
    return values.map(parse)
}

/**
 * Parses a MATLAB struct object, recursively parsing the values of each field.
 *
 * @param obj An object representing a MATLAB struct
 * @returns A recursively parsed object
 */
function parseStruct (obj: {[key: string]: any}, index?: number): any {
    const parsedStruct: any = {}
    for (const key in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
            parsedStruct[key] = (index == null) ? parse(obj[key]) : parse(obj[key][index])
        }
    }
    return parsedStruct
}

function parseStructArray (obj: MatlabDataArray): any {
    const parsedStructArray: any[] = []
    const length = obj.mwsize[0] * obj.mwsize[1]
    for (let i = 0; i < length; i++) {
        parsedStructArray.push(parseStruct(obj.mwdata, i))
    }

    // Now, still may need to reformat the data, but do not need to re-parse
    return reformatData(parsedStructArray, obj.mwsize, false)
}

function parseLogical (obj: MatlabDataArray): boolean | boolean[] | boolean[][] {
    if (obj.mwsize[0] === 1 && obj.mwsize[1] === 1) {
        return Boolean(obj.mwdata[0])
    }
    return reformatData(Array.isArray(obj.mwdata) ? obj.mwdata.map(Boolean) : [], obj.mwsize, false)
}

/**
 * Parses a MATLAB number (e.g. uint32)
 *
 * @param obj A MATLAB Data Array representing a number
 * @returns The parsed number(s)
 */
function parseNumber (obj: MatlabDataArray): number | number[] {
    if (obj.mwsize[0] === 1 && obj.mwsize[1] === 1) {
        // If a scalar number, just return it
        return obj.mwdata[0]
    }

    // Otherwise, reformat the data
    return reformatData(obj.mwdata, obj.mwsize, false) // No need to recursively parse the contents - we know they are numbers
}

/**
 * Reformats an array of values into the specified size. If the size is 1-dimensional,
 * the values are simply mapped and parsed (if requested). For 2-dimensional sizes,
 * the values are reformatted into a 2D array.
 *
 * This is because the MATLAB Data Array format stores values in a 1-dimensional array,
 * even for 2-dimensional matrices, in a column-major order.
 *
 * Special case: If the desired size has has a value of 0 in any dimension, an empty
 * array will be returned.
 *
 * @param values The data to be reformatted
 * @param size The size the data should be reformatted to
 * @param shouldParse Whether or not the values should be recursively parsed.
 * @returns An array of the desired size containing the reformatted and (optionally) parsed values.
 */
function reformatData (values: any[], size: Size, shouldParse: boolean = true): any {
    const [nRows = 1, nCols = 1] = size

    if (nRows === 0 || nCols === 0) {
        // If 0-dimensional, return an empty array
        return []
    }

    if (nRows === 1 || nCols === 1) {
        // If 1-dimensional, no need to reformat. Just parse the data.
        return values.map(value => shouldParse ? parse(value) : value)
    }

    const result: any[][] = []
    for (let r = 0; r < nRows; r++) {
        const rowVals: any[] = []
        for (let c = 0; c < nCols; c++) {
            const index = r + c * nRows
            let value = values[index]

            if (shouldParse) {
                value = parse(value)
            }

            rowVals.push(value)
        }
        result.push(rowVals)
    }

    return result
}

/**
 * Similar to {@link reformatData}, this function reformats a character vector based on
 * the specified size.
 *
 * Special case: If the desired size has a value of 0 in any dimension, an empty
 * string will be returned.
 *
 * @param charVector The string representing the character vector
 * @param size The size the data should be reformatted to
 * @returns A string or array of the desired size containing the reformatted char vector
 */
function reformatCharVector (charVector: string, size: Size): string | string[] {
    const [nRows = 1, nCols = 1] = size

    if (nRows === 0 || nCols === 0) {
        // If 0-dimensional, return an empty string
        return ''
    }

    if (nRows === 1 || nCols === 1) {
        // 1D char vector
        return charVector
    }

    const result = []
    for (let r = 0; r < nRows; r++) {
        let rowVal = ''
        for (let c = 0; c < nCols; c++) {
            const index = r + c * nRows
            const charVal = charVector.charAt(index)
            rowVal += charVal
        }
        result.push(rowVal)
    }
    return result
}
