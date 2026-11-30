import { useMemo, useState, type ReactNode } from 'react';
import { Trash2 } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { cn } from '@/lib/utils';
import { useWindowTitle } from '@/sdk/react';
import { SearchField, SegmentedControl } from '@/shared/appChrome';
import { windowLaunch } from '@/shared/launch';
import { PanelButton, PanelGroup, PanelNote, PanelRow, PanelWindow } from '@/shared/panelWindow';
import { settingsGroup } from '@/shared/settingsChromeStyles';
import { useEscapeCloses } from '@/shared/useEscapeCloses';
import { CATALOG, insertText, type CatalogEntry, type Category } from './catalog';
import { parse } from './expr';
import { tidy } from './present';
import { toLatex, type NumberFormat } from './latex';
import { TeX } from './TeX';
import type { Mode } from './state';
import { TOOL_WINDOWS, useCalculator, type ToolWindow } from './toolWindows';

const ICON = '/icons/apps/calculator.png';

/** One of the calculator's panels, in a window of its own (toolWindows.ts). */
export function CalculatorPanel({ kind }: { kind: ToolWindow }) {
  const params = windowLaunch().params;
  const { line, state } = useCalculator(params);
  useWindowTitle(TOOL_WINDOWS[kind].title);
  useEscapeCloses();
  if (!line.connected) {
    return (
      <Frame kind={kind}>
        <PanelNote>This window lost the calculator it was opened from. Close it and open it again there.</PanelNote>
      </Frame>
    );
  }
  switch (kind) {
    case 'mode':
      return state ? <ModePanel mode={state.mode} onChange={(mode) => line.post({ type: 'mode', mode })} /> : <Frame kind={kind}>{null}</Frame>;
    case 'catalog':
      return <CatalogPanel onInsert={(text) => line.post({ type: 'insert', text, home: true })} onTry={(example) => line.post({ type: 'try', example })} />;
    case 'vars':
      return (
        <VarsPanel
          vars={state?.vars ?? null}
          format={state?.mode.digits ?? { mode: 'float', digits: 6 }}
          onInsert={(name) => line.post({ type: 'insert', text: name })}
          onDelete={(names) => line.post({ type: 'delete', names })}
        />
      );
    case 'matrix':
      return (
        <MatrixPanel
          onInsert={(text) => {
            line.post({ type: 'insert', text, home: true });
            window.close();
          }}
        />
      );
  }
}

function Frame({ kind, footer, bare, children }: { kind: ToolWindow; footer?: ReactNode; bare?: boolean; children: ReactNode }) {
  return (
    <PanelWindow
      title={TOOL_WINDOWS[kind].title}
      icon={ICON}
      bare={bare}
      footer={
        footer ?? (
          <PanelButton variant="primary" onClick={() => window.close()}>
            Done
          </PanelButton>
        )
      }
    >
      {children}
    </PanelWindow>
  );
}

/** The MODE screen. */
function ModePanel({ mode, onChange }: { mode: Mode; onChange: (mode: Mode) => void }) {
  const digitsValue = `${mode.digits.mode}:${mode.digits.digits}`;
  return (
    <Frame kind="mode">
      <PanelGroup
        label="Mode"
        note="Auto keeps answers exact (√2, π/4, 1/3) unless the entry has a decimal point. Ctrl+Enter or ≈ always gives a decimal."
      >
        <PanelRow label="Angle" className="min-h-12">
          <SegmentedControl
            label="Angle"
            value={mode.angle}
            options={[{ value: 'rad', label: 'Radian' }, { value: 'deg', label: 'Degree' }]}
            onValueChange={(angle) => onChange({ ...mode, angle })}
          />
        </PanelRow>
        <PanelRow label="Exact/Approx" className="min-h-12">
          <SegmentedControl
            label="Exact/Approx"
            value={mode.exact}
            options={[{ value: 'auto', label: 'Auto' }, { value: 'exact', label: 'Exact' }, { value: 'approx', label: 'Approx' }]}
            onValueChange={(exact) => onChange({ ...mode, exact })}
          />
        </PanelRow>
        <PanelRow label="Complex format" className="min-h-12">
          <SegmentedControl
            label="Complex format"
            value={mode.complex}
            options={[{ value: 'real', label: 'Real' }, { value: 'rectangular', label: 'a+bi' }]}
            onValueChange={(complex) => onChange({ ...mode, complex })}
          />
        </PanelRow>
        <PanelRow label="Display digits" htmlFor="calc-digits" className="min-h-12">
          <NativeSelect
            id="calc-digits"
            size="sm"
            value={digitsValue}
            onChange={(e) => {
              const [m, d] = e.target.value.split(':');
              onChange({ ...mode, digits: { mode: m === 'fix' ? 'fix' : 'float', digits: Number(d) } });
            }}
          >
            {[6, 8, 10, 12].map((d) => (
              <option key={`f${d}`} value={`float:${d}`}>
                Float {d}
              </option>
            ))}
            {[0, 1, 2, 3, 4, 5, 6].map((d) => (
              <option key={`x${d}`} value={`fix:${d}`}>
                Fix {d}
              </option>
            ))}
          </NativeSelect>
        </PanelRow>
      </PanelGroup>
    </Frame>
  );
}

const CATEGORIES: (Category | 'All')[] = [
  'All',
  'Algebra',
  'Calculus',
  'Numbers',
  'Trigonometry',
  'Lists & Statistics',
  'Probability',
  'Matrices & Vectors',
  'Complex',
  'Units',
  'Other',
];

/** CATALOG: every function, what it does, and an example to try; it stays open beside the calculator. */
function CatalogPanel({ onInsert, onTry }: { onInsert: (text: string) => void; onTry: (example: string) => void }) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<Category | 'All'>('All');
  const entries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return CATALOG.filter((e) => (category === 'All' || e.category === category) && (!q || e.name.toLowerCase().includes(q) || e.desc.toLowerCase().includes(q)));
  }, [query, category]);

  return (
    <Frame kind="catalog" bare>
      <div className="flex shrink-0 flex-col gap-2 px-4 pt-4 pb-3">
        <SearchField
          autoFocus
          value={query}
          onValueChange={setQuery}
          placeholder="Search functions: “derivative”, “matrix”, “mean”…"
          aria-label="Search the catalog"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && entries[0]) onInsert(insertText(entries[0]));
          }}
        />
        <div className="flex flex-wrap gap-1" role="group" aria-label="Category">
          {CATEGORIES.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => setCategory(c)}
              aria-pressed={c === category}
              className={cn(
                'rounded-full px-2.5 py-0.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/60',
                c === category ? 'bg-selected text-foreground' : 'text-muted-foreground hover:bg-foreground/5 hover:text-foreground',
              )}
            >
              {c}
            </button>
          ))}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        {entries.length === 0 ? (
          <p className="p-6 text-center text-sm text-muted-foreground">Nothing matches.</p>
        ) : (
          <ul className={settingsGroup}>
            {entries.map((entry) => (
              <CatalogRow key={entry.name} entry={entry} onInsert={() => onInsert(insertText(entry))} onTry={entry.example ? () => onTry(entry.example!) : undefined} />
            ))}
          </ul>
        )}
      </div>
    </Frame>
  );
}

function CatalogRow({ entry, onInsert, onTry }: { entry: CatalogEntry; onInsert: () => void; onTry?: () => void }) {
  return (
    <li className="flex items-start gap-3 px-4 py-2.5">
      <div className="min-w-0 flex-1">
        <p className="font-mono text-sm">
          <span className="font-semibold">{entry.name}</span>
          {entry.args && <span className="text-muted-foreground">({entry.args.join(', ')})</span>}
        </p>
        <p className="text-xs text-muted-foreground">{entry.desc}</p>
        {entry.example && <p className="mt-0.5 font-mono text-xs text-foreground/70">{entry.example}</p>}
      </div>
      <div className="flex shrink-0 gap-1">
        {onTry && (
          <PanelButton size="sm" onClick={onTry}>
            Try
          </PanelButton>
        )}
        <PanelButton size="sm" variant="primary" onClick={onInsert}>
          Insert
        </PanelButton>
      </div>
    </li>
  );
}

/** VAR-LINK: the variables and functions stored in this session, as they change. */
function VarsPanel({
  vars,
  format,
  onInsert,
  onDelete,
}: {
  vars: Record<string, string> | null;
  format: NumberFormat;
  onInsert: (name: string) => void;
  onDelete: (names: string[]) => void;
}) {
  const names = Object.keys(vars ?? {}).sort((a, b) => a.localeCompare(b));
  return (
    <Frame
      kind="vars"
      footer={
        <>
          <PanelButton variant="destructive" className="mr-auto" disabled={names.length === 0} onClick={() => onDelete(names)}>
            Delete All
          </PanelButton>
          <PanelButton variant="primary" onClick={() => window.close()}>
            Done
          </PanelButton>
        </>
      }
    >
      {vars && names.length === 0 ? (
        <PanelNote className="py-8 text-center text-sm">Nothing stored yet. Store with → (5→a) or Define f(x)=…</PanelNote>
      ) : (
        <PanelGroup label="Variables" note={names.length > 0 ? 'Click one to type its name in the calculator.' : undefined}>
          {names.map((name) => (
            <div key={name} className="flex min-h-11 items-center gap-3 px-4 py-1.5">
              <button
                type="button"
                onClick={() => onInsert(name)}
                className="min-w-0 flex-1 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
                title="Type the name"
              >
                <span className="font-mono text-sm font-semibold">{name}</span>
                <span className="ml-3 text-sm">
                  <VarValue text={vars![name]} format={format} />
                </span>
              </button>
              <button
                type="button"
                aria-label={`Delete ${name}`}
                title={`Delete ${name}`}
                onClick={() => onDelete([name])}
                className="grid size-7 shrink-0 place-items-center rounded-full text-muted-foreground outline-none hover:bg-destructive/10 hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                <Trash2 className="size-4" strokeWidth={1.75} aria-hidden />
              </button>
            </div>
          ))}
        </PanelGroup>
      )}
    </Frame>
  );
}

function VarValue({ text, format }: { text: string; format: NumberFormat }) {
  const tex = useMemo(() => {
    try {
      const node = tidy(parse(text, { giac: true }));
      // A list of numbers is a TI list: {1,2,3}.
      const shown = node.t === 'list' && node.kind === 'bracket' && !node.items.some((i) => i.t === 'list') ? { ...node, kind: 'brace' as const } : node;
      return toLatex(shown, { format });
    } catch {
      return null;
    }
  }, [text, format]);
  return tex ? <TeX tex={tex} /> : <span className="font-mono text-xs">{text}</span>;
}

const SIZES = [1, 2, 3, 4, 5, 6];

/** A grid for typing a matrix, which goes into the entry line as [a,b;c,d]. */
function MatrixPanel({ onInsert }: { onInsert: (text: string) => void }) {
  const [rows, setRows] = useState(2);
  const [cols, setCols] = useState(2);
  const [cells, setCells] = useState<string[][]>(() => Array.from({ length: 6 }, () => Array<string>(6).fill('')));

  const text = `[${cells
    .slice(0, rows)
    .map((row) => row.slice(0, cols).map((c) => c.trim() || '0').join(','))
    .join(';')}]`;

  return (
    <Frame
      kind="matrix"
      footer={
        <>
          <PanelButton onClick={() => window.close()}>Cancel</PanelButton>
          <PanelButton variant="primary" onClick={() => onInsert(text)}>
            Insert
          </PanelButton>
        </>
      }
    >
      <PanelGroup label="Size">
        <PanelRow label="Rows" htmlFor="calc-matrix-rows" className="min-h-12">
          <NativeSelect id="calc-matrix-rows" size="sm" value={rows} onChange={(e) => setRows(Number(e.target.value))}>
            {SIZES.map((n) => (
              <option key={n}>{n}</option>
            ))}
          </NativeSelect>
        </PanelRow>
        <PanelRow label="Columns" htmlFor="calc-matrix-cols" className="min-h-12">
          <NativeSelect id="calc-matrix-cols" size="sm" value={cols} onChange={(e) => setCols(Number(e.target.value))}>
            {SIZES.map((n) => (
              <option key={n}>{n}</option>
            ))}
          </NativeSelect>
        </PanelRow>
      </PanelGroup>
      <PanelGroup heading="Entries" note={<span className="font-mono">{text}</span>}>
        <div className="grid gap-1.5 overflow-x-auto p-3" style={{ gridTemplateColumns: `repeat(${cols}, minmax(3.5rem, 1fr))` }}>
          {cells.slice(0, rows).map((row, i) =>
            row.slice(0, cols).map((cell, j) => (
              <Input
                key={`${i}:${j}`}
                autoFocus={i === 0 && j === 0}
                value={cell}
                placeholder="0"
                aria-label={`Row ${i + 1}, column ${j + 1}`}
                onChange={(e) => setCells(cells.map((r, a) => (a === i ? r.map((c, b) => (b === j ? e.target.value : c)) : r)))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onInsert(text);
                }}
                className="text-center font-mono"
              />
            )),
          )}
        </div>
      </PanelGroup>
    </Frame>
  );
}
