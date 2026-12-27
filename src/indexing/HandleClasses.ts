// Copyright 2026 The MathWorks, Inc.

import type { MatlabClassdefInfo } from './FileInfoIndex'
import type { FileFieldPathIR } from './FieldPathExtractor'

const KNOWN_HANDLE_BASES = new Set([
    'handle',
    'matlab.mixin.setget',
    'matlab.mixin.setgetexactnames',
    'matlab.mixin.heterogeneous',
    'matlab.mixin.copyable',
    'matlab.system',
    'matlab.unittest.testcase'
])

/** Resolve constructor and base class names against the files captured for one solve. */
export class HandleClasses {
    private readonly classes = new Map<string, { readonly cls: MatlabClassdefInfo, readonly qualifiedName: string }>()
    private readonly cache = new Map<string, boolean>()

    constructor (files: Iterable<FileFieldPathIR>) {
        for (const file of files) {
            const cls = file.codeInfo.globalScopeInfo.classScope?.classdefInfo
            if (cls != null) {
                const clsName = cls.declarationNameId.name
                const pkg = file.codeInfo.package
                const qualifiedName = pkg.length > 0 ? `${pkg}.${clsName}` : clsName
                const entry = { cls, qualifiedName }
                this.classes.set(qualifiedName, entry)
                this.classes.set(qualifiedName.toLowerCase(), entry)
                if (!this.classes.has(clsName)) {
                    this.classes.set(clsName, entry)
                }
                if (!this.classes.has(clsName.toLowerCase())) {
                    this.classes.set(clsName.toLowerCase(), entry)
                }
            }
        }
    }

    isHandleConstructor (name: string): boolean {
        const entry = this.classes.get(name) ?? this.classes.get(name.toLowerCase())
        return entry != null && this.isHandleClass(entry.cls, entry.qualifiedName)
    }

    isHandleClass (cls: MatlabClassdefInfo, qualifiedKey?: string, seen = new Set<string>()): boolean {
        const key = (qualifiedKey ?? cls.declarationNameId.name).toLowerCase()
        const cached = this.cache.get(key)
        if (cached != null) return cached
        if (seen.has(key)) return false
        seen.add(key)
        for (const base of cls.baseClasses) {
            const baseLower = base.name.toLowerCase()
            if (KNOWN_HANDLE_BASES.has(baseLower)) {
                this.cache.set(key, true)
                return true
            }
            const baseEntry = this.classes.get(base.name) ?? this.classes.get(baseLower)
            if (baseEntry != null && this.isHandleClass(baseEntry.cls, baseEntry.qualifiedName, seen)) {
                this.cache.set(key, true)
                return true
            }
        }
        this.cache.set(key, false)
        return false
    }
}
