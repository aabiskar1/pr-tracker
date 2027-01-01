export type QueryError = {
    status: 'invalid-query';
    reason: 'missing-pr' | 'issue';
    message: string;
};

// Check only the target type. GitHub decides whether the rest of the search is valid.
export function validateCustomQuery(query: string): QueryError | undefined {
    // Keep a placeholder so adjacent text cannot become a standalone qualifier.
    const unquoted = query.replace(/\\["\\]/g, '_').replace(/"[^"]*"?/g, '_');
    const tokens = unquoted.match(/[()]|[^\s()]+/g) ?? [];
    let hasPR = false;
    let negativeDepth = 0;
    let negate = false;
    for (const token of tokens) {
        if (token === '(') {
            if (negate || negativeDepth) negativeDepth++;
        } else if (token === ')') {
            if (negativeDepth) negativeDepth--;
        } else if (token === 'NOT' || token === '-') {
            negate = true;
            continue;
        } else if (!negativeDepth && !negate) {
            if (/^(is|type):issue$/i.test(token))
                return {
                    status: 'invalid-query',
                    reason: 'issue',
                    message:
                        'PR Tracker only supports pull requests. Use is:pr instead.',
                };
            if (/^(is|type):pr$/i.test(token)) hasPR = true;
        }
        negate = false;
    }
    if (!hasPR)
        return {
            status: 'invalid-query',
            reason: 'missing-pr',
            message: 'Include is:pr or type:pr to search for pull requests.',
        };
}
