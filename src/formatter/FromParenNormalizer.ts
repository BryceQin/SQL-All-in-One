/**
 * Removes redundant grouping parentheses around JOIN trees in FROM clauses.
 *
 * node-sql-parser (5.4.x) cannot parse a parenthesized JOIN group that is
 * itself the left operand of another JOIN, e.g.
 *
 *     FROM ((a JOIN b ON ...) JOIN c ON ...)
 *
 * which is how many BI tools emit left-deep join chains. Because JOIN is
 * left-associative, the grouping parentheses around the left operand are
 * semantically redundant:
 *
 *     ((a JOIN b ON ...) JOIN c ON ...)  ==  a JOIN b ON ... JOIN c ON ...
 *
 * This module rewrites the input so such statements become parseable. It is
 * intentionally conservative: a pair of parentheses is only dropped when
 *   - it sits in "left position" (preceded by FROM, "(" or ",");
 *   - its content is a JOIN tree (has a top-level JOIN) rather than a
 *     SELECT/WITH derived table;
 *   - it is followed by a JOIN keyword, a comma, ")", a statement terminator,
 *     an end-of-FROM clause keyword, or end of input.
 * Right-operand groupings such as `a JOIN (b JOIN c ON ...)` are preserved,
 * since dropping them would change the join association.
 */

interface Token {
    /** Raw token text. Punctuation tokens are a single character. */
    v: string;
    /** Absolute index of the token start in the source string. */
    i: number;
}

const JOIN_KEYWORDS = new Set(["JOIN", "STRAIGHT_JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "CROSS", "FULL", "NATURAL"]);

// Keywords that can follow a FROM-clause table expression. Used as the
// "safe terminator" set when deciding whether the closing paren ends a
// removable join group.
const END_OF_FROM_KEYWORDS = new Set([
    "WHERE",
    "GROUP",
    "HAVING",
    "ORDER",
    "LIMIT",
    "UNION",
    "EXCEPT",
    "INTERSECT",
    "MINUS",
    "ON",
    "USING",
    "WINDOW",
    "QUALIFY",
    "SORT",
    "CLUSTER",
    "DISTRIBUTE",
    "LATERAL",
]);

function tokenize(sql: string): Token[] {
    const tokens: Token[] = [];
    const len = sql.length;
    let i = 0;

    while (i < len) {
        const ch = sql[i];
        const next = i + 1 < len ? sql[i + 1] : "";

        // Quoted strings / identifiers: skip wholesale so that parentheses,
        // commas and JOIN keywords inside them are never tokenized.
        if (ch === "'" || ch === '"' || ch === "`") {
            const quote = ch;
            i++;
            while (i < len) {
                if (sql[i] === "\\" && quote !== "`") {
                    i += 2;
                    continue;
                }
                if (sql[i] === quote) {
                    if (sql[i + 1] === quote) {
                        i += 2;
                        continue;
                    }
                    i++;
                    break;
                }
                i++;
            }
            continue;
        }

        if (ch === "-" && next === "-") {
            i += 2;
            while (i < len && sql[i] !== "\n") i++;
            continue;
        }

        if (ch === "/" && next === "*") {
            i += 2;
            while (i < len && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
            i += 2;
            continue;
        }

        if (/\s/.test(ch)) {
            i++;
            continue;
        }

        if (ch === "(" || ch === ")" || ch === "," || ch === ";") {
            tokens.push({ v: ch, i });
            i++;
            continue;
        }

        const start = i;
        while (
            i < len &&
            !/\s/.test(sql[i]) &&
            sql[i] !== "(" &&
            sql[i] !== ")" &&
            sql[i] !== "," &&
            sql[i] !== ";" &&
            sql[i] !== "'" &&
            sql[i] !== '"' &&
            sql[i] !== "`"
        ) {
            i++;
        }
        tokens.push({ v: sql.slice(start, i), i });
    }

    return tokens;
}

/** True when the "(" at `openIdx` is in left-operand position. */
function isLeftPosition(tokens: Token[], openIdx: number): boolean {
    const prev = tokens[openIdx - 1];
    if (!prev) return true;
    if (prev.v === "(" || prev.v === ",") return true;
    return prev.v.toUpperCase() === "FROM";
}

/** True when the content starts with a SELECT/WITH derived table. */
function startsWithSubquery(tokens: Token[], openIdx: number): boolean {
    const first = tokens[openIdx + 1];
    if (!first) return false;
    const word = first.v.toUpperCase();
    return word === "SELECT" || word === "WITH";
}

/** True when the group has a JOIN keyword at its own nesting level. */
function hasTopLevelJoin(tokens: Token[], openIdx: number, closeIdx: number): boolean {
    let depth = 0;
    for (let k = openIdx + 1; k < closeIdx; k++) {
        const v = tokens[k].v;
        if (v === "(") {
            depth++;
            continue;
        }
        if (v === ")") {
            depth--;
            continue;
        }
        if (depth === 0) {
            const word = v.toUpperCase();
            if (word === "JOIN" || word === "STRAIGHT_JOIN") return true;
        }
    }
    return false;
}

/** True when the token following the group may safely follow a join tree. */
function isSafeFollower(tokens: Token[], closeIdx: number): boolean {
    const next = tokens[closeIdx + 1];
    if (!next) return true;
    if (next.v === ")" || next.v === "," || next.v === ";") return true;
    const word = next.v.toUpperCase();
    return JOIN_KEYWORDS.has(word) || END_OF_FROM_KEYWORDS.has(word);
}

/**
 * Rewrites `sql`, dropping one redundant pair of join-group parentheses per
 * pass until no more removable pairs remain. Returns the input unchanged when
 * there is nothing to remove.
 */
export function removeRedundantFromParens(sql: string): string {
    let result = sql;

    for (;;) {
        const tokens = tokenize(result);
        const stack: number[] = [];
        const pairs: [number, number][] = [];

        for (let k = 0; k < tokens.length; k++) {
            if (tokens[k].v === "(") {
                stack.push(k);
            } else if (tokens[k].v === ")") {
                const open = stack.pop();
                if (open !== undefined) {
                    pairs.push([open, k]);
                }
            }
        }

        if (pairs.length === 0) break;

        // Process innermost groups first (largest open index).
        pairs.sort((a, b) => b[0] - a[0]);

        let removed = false;
        for (const [openIdx, closeIdx] of pairs) {
            if (!isLeftPosition(tokens, openIdx)) continue;
            if (startsWithSubquery(tokens, openIdx)) continue;
            if (!hasTopLevelJoin(tokens, openIdx, closeIdx)) continue;
            if (!isSafeFollower(tokens, closeIdx)) continue;

            const openPos = tokens[openIdx].i;
            const closePos = tokens[closeIdx].i;
            result = result.slice(0, openPos) + result.slice(openPos + 1, closePos) + result.slice(closePos + 1);
            removed = true;
            break;
        }

        if (!removed) break;
    }

    return result;
}
