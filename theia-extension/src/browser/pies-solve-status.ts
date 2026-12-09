import type { Analysis, SolveResult } from '../common/pies-protocol';

/** A small snapshot of state: deriving status never reads equation source text. */
export interface SolveStatusInput {
    document?: { uri: string; version: number };
    analysis?: Analysis;
    analysisCurrent: boolean;
    checking: boolean;
    busy?: 'solve' | 'namespace' | 'script' | 'project';
    method?: 'least_squares' | 'newton';
    /** Latest solve for this worksheet, independent of the selected history entry. */
    latestSolve?: { result: SolveResult; configurationMatches: boolean };
    /** Only errors scoped to the current worksheet/version/settings belong here. */
    analysisError?: string;
    solveError?: string;
}

export interface SolveStatus {
    kind:
        | 'no-document'
        | 'busy'
        | 'checking'
        | 'invalid'
        | 'empty'
        | 'method-error'
        | 'failed'
        | 'solved'
        | 'warning'
        | 'ready';
    /** Native theme semantic colors: neutral, green, amber, red respectively. */
    tone: 'neutral' | 'success' | 'warning' | 'error';
    label: string;
    detail: string;
    canSolve: boolean;
    /** Diagnostic counts and structural counts refer only to current analysis. */
    errors: number;
    warnings: number;
    equations?: number;
    unknowns?: number;
}

/**
 * Readiness is a validation decision, not a promise of a numerical solution.
 * In particular, least squares accepts non-square systems and inequalities;
 * Newton rejects inequalities and non-square systems containing unknowns.
 */
export function deriveSolveStatus(input: SolveStatusInput): SolveStatus {
    const current =
        input.analysisCurrent &&
        !!input.document &&
        !!input.analysis &&
        input.analysis.uri === input.document.uri &&
        input.analysis.version === input.document.version;
    const analysis = current ? input.analysis : undefined;
    let errors = 0;
    let warnings = 0;
    let firstError = '';
    let firstWarning = '';
    for (const diagnostic of analysis?.diagnostics || []) {
        if (diagnostic.severity === 'error') {
            errors++;
            firstError ||= diagnostic.message;
        }
        if (diagnostic.severity === 'warning') {
            warnings++;
            firstWarning ||= diagnostic.message;
        }
    }
    const counts = {
        errors,
        warnings,
        equations: analysis?.structural.equations,
        unknowns: analysis?.structural.unknowns,
    };
    const status = (
        kind: SolveStatus['kind'],
        tone: SolveStatus['tone'],
        label: string,
        detail: string,
        canSolve = false,
    ): SolveStatus => ({ kind, tone, label, detail, canSolve, ...counts });

    if (input.busy) {
        const label =
            input.busy === 'project'
                ? 'Updating project…'
                : input.busy === 'solve'
                  ? 'Solving…'
                  : input.busy === 'namespace'
                    ? 'Applying namespace…'
                    : 'Running script…';
        return status(
            'busy',
            'warning',
            label,
            'Wait for the current operation to finish, or stop it before solving again.',
        );
    }
    if (!input.document) {
        return status(
            'no-document',
            'neutral',
            'Open a worksheet',
            'Open a .pies or .pies-python worksheet to check and solve equations.',
        );
    }
    if (input.checking) {
        return status(
            'checking',
            'warning',
            'Checking equations…',
            'Wait for validation of the current worksheet before solving.',
        );
    }
    if (input.analysisError) {
        return status('invalid', 'error', 'Check failed', input.analysisError);
    }
    if (!analysis) {
        return status(
            'checking',
            'warning',
            'Checking equations…',
            'The current worksheet has not finished validation.',
        );
    }
    if (errors) {
        return status(
            'invalid',
            'error',
            `${errors.toLocaleString()} equation ${errors === 1 ? 'issue' : 'issues'}`,
            firstError +
                (errors > 1
                    ? ` (${errors - 1} more ${errors === 2 ? 'error' : 'errors'} in Problems.)`
                    : ''),
        );
    }
    const structure = analysis.structural;
    if (!structure.equations) {
        return status(
            'empty',
            'neutral',
            'No equations',
            'Add at least one equation before solving.',
        );
    }
    const constraints = structure.status === 'constraints_present';
    if (input.method === 'newton') {
        if (constraints) {
            return status(
                'method-error',
                'error',
                'Change solver',
                'Newton supports equality equations only. Choose least squares for <= or >= constraints.',
            );
        }
        // Constant-only systems are evaluated without entering the Newton solver.
        if (structure.unknowns > 0 && structure.equations !== structure.unknowns) {
            return status(
                'method-error',
                'error',
                'Change solver',
                'Newton requires equal numbers of equations and unknowns. Choose least squares or revise the system.',
            );
        }
    }
    if (input.solveError) {
        return status('failed', 'error', 'Last solve failed', input.solveError, true);
    }
    const latest = input.latestSolve;
    const result =
        latest?.configurationMatches &&
        latest.result.uri === input.document.uri &&
        latest.result.version === input.document.version
            ? latest.result
            : undefined;
    if (result && !result.success) {
        return status(
            'failed',
            'error',
            'Last solve failed',
            result.message || 'The solver did not verify a solution. Adjust settings or try again.',
            true,
        );
    }

    let warning = firstWarning;
    let warningLabel = 'Ready with warnings';
    if (constraints) {
        warningLabel = 'Ready with constraints';
        warning ||=
            'Solving checks inequality feasibility. Structural matching counts equality equations only; it does not establish a unique solution.';
    } else if (!structure.unknowns) {
        warningLabel = 'Constant equations';
        warning ||=
            'There are no unknowns to adjust. Solving checks whether the constant equations are satisfied.';
    } else if (structure.status === 'underdetermined') {
        warningLabel = 'Underdetermined';
        warning ||=
            'There are fewer equations than unknowns. Least squares can attempt a solution, which may not be unique.';
    } else if (structure.status === 'overdetermined') {
        warningLabel = 'Overdetermined';
        warning ||=
            'There are more equations than unknowns. Least squares can attempt a solution; equations may be redundant or inconsistent.';
    } else if (structure.status === 'structurally_singular') {
        warningLabel = 'Structural warning';
        warning ||=
            'The variable pattern lacks a complete matching. A numerical attempt may still succeed; feasibility and uniqueness are not established.';
    } else if (structure.status !== 'structurally_square') {
        warning ||=
            'Available checks pass, but numerical feasibility and uniqueness have not been established.';
    }
    if (result?.success && (result.rowCount ?? result.rows.length)) {
        return status(
            'solved',
            warning ? 'warning' : 'success',
            warning ? 'Solved with warnings' : 'Solved',
            [result.message || 'The last solve verified numerical feasibility.', warning]
                .filter(Boolean)
                .join('\n'),
            true,
        );
    }
    if (warning) {
        return status('warning', 'warning', warningLabel, warning, true);
    }
    return status(
        'ready',
        'success',
        'Ready to solve',
        'Current checks pass. Solve to verify numerical feasibility; structural matching does not prove uniqueness.',
        true,
    );
}
