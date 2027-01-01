import { expect, it } from 'vitest';
import { validateCustomQuery } from '../../src/utils/customQuery';

it.each([
    'is:pr',
    'type:pr',
    'IS:PR',
    'is:pr abcd',
    'abcd is:pr',
    'is:pr is:open',
    'is:pr is:merged',
    'is:pr is:closed',
    'is:pr author:@me',
    'is:pr review-requested:@me',
    'is:pr reviewed-by:@me',
    'is:pr repo:aabiskar1/pr-tracker',
    'repo:aabiskar1/pr-tracker type:pr',
    'is:pr org:github',
    'is:pr draft:false',
    'is:pr "fix authentication"',
    'is:pr -is:issue',
    'is:pr -author:dependabot[bot]',
    '   org:github   TyPe:Pr\t',
    '(is:pr AND (label:bug OR label:fix))',
    '(type:pr) OR (is:pr)',
    '"is:issue" is:pr',
    'is:pr "say \\"is:issue\\""',
    'is:pr -(is:issue OR label:bug)',
])('accepts %s', (query) => expect(validateCustomQuery(query)).toBeUndefined());

it.each([
    '',
    '   ',
    'abcd',
    'repo:aabiskar1/pr-tracker',
    'author:@me',
    'is:open',
    '-is:pr',
    '-type:pr',
    '"is:pr"',
    '"something is:pr"',
    'is:project',
    'is:prsomething',
    'somethingis:pr',
    'label:"is:pr"',
    '"unclosed is:pr',
    '"escaped \\" is:pr \\" quote"',
    'label:is:pr',
    'is:pr,issue',
    '-(is:pr)',
    'NOT (type:pr)',
    '"a"is:pr',
    'is:pr"b"',
])('requires a standalone positive qualifier in %s', (query) =>
    expect(validateCustomQuery(query)).toMatchObject({
        status: 'invalid-query',
        reason: 'missing-pr',
    })
);

it.each([
    'is:issue',
    'type:issue',
    'is:pr is:issue',
    'type:pr type:issue',
    '(IS:ISSUE OR type:pr)',
])('explains incompatible issues in %s', (query) =>
    expect(validateCustomQuery(query)).toMatchObject({
        status: 'invalid-query',
        reason: 'issue',
    })
);
