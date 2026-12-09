import * as React from '@theia/core/shared/react';
import type { PiesModuleApi, Immutable } from '../module-sdk/api';
import { usePiesSnapshot } from '../module-sdk/react';
import type { ResultPage } from '../../common/pies-protocol';
import { Empty, format } from '../pies-components';

function VariablePicker({
    label,
    columns,
    value,
    onChange,
    allowIndex = false,
}: {
    label: string;
    columns: readonly string[];
    value: string;
    onChange: (value: string) => void;
    allowIndex?: boolean;
}): React.ReactElement {
    const [search, setSearch] = React.useState('');
    const choices = columns
        .filter((name) => name.toLowerCase().includes(search.toLowerCase()))
        .slice(0, 80);
    if (value && !choices.includes(value)) {
        choices.unshift(value);
    }
    return (
        <label className="pies-variable-picker">
            {label}
            <input
                aria-label={`Search ${label} variables`}
                placeholder="Filter variables…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
            />
            <select
                aria-label={label}
                value={value}
                onChange={(event) => onChange(event.target.value)}
            >
                {allowIndex && <option value="">Solution index</option>}
                {choices.map((name) => (
                    <option key={name} value={name}>
                        {name}
                    </option>
                ))}
            </select>
        </label>
    );
}

export function PlotPanel({ api }: { api: PiesModuleApi }): React.ReactElement {
    const results = usePiesSnapshot(api.results);
    const [xName, setXName] = React.useState('');
    const [yName, setYName] = React.useState('');
    const [page, setPage] = React.useState(0);
    const [loaded, setLoaded] = React.useState<{ key: string; value: Immutable<ResultPage> }>();
    const [error, setError] = React.useState('');
    const entry = results.current;
    const columns = entry?.result.columns || [];
    const y = columns.includes(yName) ? yName : columns[0];
    const x = columns.includes(xName) ? xName : '';
    const count = entry?.result.rowCount ?? entry?.result.rows.length ?? 0;
    const safePage = Math.min(page, Math.max(0, Math.ceil(count / 500) - 1));
    const queryKey = JSON.stringify([
        entry?.id,
        entry?.result.datasetId,
        results.revision,
        safePage,
        x,
        y,
        count,
    ]);
    React.useEffect(() => {
        setPage(0);
    }, [entry?.id]);
    React.useEffect(() => {
        let cancelled = false;
        setError('');
        if (entry?.result.datasetId && y) {
            void api.results
                .page(entry.result.datasetId, {
                    offset: safePage * 500,
                    limit: 500,
                    columns: [...new Set(x ? [x, y] : [y])],
                })
                .then((value) => {
                    if (!cancelled) {
                        setLoaded({ key: queryKey, value });
                    }
                })
                .catch((failure) => {
                    if (!cancelled) {
                        setError(failure instanceof Error ? failure.message : String(failure));
                    }
                });
        }
        return () => {
            cancelled = true;
        };
    }, [api, queryKey]);
    if (!entry || !count) {
        return (
            <Empty
                icon="graph-line"
                title="See the shape of your results."
                text="Solve a system with a parameter sweep to plot one variable against another."
            />
        );
    }
    const data = loaded?.key === queryKey ? loaded.value : undefined;
    const rows = data?.rows || (safePage === 0 ? entry.result.rows.slice(0, 500) : []);
    const outcomes = data?.rowOutcomes || (safePage === 0 ? entry.result.rowOutcomes : []) || [];
    const points = rows
        .map((row, index) => ({
            x: x ? (row[x] === '' ? NaN : Number(row[x])) : (data?.indices[index] ?? index) + 1,
            y: row[y] === '' ? NaN : Number(row[y]),
            index,
        }))
        .filter(
            (point) =>
                outcomes[point.index]?.status !== 'failed' &&
                Number.isFinite(point.x) &&
                Number.isFinite(point.y),
        );
    const extent = (values: number[]): [number, number] => {
        let min = Infinity;
        let max = -Infinity;
        for (const value of values) {
            min = Math.min(min, value);
            max = Math.max(max, value);
        }
        if (!Number.isFinite(min)) {
            return [0, 1];
        }
        return min === max
            ? [min - Math.max(Math.abs(min) * 0.05, 1), max + Math.max(Math.abs(max) * 0.05, 1)]
            : [min, max];
    };
    const [xmin, xmax] = extent(points.map((point) => point.x));
    const [ymin, ymax] = extent(points.map((point) => point.y));
    const sx = (value: number): number => 64 + ((value - xmin) / (xmax - xmin)) * 476;
    const sy = (value: number): number => 250 - ((value - ymin) / (ymax - ymin)) * 215;
    const path = points
        .map(
            (point, index) =>
                `${index ? 'L' : 'M'}${sx(point.x).toFixed(2)},${sy(point.y).toFixed(2)}`,
        )
        .join(' ');
    return (
        <>
            <p className="pies-note">
                Failed solver attempts are omitted. Imported or edited values may be unverified.
            </p>
            <div className="pies-section-heading">
                <div>
                    <h3>Plot explorer</h3>
                    <p>
                        {entry.name} · {points.length.toLocaleString()} numeric points on this page
                    </p>
                </div>
                {results.stale && <span className="pies-badge warning">Saved result</span>}
            </div>
            <div className="pies-plot-controls">
                <VariablePicker
                    label="Horizontal axis"
                    columns={columns}
                    value={x}
                    onChange={setXName}
                    allowIndex
                />
                <VariablePicker
                    label="Vertical axis"
                    columns={columns}
                    value={y}
                    onChange={setYName}
                />
            </div>
            <div className="pies-chart">
                <svg
                    viewBox="0 0 580 305"
                    role="img"
                    aria-label={`${y} plotted against ${x || 'solution index'}`}
                >
                    {Array.from({ length: 5 }, (_, index) => {
                        const value = ymin + ((ymax - ymin) * index) / 4;
                        return (
                            <g key={index}>
                                <line
                                    className="pies-grid-line"
                                    x1="64"
                                    x2="540"
                                    y1={sy(value)}
                                    y2={sy(value)}
                                />
                                <text x="55" y={sy(value) + 4} textAnchor="end">
                                    {format(value)}
                                </text>
                            </g>
                        );
                    })}
                    {Array.from({ length: 5 }, (_, index) => {
                        const value = xmin + ((xmax - xmin) * index) / 4;
                        return (
                            <text key={index} x={sx(value)} y="270" textAnchor="middle">
                                {format(value)}
                            </text>
                        );
                    })}
                    <text x="64" y="18" className="pies-axis-label">
                        {y}
                    </text>
                    <text x="302" y="294" textAnchor="middle" className="pies-axis-label">
                        {x || 'Solution index'}
                    </text>
                    <path className="pies-plot-line" d={path} />
                    {points.length <= 120 &&
                        points.map((point) => (
                            <circle
                                key={point.index}
                                className="pies-plot-point"
                                cx={sx(point.x)}
                                cy={sy(point.y)}
                                r="3.5"
                            >
                                <title>{`${x || 'Solution'}: ${point.x}\n${y}: ${point.y}`}</title>
                            </circle>
                        ))}
                </svg>
            </div>
            {error && (
                <p className="pies-message error" role="alert">
                    {error}
                </p>
            )}
            {!points.length && (
                <p className="pies-note">
                    {data ? 'Choose a variable containing numeric values.' : 'Loading plot values…'}
                </p>
            )}
            {count === 1 && (
                <p className="pies-note">
                    This run has one solution. Add a parameter sweep to explore a curve.
                </p>
            )}
            <div className="pies-pagination">
                <span>
                    Solutions {(safePage * 500 + 1).toLocaleString()}–
                    {Math.min(count, (safePage + 1) * 500).toLocaleString()} of{' '}
                    {count.toLocaleString()}
                </span>
                <span>
                    <button
                        className="pies-button"
                        disabled={safePage === 0}
                        onClick={() => setPage(safePage - 1)}
                    >
                        Previous
                    </button>
                    <button
                        className="pies-button"
                        disabled={(safePage + 1) * 500 >= count}
                        onClick={() => setPage(safePage + 1)}
                    >
                        Next
                    </button>
                </span>
            </div>
            {count > 500 && (
                <p className="pies-note">
                    Plots read at most 500 solutions at a time. CSV export includes every result.
                </p>
            )}
        </>
    );
}
