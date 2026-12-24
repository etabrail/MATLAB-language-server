// Copyright 2022 - 2025 The MathWorks, Inc.

import { Position, Range } from 'vscode-languageserver'

/**
 * Determines whether two positions are equivalent.
 *
 * @param a The first position
 * @param b The second position
 * @returns true if position A and position B represent the same position
 */
export function arePositionsEqual (a: Position, b: Position): boolean {
    return a.line === b.line && a.character === b.character
}

/**
 * Determines whether a position is less than another position.
 *
 * @param a The first position
 * @param b The second position
 * @returns true if position A is before position B
 */
export function isPositionLessThan (a: Position, b: Position): boolean {
    return comparePositions(a, b) < 0
}

/**
 * Determines whether a position is less than or equal to another position.
 *
 * @param a The first position
 * @param b The second position
 * @returns true if position A is before position B, or the same position
 */
export function isPositionLessThanOrEqualTo (a: Position, b: Position): boolean {
    return comparePositions(a, b) <= 0
}

/**
 * Determines whether a position is greater than another position.
 *
 * @param a The first position
 * @param b The second position
 * @returns True if position A is after position B
 */
export function isPositionGreaterThan (a: Position, b: Position): boolean {
    return comparePositions(a, b) > 0
}

/**
 * Determines whether a position is greater than or equal to another position.
 *
 * @param a The first position
 * @param b The second position
 * @returns True if position A is after position B, or the same position
 */
export function isPositionGreaterThanOrEqualTo (a: Position, b: Position): boolean {
    return comparePositions(a, b) >= 0
}

/**
 * Determines whether a position is within a given range.
 *
 * @param position The position
 * @param range The range
 * @returns True if the position is within the given range; false otherwise
 */
export function isPositionWithinRange (position: Position, range: Range): boolean {
    return isPositionGreaterThanOrEqualTo(position, range.start) && isPositionLessThanOrEqualTo(position, range.end)
}

function comparePositions (a: Position, b: Position): number {
    if (a.line !== b.line) {
        return a.line - b.line
    }
    if (a.character === b.character) {
        return 0
    }
    return a.character - b.character
}
