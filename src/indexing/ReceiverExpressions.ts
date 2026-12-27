// Copyright 2026 The MathWorks, Inc.

import { Range } from 'vscode-languageserver'
import {
    getBlockCommentMarkerOnLine,
    skipBlockCommentFromLineStart,
    skipHorizontalWhitespaceAndContinuations,
    SourceIndex
} from './MatlabSourceRecovery'

type ChainedReceiverInspection =
    | { readonly kind: 'no_match' }
    | {
        readonly kind: 'matched_member' | 'dynamic' | 'ambiguous'
        readonly endOffset: number
        readonly sawCallOrBrace: boolean
        readonly memberRange?: Range
    }

/**
 * Inspects chained indexing/call/member suffixes starting right after `afterOffset`
 * (e.g. `objs(1).baseStatic()`, `obj.(m)()`, `getObj().baseStatic()`).
 * - Recovers literal member accesses after `(...)` / `{...}` so unrelated accesses like
 *   `vSig(1).Version` do NOT falsely downgrade an unrelated static method.
 * - Flags any matching `.targetMemberName`, dynamic `.(...)`, or malformed chain.
 */
export function inspectChainedOrDynamicReceiverAccess (
    sourceIndex: SourceIndex,
    afterOffset: number,
    targetMemberName: string
): ChainedReceiverInspection {
    const text = sourceIndex.text
    const len = text.length
    let i = afterOffset
    let sawCallOrBrace = false

    const skipWsAndCont = (pos: number): { offset: number, unterminated: boolean } => {
        const res = skipHorizontalWhitespaceAndContinuations(text, pos)
        return { offset: res.offset, unterminated: res.unterminatedContinuation }
    }

    const skipBalanced = (openPos: number): number => skipBalancedGroupForward(text, openPos)

    let sawDynamic = false
    let dynamicCount = 0
    let lastDynamicEndOffset = afterOffset
    let dynamicSawCallOrBrace = false

    for (let step = 0; step < 32; step++) {
        const ws = skipWsAndCont(i)
        if (ws.unterminated) {
            return { kind: 'ambiguous', endOffset: i, sawCallOrBrace }
        }
        const cur = ws.offset
        if (cur >= len) {
            if (sawDynamic) {
                return {
                    kind: dynamicCount === 1 ? 'dynamic' : 'ambiguous',
                    endOffset: lastDynamicEndOffset,
                    sawCallOrBrace: dynamicSawCallOrBrace
                }
            }
            return { kind: 'no_match' }
        }
        const ch = text[cur]

        if (ch === '(' || ch === '{') {
            if (ch === '{') {
                sawCallOrBrace = true
            }
            const afterDelim = skipBalanced(cur)
            if (afterDelim < 0) {
                return { kind: 'ambiguous', endOffset: Math.min(len, cur + 1), sawCallOrBrace: true }
            }
            i = afterDelim
            continue
        }

        if (ch === '\'') {
            // Postfix conjugate transpose (`objs(1)'.baseStatic()`): advance and keep scanning chain
            sawCallOrBrace = true
            i = cur + 1
            continue
        }

        if (ch === '.' && !text.startsWith('...', cur)) {
            const nextCh = text[cur + 1]
            if (nextCh === '\'') {
                // Postfix non-conjugate transpose (`objs(1).'.baseStatic()`): advance and keep scanning chain
                sawCallOrBrace = true
                i = cur + 2
                continue
            }
            // Element-wise operators `.*`, `./`, `.\\`, `.^` terminate the chain cleanly
            if (nextCh === '*' || nextCh === '/' || nextCh === '\\' || nextCh === '^') {
                if (sawDynamic) {
                    return {
                        kind: dynamicCount === 1 ? 'dynamic' : 'ambiguous',
                        endOffset: lastDynamicEndOffset,
                        sawCallOrBrace: dynamicSawCallOrBrace
                    }
                }
                return { kind: 'no_match' }
            }
            const afterDotWs = skipWsAndCont(cur + 1)
            if (afterDotWs.unterminated || afterDotWs.offset >= len) {
                return { kind: 'ambiguous', endOffset: Math.min(len, cur + 1), sawCallOrBrace }
            }
            if (text[afterDotWs.offset] === '(') {
                const afterDyn = skipBalanced(afterDotWs.offset)
                if (afterDyn < 0) {
                    return { kind: 'ambiguous', endOffset: Math.min(len, afterDotWs.offset + 1), sawCallOrBrace: true }
                }
                // Continue scanning the FULL suffix chain so a later literal `.targetMemberName`
                // (e.g. `s.(m).ping()`) or second dynamic `s.(m).(n)()` is NEVER silently dropped!
                sawDynamic = true
                dynamicCount += 1
                lastDynamicEndOffset = afterDyn
                dynamicSawCallOrBrace = sawCallOrBrace
                sawCallOrBrace = true
                i = afterDyn
                continue
            }
            if (/[A-Za-z]/.test(text[afterDotWs.offset])) {
                let endIdent = afterDotWs.offset + 1
                while (endIdent < len && /[A-Za-z0-9_]/.test(text[endIdent])) {
                    endIdent += 1
                }
                const memberName = text.slice(afterDotWs.offset, endIdent)
                if (memberName === targetMemberName) {
                    return {
                        kind: 'matched_member',
                        endOffset: endIdent,
                        sawCallOrBrace,
                        memberRange: sourceIndex.rangeFromOffsets(afterDotWs.offset, endIdent)
                    }
                }
                sawCallOrBrace = true
                i = endIdent
                continue
            }
            return { kind: 'ambiguous', endOffset: afterDotWs.offset, sawCallOrBrace }
        }

        if (sawDynamic) {
            return {
                kind: dynamicCount === 1 ? 'dynamic' : 'ambiguous',
                endOffset: lastDynamicEndOffset,
                sawCallOrBrace: dynamicSawCallOrBrace
            }
        }
        return { kind: 'no_match' }
    }

    // Fail closed when a receiver chain exceeds the bounded suffix depth cap
    return { kind: 'ambiguous', endOffset: i, sawCallOrBrace: true }
}

const VALUE_PRODUCING_CONTROL_KEYWORDS: ReadonlySet<string> = new Set([
    'if',
    'elseif',
    'while',
    'switch',
    'case'
])

export function skipForwardWsAndContinuations (text: string, startOffset: number): number {
    return skipHorizontalWhitespaceAndContinuations(text, startOffset).offset
}

function skipBalancedGroupForward (text: string, openPos: number): number {
    const len = text.length
    const openCh = text[openPos]
    const closeCh = openCh === '(' ? ')' : (openCh === '{' ? '}' : ']')
    let depth = 1
    let cur = openPos + 1
    while (cur < len && depth > 0) {
        const ch = text[cur]
        if (ch === '"') {
            cur += 1
            while (cur < len) {
                if (text[cur] === '"') {
                    if (text[cur + 1] === '"') {
                        cur += 2
                        continue
                    }
                    cur += 1
                    break
                }
                if (text[cur] === '\n') {
                    return -1
                }
                cur += 1
            }
            continue
        }
        if (ch === '\'') {
            const prev = cur > 0 ? text[cur - 1] : ''
            const isTranspose = /[A-Za-z0-9_)\]}."']/.test(prev)
            if (!isTranspose) {
                cur += 1
                while (cur < len) {
                    if (text[cur] === '\'') {
                        if (text[cur + 1] === '\'') {
                            cur += 2
                            continue
                        }
                        cur += 1
                        break
                    }
                    if (text[cur] === '\n') {
                        return -1
                    }
                    cur += 1
                }
                continue
            }
        }
        if (ch === '%') {
            const lineStart = text.lastIndexOf('\n', cur - 1) + 1
            const blockMarker = getBlockCommentMarkerOnLine(text, lineStart)
            if (blockMarker?.kind === 'open') {
                cur = skipBlockCommentFromLineStart(text, lineStart)
                continue
            }
            const nl = text.indexOf('\n', cur)
            cur = nl < 0 ? len : nl + 1
            continue
        }
        if (text.startsWith('...', cur)) {
            const skip = skipHorizontalWhitespaceAndContinuations(text, cur)
            if (skip.unterminatedContinuation || skip.offset <= cur) {
                return -1
            }
            cur = skip.offset
            continue
        }
        if (ch === openCh) {
            depth += 1
        } else if (ch === closeCh) {
            depth -= 1
        }
        cur += 1
    }
    return depth === 0 ? cur : -1
}

/**
 * Returns `true` iff `exprEndOffset` is an unconditional dynamic-field LHS assignment
 * (`obj.(expr) = rhs`, `obj.(expr)(...) = rhs`, or `obj.(expr){...} = rhs`), ignoring
 * spaces, tabs, `...` line continuations, and `%{ ... %}` block comments.
 *
 * Intentionally excludes `.prop = rhs` after `.(expr)` / `.(expr)()` because a
 * value-returning static method returning a handle object CAN be invoked via `Cls.(m)().prop = 1`.
 */
export function isDirectDynamicLhsAssignment (sourceIndex: SourceIndex, exprEndOffset: number): boolean {
    const text = sourceIndex.text
    const len = text.length
    let cur = skipForwardWsAndContinuations(text, exprEndOffset)
    if (cur >= len) {
        return false
    }
    if (text[cur] === '=' && text[cur + 1] !== '=') {
        return true
    }
    let sawIndex = false
    for (let steps = 0; steps < 8 && cur < len; steps++) {
        const c = text[cur]
        if (c === '(' || c === '{') {
            const afterGroup = skipBalancedGroupForward(text, cur)
            if (afterGroup < 0) {
                return false
            }
            sawIndex = true
            cur = skipForwardWsAndContinuations(text, afterGroup)
            continue
        }
        break
    }
    return sawIndex && cur < len && text[cur] === '=' && text[cur + 1] !== '='
}

function lineEndsWithContinuation (lineText: string): boolean {
    let i = 0
    const len = lineText.length
    while (i < len) {
        const ch = lineText[i]
        if (ch === '%') {
            return false
        }
        if (lineText.startsWith('...', i)) {
            return true
        }
        if (ch === '"') {
            i += 1
            while (i < len) {
                if (lineText[i] === '"') {
                    if (lineText[i + 1] === '"') {
                        i += 2
                        continue
                    }
                    i += 1
                    break
                }
                i += 1
            }
            continue
        }
        if (ch === '\'') {
            const prev = i > 0 ? lineText[i - 1] : ''
            const isTranspose = /[A-Za-z0-9_)\]}."']/.test(prev)
            if (!isTranspose) {
                i += 1
                while (i < len) {
                    if (lineText[i] === '\'') {
                        if (lineText[i + 1] === '\'') {
                            i += 2
                            continue
                        }
                        i += 1
                        break
                    }
                    i += 1
                }
                continue
            }
        }
        i += 1
    }
    return false
}

/**
 * Returns `true` iff the dynamic expression `[exprStartOffset, exprEndOffset]` is strictly in a
 * value-producing MATLAB context (where `nargout >= 1` is required by the MATLAB runtime, so a
 * zero-output static method unconditionally throws `MATLAB:TooManyOutputs`).
 *
 * Carefully preserves fail-closed (`false`) for standalone void calls (`v.(m)(...)`), inline
 * comma-separated statements (`if cond, v.(m); end`), and anonymous-function bodies
 * (`onCleanup(@() v.(m)())`).
 */
export function isProvablyValueProducingExpression (
    sourceIndex: SourceIndex,
    exprStartOffset: number,
    exprEndOffset: number
): boolean {
    const text = sourceIndex.text
    const len = text.length

    // 1. Forward check: followed immediately by `.field`, `{...}` brace indexing, `:` colon,
    //    transpose `'`, binary value operator, or indexed LHS/chained access
    let forwardCur = skipForwardWsAndContinuations(text, exprEndOffset)
    if (forwardCur < len) {
        const nextCh = text[forwardCur]
        if ((nextCh === '.' && !text.startsWith('...', forwardCur)) || nextCh === '{' || nextCh === ':') {
            return true
        }
        if (
            nextCh === '\'' ||
            nextCh === '+' || nextCh === '-' || nextCh === '*' || nextCh === '/' || nextCh === '\\' || nextCh === '^' ||
            nextCh === '<' || nextCh === '>' || nextCh === '&' || nextCh === '|' ||
            text.startsWith('==', forwardCur) || text.startsWith('~=', forwardCur)
        ) {
            return true
        }
        // Check indexed LHS writes or chained access after indexing: `s.(k)(1) = val`, `s.(k)(1).prop`, `s.(k)(1):10`
        if (nextCh === '(') {
            let sawIndex = false
            for (let steps = 0; steps < 8 && forwardCur < len; steps++) {
                const c = text[forwardCur]
                if (c === '(' || c === '{') {
                    const afterGroup = skipBalancedGroupForward(text, forwardCur)
                    if (afterGroup < 0) {
                        break
                    }
                    sawIndex = true
                    forwardCur = skipForwardWsAndContinuations(text, afterGroup)
                    continue
                }
                break
            }
            if (sawIndex && forwardCur < len) {
                const afterIndexCh = text[forwardCur]
                if (
                    (afterIndexCh === '=' && text[forwardCur + 1] !== '=') ||
                    (afterIndexCh === '.' && !text.startsWith('...', forwardCur)) ||
                    afterIndexCh === ':' ||
                    afterIndexCh === '\'' ||
                    afterIndexCh === '+' || afterIndexCh === '-' || afterIndexCh === '*' || afterIndexCh === '/' ||
                    afterIndexCh === '\\' || afterIndexCh === '^' || afterIndexCh === '<' || afterIndexCh === '>' ||
                    afterIndexCh === '&' || afterIndexCh === '|' ||
                    text.startsWith('==', forwardCur) || text.startsWith('~=', forwardCur)
                ) {
                    return true
                }
            }
        }
    }

    // 2. Find start of the logical statement by walking back across `...` continuation lines
    //    (including blank lines, `%` comment lines, and balanced `%{ ... %}` block comments!)
    let startLine = sourceIndex.offsetToPosition(exprStartOffset).line
    while (startLine > 0) {
        let probeLine = startLine - 1
        let blockCommentDepth = 0
        while (probeLine > 0) {
            const pStart = sourceIndex.lineStartOffset(probeLine)
            const marker = getBlockCommentMarkerOnLine(text, pStart)
            if (marker?.kind === 'close') {
                blockCommentDepth += 1
                probeLine -= 1
                continue
            }
            if (marker?.kind === 'open') {
                if (blockCommentDepth > 0) {
                    blockCommentDepth -= 1
                }
                probeLine -= 1
                continue
            }
            if (blockCommentDepth > 0) {
                probeLine -= 1
                continue
            }
            const pTrimmed = sourceIndex.lineText(probeLine).trim()
            if (pTrimmed.length === 0 || pTrimmed.startsWith('%')) {
                probeLine -= 1
                continue
            }
            break
        }
        if (blockCommentDepth > 0) {
            break
        }
        if (!lineEndsWithContinuation(sourceIndex.lineText(probeLine))) {
            break
        }
        startLine = probeLine
    }

    // 3. Scan forward from logical statement start to `exprStartOffset` tracking delimiters & `@(...)` lambdas.
    //    Grouping parentheses `(...)` (not preceded by a callable/indexable token) propagate `hasActiveLambda`
    //    so `onCleanup(@() (obj.(m)()))` stays fail-closed!
    const openStack: Array<{ ch: '(' | '[' | '{', hasActiveLambda: boolean }> = []
    let topLevelHasActiveLambda = false
    let lastTokenIsValueOp = false
    let prevTokenCanStartCall = false
    let i = sourceIndex.lineStartOffset(startLine)

    while (i < exprStartOffset) {
        const ch = text[i]
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
            i += 1
            continue
        }
        if (ch === '%') {
            const lineStart = text.lastIndexOf('\n', i - 1) + 1
            const marker = getBlockCommentMarkerOnLine(text, lineStart)
            if (marker?.kind === 'open') {
                i = Math.min(skipBlockCommentFromLineStart(text, lineStart), exprStartOffset)
                continue
            }
            const nl = text.indexOf('\n', i)
            i = nl < 0 ? exprStartOffset : Math.min(nl + 1, exprStartOffset)
            continue
        }
        if (text.startsWith('...', i)) {
            const skip = skipHorizontalWhitespaceAndContinuations(text, i)
            i = skip.offset <= i ? exprStartOffset : Math.min(skip.offset, exprStartOffset)
            continue
        }
        if (ch === '"') {
            i += 1
            while (i < exprStartOffset) {
                if (text[i] === '"') {
                    if (text[i + 1] === '"') {
                        i += 2
                        continue
                    }
                    i += 1
                    break
                }
                i += 1
            }
            lastTokenIsValueOp = false
            prevTokenCanStartCall = false
            continue
        }
        if (ch === '\'') {
            const prev = i > 0 ? text[i - 1] : ''
            const isTranspose = /[A-Za-z0-9_)\]}."']/.test(prev)
            if (!isTranspose) {
                i += 1
                while (i < exprStartOffset) {
                    if (text[i] === '\'') {
                        if (text[i + 1] === '\'') {
                            i += 2
                            continue
                        }
                        i += 1
                        break
                    }
                    i += 1
                }
                lastTokenIsValueOp = false
                prevTokenCanStartCall = false
                continue
            }
            i += 1
            lastTokenIsValueOp = false
            prevTokenCanStartCall = true
            continue
        }
        if (ch === '@') {
            const afterAt = skipForwardWsAndContinuations(text, i + 1)
            if (afterAt < exprStartOffset && text[afterAt] === '(') {
                // Skip anonymous function parameter list `@(...)` and mark current frame as inside a lambda body
                let depth = 1
                let cur = afterAt + 1
                while (cur < exprStartOffset && depth > 0) {
                    if (text[cur] === '(') {
                        depth += 1
                    } else if (text[cur] === ')') {
                        depth -= 1
                    }
                    cur += 1
                }
                if (depth === 0) {
                    if (openStack.length > 0) {
                        openStack[openStack.length - 1].hasActiveLambda = true
                    } else {
                        topLevelHasActiveLambda = true
                    }
                    lastTokenIsValueOp = false
                    prevTokenCanStartCall = false
                    i = cur
                    continue
                }
            }
            i += 1
            lastTokenIsValueOp = false
            prevTokenCanStartCall = false
            continue
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            const enclosingHasLambda = openStack.length > 0
                ? openStack[openStack.length - 1].hasActiveLambda
                : topLevelHasActiveLambda
            // Grouping parentheses `(...)` propagate enclosing lambda void context ONLY when not
            // already in a value-demanding operator context (e.g. `@() (1 + (obj.(m)()))` demands a value)
            const propagateLambda = ch === '(' && !prevTokenCanStartCall && !lastTokenIsValueOp && enclosingHasLambda
            openStack.push({ ch, hasActiveLambda: propagateLambda })
            lastTokenIsValueOp = false
            prevTokenCanStartCall = false
            i += 1
            continue
        }
        if (ch === ')' || ch === ']' || ch === '}') {
            if (openStack.length > 0) {
                openStack.pop()
            }
            lastTokenIsValueOp = false
            prevTokenCanStartCall = true
            i += 1
            continue
        }
        if (ch === ',' || ch === ';') {
            if (openStack.length === 0) {
                topLevelHasActiveLambda = false
            } else {
                openStack[openStack.length - 1].hasActiveLambda = false
            }
            lastTokenIsValueOp = false
            prevTokenCanStartCall = false
            i += 1
            continue
        }
        if (
            ch === '=' || ch === '~' || ch === '+' || ch === '-' || ch === '*' || ch === '/' ||
            ch === '\\' || ch === '^' || ch === '&' || ch === '|' || ch === '<' || ch === '>' || ch === ':'
        ) {
            lastTokenIsValueOp = true
            prevTokenCanStartCall = false
            i += 1
            continue
        }
        // Identifiers / numbers / keywords
        if (/[A-Za-z0-9_.]/.test(ch)) {
            const tokStart = i
            while (i < exprStartOffset && /[A-Za-z0-9_.]/.test(text[i])) {
                i += 1
            }
            const tok = text.slice(tokStart, i)
            if (VALUE_PRODUCING_CONTROL_KEYWORDS.has(tok)) {
                lastTokenIsValueOp = true
                prevTokenCanStartCall = false
            } else {
                lastTokenIsValueOp = false
                prevTokenCanStartCall = true
            }
            continue
        }
        prevTokenCanStartCall = false
        i += 1
    }

    if (openStack.length > 0) {
        return !openStack[openStack.length - 1].hasActiveLambda || lastTokenIsValueOp
    }
    return lastTokenIsValueOp
}
