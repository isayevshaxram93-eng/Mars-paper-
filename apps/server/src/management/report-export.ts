import type { ReportView } from '@mars/shared';
import { reportCell } from '../documents/templates';
import { xlsx, type XlsxCell } from '../documents/xlsx';

/** Excel-выгрузка отчёта: те же таблицы и итоги, что на экране (У9-12). Сумы и вес — числами. */
export function reportXlsx(r: ReportView): Buffer {
  const value = (v: string | number | null, type: string): XlsxCell => {
    if (v === null || v === '') return { v: null };
    if (type === 'sum' || type === 'int') return { v: Number(v), s: 2 };
    if (type === 'kg') return { v: Number(v), s: 3 };
    if (type === 'date' || type === 'datetime') return { v: reportCell(v, type as 'date') };
    return { v: String(v) };
  };
  const head: XlsxCell[][] = [
    [{ v: r.title, s: 5 }],
    [{ v: r.period }],
    [],
    ...r.summary.map((s) => [{ v: s.label }, value(s.value, s.type)]),
  ];
  const sheets = [
    { name: r.title, rows: head, widths: [34, 18] },
    ...r.sections.map((s) => ({
      name: s.title,
      widths: s.columns.map((c) => (c.type === 'text' ? 28 : 16)),
      rows: [
        s.columns.map((c) => ({ v: c.label, s: 1 as const })),
        ...s.rows.map((row) => s.columns.map((c) => value(row[c.key] ?? null, c.type))),
        ...(s.total ? [s.columns.map((c) => {
          const cell = value(s.total![c.key] ?? null, c.type);
          return { v: cell.v, s: (typeof cell.v === 'number' ? 4 : 5) as 4 | 5 };
        })] : []),
      ],
    })),
  ];
  return xlsx(sheets);
}
