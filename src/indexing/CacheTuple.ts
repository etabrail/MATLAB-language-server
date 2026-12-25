// Copyright 2026 The MathWorks, Inc.

import { FieldExpr } from './FieldPathExtractor'

// A null component can match any value in that position. An unknown
// tuple can also match any arity. The outer cell uses linear indexing.
export type CacheTuple = ReadonlyArray<string | null> | undefined

interface Atom {
    readonly type: string
    readonly rows: number
    readonly columns: number
    readonly data: readonly number[] | string
    readonly imaginary?: readonly number[]
}

export function overlaps (left: CacheTuple, right: CacheTuple): boolean {
    return left == null || right == null || (left.length === right.length &&
        left.every((part, i) => part == null || right[i] == null || part === right[i]))
}

function encode (atom: Atom | undefined): string | null {
    if (atom == null) return null
    // JSON preserves finite double precision. Keep NaN and signed infinities distinct.
    return JSON.stringify([atom.type, atom.rows, atom.columns, atom.data, atom.imaginary],
        (_, value) => typeof value === 'number' && !Number.isFinite(value) ? String(value) : value)
}

function scalar (value: number, imaginary = false): Atom {
    return { type: 'double', rows: 1, columns: 1, data: [imaginary ? 0 : value], imaginary: imaginary ? [value] : undefined }
}

function convert (a: Atom, type: string): Atom | undefined {
    if (typeof a.data === 'string') return
    if (type === 'double' || type === 'single') {
        const round = type === 'single' ? Math.fround : Number
        return { ...a, type, data: a.data.map(round), imaginary: a.imaginary?.map(round) }
    }
    if (a.imaginary != null) return
    if (type === 'logical') return { ...a, type, data: a.data.map(n => Number(n !== 0)) }
    const integer = /^(u?)int(8|16|32|64)$/.exec(type)
    if (integer == null) return
    const bound = 2 ** (Number(integer[2]) - (integer[1] === 'u' ? 0 : 1))
    if (a.data.every(x => Number.isSafeInteger(x) && x >= (integer[1] === 'u' ? 0 : -bound) && x < bound)) {
        return { ...a, type }
    }
}

/** Snapshot literal aliases at construction time, before the next assignment. */
export class CacheTupleFacts {
    private readonly atoms = new WeakMap<FieldExpr, Atom>()
    private readonly tuples = new WeakMap<FieldExpr, CacheTuple>()

    get (expr?: FieldExpr): CacheTuple {
        return expr == null ? undefined : this.tuples.get(expr)
    }

    record (expr: FieldExpr, locals: Map<string, FieldExpr>, builtin: (name: string) => boolean): void {
        if (expr.kind === 'cell_literal' && expr.dimensions != null) {
            const mayExpandList = (e: FieldExpr): boolean => {
                if (e.kind === 'dotted_access' || e.kind === 'dynamic_field') {
                    return true
                }
                if (e.kind === 'indexed_access') {
                    if (e.indexKind === 'brace') return true
                    return e.trailingSegments.some(seg =>
                        seg.kind === 'static' || seg.kind === 'dynamic' || seg.indexKind === 'brace'
                    )
                }
                return false
            }
            if (expr.elements.some(mayExpandList)) return
            const { rows, columns } = expr.dimensions
            const parts = expr.elements.map((_, i) => encode(this.atoms.get(expr.elements[(i % rows) * columns + Math.floor(i / rows)])))
            this.tuples.set(expr, parts)
            return
        }
        if (expr.kind === 'var') {
            const source = locals.get(expr.name)
            if (source != null) {
                const atom = this.atoms.get(source)
                if (atom != null) this.atoms.set(expr, atom)
                const key = this.get(source)
                if (key != null) this.tuples.set(expr, key)
                return
            }
        }
        const atom = this.atom(expr, builtin)
        if (atom != null) this.atoms.set(expr, atom)
    }

    private atom (expr: FieldExpr, builtin: (name: string) => boolean): Atom | undefined {
        if (expr.kind === 'literal') {
            if (expr.logicalValue != null) return { ...scalar(Number(expr.logicalValue)), type: 'logical' }
            if (expr.numericText != null) {
                if (expr.numericText === 'Inf') return scalar(Infinity)
                const token = expr.numericText.replace(/[dD]/, 'e')
                const isImagToken = /[ij]$/i.test(token)
                const value = Number(token.replace(/[ij]$/i, ''))
                // In MATLAB, 0i simplifies to real double 0 (isreal(0i) === true).
                return scalar(value, isImagToken && value !== 0)
            }
            if (expr.stringValue != null) {
                const char = expr.quoteStyle === 'single'
                return {
                    type: char ? 'char' : 'string',
                    rows: char && expr.stringValue === '' ? 0 : 1,
                    columns: char ? expr.stringValue.length : 1,
                    data: expr.stringValue
                }
            }
        }
        if (expr.kind === 'composite') {
            if (/^[+-](?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?$/.test(expr.rawText)) {
                return scalar(Number(expr.rawText.replace(/[dD]/, 'e')))
            }
            if (expr.matrixShape != null) {
                const items = expr.subExprs.map(e => this.atoms.get(e))
                const data: number[] = []
                const imaginary: number[] = []
                for (const item of items) {
                    if (item?.type !== 'double' || typeof item.data === 'string' || item.data.length !== 1) return
                    data.push(item.data[0])
                    imaginary.push(item.imaginary?.[0] ?? 0)
                }
                return { ...expr.matrixShape, type: 'double', data, imaginary: items.some(v => v?.imaginary != null) ? imaginary : undefined }
            }
        }
        if (expr.kind === 'call' && expr.args.length === 1 && builtin(expr.calleeName)) {
            const arg = this.atoms.get(expr.args[0])
            if (arg != null) return convert(arg, expr.calleeName)
        }
        if (expr.kind === 'call' && expr.calleeName === 'complex' && expr.args.length === 2 && builtin('complex')) {
            const [a, b] = expr.args.map(e => this.atoms.get(e))
            if (a?.type === 'double' && b?.type === 'double' && a.imaginary == null && b.imaginary == null &&
                a.rows === b.rows && a.columns === b.columns && typeof b.data !== 'string') return { ...a, imaginary: b.data }
        }
    }
}
