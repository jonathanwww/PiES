import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { deriveSolveStatus } = require('../theia-extension/lib/browser/pies-solve-status.js');

const document = { uri: 'file:///status.pies', version: 7 };
function analysis(overrides = {}) {
    return {
        ...document, diagnostics: [], variables: [], parameters: [], functions: [], equations: [],
        structural: { equations: 2, unknowns: 2, matched: 2, status: 'structurally_square' },
        timing: { totalMs: 1, parseMs: 1, cachedStatements: 1, statements: 2 }, ...overrides
    };
}
function input(overrides = {}) {
    return { document, analysis: analysis(), analysisCurrent: true, checking: false, method: 'least_squares', ...overrides };
}
function solve(success, overrides = {}) {
    return { ...document, success, columns: ['x'], rows: [{ x: 2 }], message: success ? 'Feasibility verified; uniqueness is not guaranteed.' : 'Residual exceeds tolerance.', residualNorm: success ? 0 : 1, elapsedMs: 20, ...overrides };
}
const latest = (success, overrides = {}) => ({ result: solve(success, overrides), configurationMatches: true });
const diagnostic = (severity, message) => ({ severity, message, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } } });

test('a current square system is green and ready without claiming a solution', () => {
    const status = deriveSolveStatus(input());
    assert.equal(status.kind, 'ready');
    assert.equal(status.tone, 'success');
    assert.equal(status.canSolve, true);
    assert.equal(status.equations, 2);
    assert.equal(status.unknowns, 2);
    assert.match(status.detail, /verify numerical feasibility/);
    assert.match(status.detail, /does not prove uniqueness/);
});

test('checking and invalidated or mismatched analysis disable Solve and cannot reuse a success badge', () => {
    for (const change of [
        { checking: true },
        { analysisCurrent: false },
        { analysis: undefined },
        { analysis: analysis({ version: 6 }) },
        { analysis: analysis({ uri: 'file:///other.pies' }) }
    ]) {
        const status = deriveSolveStatus(input({ latestSolve: latest(true), ...change }));
        assert.equal(status.kind, 'checking');
        assert.equal(status.tone, 'warning');
        assert.equal(status.canSolve, false);
        if (!change.checking) { assert.equal(status.equations, undefined, 'Old analysis counts must not describe the new document'); }
    }
});

test('syntax, validation, and current analysis transport failures are red and block solving', () => {
    const invalid = analysis({ diagnostics: [diagnostic('error', 'Complete both sides.'), diagnostic('error', 'Invalid bounds.'), diagnostic('warning', 'Unit mismatch.')] });
    const status = deriveSolveStatus(input({ analysis: invalid, latestSolve: latest(false) }));
    assert.equal(status.kind, 'invalid');
    assert.equal(status.tone, 'error');
    assert.equal(status.canSolve, false, 'A previous failed solve must not enable retry with current invalid equations');
    assert.equal(status.errors, 2);
    assert.equal(status.warnings, 1);
    assert.match(status.detail, /Complete both sides/);
    assert.match(status.detail, /1 more error/);
    const transport = deriveSolveStatus(input({ analysisCurrent: false, analysisError: 'Analysis worker stopped.' }));
    assert.equal(transport.kind, 'invalid');
    assert.equal(transport.tone, 'error');
    assert.equal(transport.canSolve, false);
    assert.equal(transport.detail, 'Analysis worker stopped.');
});

test('empty worksheets and parameters-only worksheets cannot solve', () => {
    assert.equal(deriveSolveStatus(input({ document: undefined })).kind, 'no-document');
    const empty = deriveSolveStatus(input({ analysis: analysis({ structural: { equations: 0, unknowns: 0, matched: 0, status: 'structurally_square' } }) }));
    assert.equal(empty.kind, 'empty');
    assert.equal(empty.canSolve, false);
});

test('all Python operations block another solve even if equations are valid', () => {
    for (const busy of ['solve', 'namespace', 'script']) {
        const status = deriveSolveStatus(input({ busy, latestSolve: latest(true) }));
        assert.equal(status.kind, 'busy');
        assert.equal(status.tone, 'warning');
        assert.equal(status.canSolve, false);
    }
});

test('least squares can attempt non-square and structurally singular systems with amber warnings', () => {
    for (const structural of [
        { equations: 1, unknowns: 2, matched: 1, status: 'underdetermined' },
        { equations: 3, unknowns: 2, matched: 2, status: 'overdetermined' },
        { equations: 2, unknowns: 2, matched: 1, status: 'structurally_singular' }
    ]) {
        const status = deriveSolveStatus(input({ analysis: analysis({ structural }) }));
        assert.equal(status.kind, 'warning');
        assert.equal(status.tone, 'warning');
        assert.equal(status.canSolve, true);
        assert.doesNotMatch(status.detail, /impossible|cannot solve/i);
    }
});

test('inequalities use their own readiness warning and never masquerade as deficient equality matching', () => {
    const constrained = analysis({ structural: { equations: 2, unknowns: 1, matched: 0, status: 'constraints_present' }, diagnostics: [diagnostic('information', 'Hinge residuals check feasibility.')] });
    const leastSquares = deriveSolveStatus(input({ analysis: constrained }));
    assert.equal(leastSquares.label, 'Ready with constraints');
    assert.equal(leastSquares.canSolve, true);
    assert.equal(leastSquares.tone, 'warning');
    const newton = deriveSolveStatus(input({ analysis: constrained, method: 'newton' }));
    assert.equal(newton.kind, 'method-error');
    assert.equal(newton.tone, 'error');
    assert.equal(newton.canSolve, false);
    assert.match(newton.detail, /Newton supports equality equations only/);
});

test('Newton rejects count mismatches but permits constant checks and square rank warnings', () => {
    for (const equations of [1, 3]) {
        const status = deriveSolveStatus(input({ method: 'newton', analysis: analysis({ structural: { equations, unknowns: 2, matched: Math.min(equations, 2), status: equations === 1 ? 'underdetermined' : 'overdetermined' } }) }));
        assert.equal(status.kind, 'method-error');
        assert.equal(status.canSolve, false);
    }
    const constants = deriveSolveStatus(input({ method: 'newton', analysis: analysis({ structural: { equations: 1, unknowns: 0, matched: 0, status: 'overdetermined' } }) }));
    assert.equal(constants.canSolve, true, 'The backend checks constant residuals without entering Newton');
    assert.equal(constants.label, 'Constant equations');
    const singular = deriveSolveStatus(input({ method: 'newton', analysis: analysis({ structural: { equations: 2, unknowns: 2, matched: 1, status: 'structurally_singular' } }) }));
    assert.equal(singular.canSolve, true);
    assert.equal(singular.tone, 'warning');
});

test('current failed solves are red but retry remains enabled, including transport errors', () => {
    const status = deriveSolveStatus(input({ latestSolve: latest(false) }));
    assert.equal(status.kind, 'failed');
    assert.equal(status.tone, 'error');
    assert.equal(status.canSolve, true);
    assert.equal(status.buttonLabel, 'Retry solve');
    assert.equal(status.detail, 'Residual exceeds tolerance.');
    const transport = deriveSolveStatus(input({ latestSolve: latest(true), solveError: 'Python worker stopped.' }));
    assert.equal(transport.kind, 'failed', 'A newer transport failure supersedes older successful history');
    assert.equal(transport.canSolve, true);
    assert.equal(transport.detail, 'Python worker stopped.');
});

test('success or failure from stale settings, another document, or an old version does not color current readiness', () => {
    for (const success of [true, false]) {
        for (const previous of [
            { ...latest(success), configurationMatches: false },
            latest(success, { version: 6 }),
            latest(success, { uri: 'file:///other.pies' })
        ]) {
            const status = deriveSolveStatus(input({ latestSolve: previous }));
            assert.equal(status.kind, 'ready');
            assert.equal(status.buttonLabel, 'Solve system');
        }
    }
    assert.equal(deriveSolveStatus(input({ latestSolve: latest(true, { rows: [] }) })).kind, 'ready', 'An empty script-created dataset is not a solved system');
});

test('a current successful result says solved while current unit warnings remain visible', () => {
    const solved = deriveSolveStatus(input({ latestSolve: latest(true) }));
    assert.equal(solved.kind, 'solved');
    assert.equal(solved.tone, 'success');
    assert.equal(solved.buttonLabel, 'Solve again');
    const warned = deriveSolveStatus(input({ latestSolve: latest(true), analysis: analysis({ diagnostics: [diagnostic('warning', 'Equation sides have incompatible dimensions.')] }) }));
    assert.equal(warned.kind, 'solved');
    assert.equal(warned.tone, 'warning');
    assert.equal(warned.canSolve, true);
    assert.match(warned.detail, /incompatible dimensions/);
});
