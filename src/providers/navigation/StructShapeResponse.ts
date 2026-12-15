// Copyright 2026 The MathWorks, Inc.

import type { Range } from 'vscode-languageserver'
import type {
    StructShapeAnalysis,
    StructShapeSite,
    StructShapeSiteContext,
    UnsupportedFieldAnalysis
} from '../../indexing/FieldPathEngine'

export interface StructShapeSiteReference {
    readonly contextId: number
    readonly range: Range
}

interface EncodedStructShape extends StructShapeAnalysis<StructShapeSiteReference> {
    readonly siteContexts: readonly StructShapeSiteContext[]
}

export type StructShapeWithStatusResult = EncodedStructShape | UnsupportedFieldAnalysis

/** Assign IDs in first-use order to the sites retained by a successful analysis attempt. */
export function encodeStructShape (analysis: StructShapeAnalysis): EncodedStructShape {
    const siteContexts: StructShapeSiteContext[] = []
    const byExpression = new Map<string, Map<string, number>>()

    function reference (site: StructShapeSite): StructShapeSiteReference {
        const { uri, range, expression, enclosingScope, syntaxKind, conditional, viaHelper } = site

        // Use the expression directly as a key. A large constructor can occur in hundreds of sites.
        let ids = byExpression.get(expression)
        if (ids == null) {
            ids = new Map()
            byExpression.set(expression, ids)
        }
        const key = JSON.stringify([uri, enclosingScope, syntaxKind, conditional, viaHelper])
        let contextId = ids.get(key)
        if (contextId == null) {
            contextId = siteContexts.length
            ids.set(key, contextId)
            siteContexts.push({
                uri,
                expression,
                enclosingScope,
                syntaxKind,
                conditional,
                ...(viaHelper != null ? { viaHelper } : {})
            })
        }
        return { contextId, range }
    }

    function encodeFields (fields: StructShapeAnalysis['fields']): EncodedStructShape['fields'] {
        return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, {
            ...field,
            producers: field.producers.map(reference),
            readers: field.readers.map(reference),
            existenceChecks: field.existenceChecks.map(reference),
            children: encodeFields(field.children)
        }]))
    }

    return { ...analysis, fields: encodeFields(analysis.fields), siteContexts }
}
