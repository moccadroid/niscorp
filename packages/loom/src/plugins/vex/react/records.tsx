import { useState, type FC, type ReactNode } from 'react';
import type { NovaComponent, NovaModelBinding } from '@niscorp/nova/adapters/react';
import { useModelWrite } from '@react';
import { COLORS, JsonEditor, KeyInput } from '@react/kit';
import { isRecord } from '@compile';
import type { Catalog } from '../widgets.js';
import { useScopedColumns } from './columns.js';
import { Combo } from './combobox.js';
import { fieldStyle, controlBtn } from './styles.js';
import type { WidgetProps } from './widget.js';

// Rows are keyed by index, so renaming an alias does not remount its value editor.
const RecordRows: FC<{
  value: unknown;
  model: NovaModelBinding | undefined;
  newEntry: unknown;
  renderValue: (value: unknown, onChange: (value: unknown) => void) => ReactNode;
}> = ({ value, model, newEntry, renderValue }) => {
  const set = useModelWrite(model);
  const entries = isRecord(value) ? Object.entries(value) : [];
  const write = (next: [string, unknown][]): void => set(Object.fromEntries(next));
  const rename = (index: number, to: string): void => write(entries.map((entry, i) => (i === index ? [to, entry[1]] : entry)));
  const freeAlias = (): string => {
    const taken = new Set(entries.map(([key]) => key));
    let n = entries.length + 1;
    while (taken.has(`field_${n}`)) n += 1;
    return `field_${n}`;
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 12, border: `1px dashed ${COLORS.border}`, borderRadius: 6 }}>
      {entries.map(([key, val], index) => (
        <div key={index} style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
          <KeyInput
            value={key}
            placeholder="alias"
            isTaken={(name) => entries.some(([other]) => other === name)}
            onRename={(name) => rename(index, name)}
            style={{ ...fieldStyle, width: 110 }}
          />
          <div style={{ flex: 1, minWidth: 0 }}>
            {renderValue(val, (next) => write(entries.map((entry, i) => (i === index ? [entry[0], next] : entry))))}
          </div>
          <button type="button" onClick={() => write(entries.filter((_, i) => i !== index))} style={controlBtn}>✕</button>
        </div>
      ))}
      <button type="button" onClick={() => write([...entries, [freeAlias(), newEntry]])} style={{ ...controlBtn, alignSelf: 'flex-start' }}>Add</button>
    </div>
  );
};

const coerceLiteral = (text: string): unknown => {
  if (text === '') return '';
  if (text === 'true') return true;
  if (text === 'false') return false;
  const n = Number(text);
  return text.trim() !== '' && Number.isFinite(n) ? n : text;
};

// What was typed stays on screen while it still reads as the stored value:
// "1." is shown while 1 is stored, so the next keystroke can make it 1.5.
const ValueInput: FC<{ value: unknown; columns: string[]; onChange: (value: unknown) => void }> = ({ value, columns, onChange }) => {
  const [typed, setTyped] = useState<string | undefined>(undefined);
  const stored = value === null || value === undefined ? '' : String(value);
  return (
    <Combo
      value={typed !== undefined && Object.is(coerceLiteral(typed), value) ? typed : stored}
      placeholder="field or value"
      options={columns}
      onPick={(text) => {
        setTyped(text);
        onChange(coerceLiteral(text));
      }}
      style={{ flex: 1, minWidth: 120 }}
    />
  );
};

const AGG_OPS = ['count', 'sum', 'avg', 'min', 'max'];

const AggregateValue: FC<{ value: unknown; onChange: (value: unknown) => void; catalog: Catalog }> = ({ value, onChange, catalog }) => {
  const columns = useScopedColumns(catalog);
  const record = isRecord(value) ? value : {};
  const op = AGG_OPS.find((candidate) => candidate in record) ?? 'count';
  const operand = typeof record[op] === 'string' ? (record[op] as string) : '';
  const options = op === 'count' ? ['*', ...columns] : columns;
  const switchOp = (next: string): void => {
    let carried = operand;
    if (next === 'count' && carried === '') carried = '*';
    if (next !== 'count' && carried === '*') carried = '';
    onChange({ [next]: carried });
  };
  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
      <select value={op} onChange={(event) => switchOp(event.target.value)} style={{ ...fieldStyle, width: 90 }}>
        {AGG_OPS.map((candidate) => <option key={candidate} value={candidate}>{candidate}</option>)}
      </select>
      <Combo value={operand} placeholder="entity.field" options={options} onPick={(next) => onChange({ [op]: next })} style={{ flex: 1, minWidth: 0 }} />
    </div>
  );
};

const ARITHMETIC = new Set(['add', 'subtract', 'multiply', 'divide']);
const LISTS = new Set(['concat', 'coalesce']);
const COMPUTE_OPS = ['add', 'subtract', 'multiply', 'divide', 'concat', 'coalesce', 'case', 'similarity'];

const ComputeValue: FC<{ value: unknown; onChange: (value: unknown) => void; catalog: Catalog }> = ({ value, onChange, catalog }) => {
  const columns = useScopedColumns(catalog);
  const record = isRecord(value) ? value : {};
  const op = COMPUTE_OPS.find((candidate) => candidate in record) ?? 'add';
  const operands = Array.isArray(record[op]) ? (record[op] as unknown[]) : [];

  const switchOp = (next: string): void => {
    if (next === 'case') {
      onChange({ case: { when: [{ condition: { eq: ['', ''] }, then: '' }], else: '' } });
    } else if (next === 'similarity') {
      onChange({ similarity: '' });
    } else if (ARITHMETIC.has(next)) {
      onChange({ [next]: [operands[0] ?? '', operands[1] ?? ''] });
    } else {
      onChange({ [next]: operands.length >= 2 ? operands : ['', ''] });
    }
  };

  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start', flexWrap: 'wrap' }}>
      <select value={op} onChange={(event) => switchOp(event.target.value)} style={{ ...fieldStyle, width: 90 }}>
        {COMPUTE_OPS.map((candidate) => <option key={candidate} value={candidate}>{candidate}</option>)}
      </select>
      {ARITHMETIC.has(op) ? (
        <>
          <ValueInput value={operands[0]} columns={columns} onChange={(next) => onChange({ [op]: [next, operands[1] ?? ''] })} />
          <ValueInput value={operands[1]} columns={columns} onChange={(next) => onChange({ [op]: [operands[0] ?? '', next] })} />
        </>
      ) : null}
      {LISTS.has(op) ? (
        <OperandList values={operands} columns={columns} onChange={(list) => onChange({ [op]: list })} />
      ) : null}
      {op === 'case' ? (
        <div style={{ flex: 1, minWidth: 200 }}>
          <JsonEditor value={record.case} onChange={(next) => onChange({ case: next })} />
        </div>
      ) : null}
      {op === 'similarity' ? (
        <Combo value={typeof record.similarity === 'string' ? record.similarity : ''} placeholder="entity.field" options={columns} onPick={(next) => onChange({ similarity: next })} style={{ flex: 1, minWidth: 0 }} />
      ) : null}
    </div>
  );
};

const OperandList: FC<{ values: unknown[]; columns: string[]; onChange: (values: unknown[]) => void }> = ({ values, columns, onChange }) => (
  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1, minWidth: 160 }}>
    {values.map((operand, index) => (
      <div key={index} style={{ display: 'flex', gap: 4 }}>
        <ValueInput value={operand} columns={columns} onChange={(next) => onChange(values.map((current, i) => (i === index ? next : current)))} />
        <button type="button" disabled={values.length <= 2} onClick={() => onChange(values.filter((_, i) => i !== index))} style={controlBtn}>✕</button>
      </div>
    ))}
    <button type="button" onClick={() => onChange([...values, ''])} style={{ ...controlBtn, alignSelf: 'flex-start' }}>+</button>
  </div>
);

export const aggregateWidget = (catalog: Catalog): NovaComponent<WidgetProps> =>
  ({ value, novaModel }) => (
    <RecordRows value={value} model={novaModel} newEntry={{ count: '*' }} renderValue={(v, onChange) => <AggregateValue value={v} onChange={onChange} catalog={catalog} />} />
  );

export const computeWidget = (catalog: Catalog): NovaComponent<WidgetProps> =>
  ({ value, novaModel }) => (
    <RecordRows value={value} model={novaModel} newEntry={{ add: ['', ''] }} renderValue={(v, onChange) => <ComputeValue value={v} onChange={onChange} catalog={catalog} />} />
  );
