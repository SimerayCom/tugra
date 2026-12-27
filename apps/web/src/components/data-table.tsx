"use client";

import { Fragment, useMemo, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { useTable, type ColumnDef } from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ChevronsUpDown, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
import { DataGrid, dataGridFeatures, type DataGridFeatures } from "@/components/reui/data-grid/data-grid";
import {
  DataGridTableBase,
  DataGridTableBody,
  DataGridTableBodyRow,
  DataGridTableBodyRowCell,
  DataGridTableHead,
  DataGridTableHeadRow,
  DataGridTableHeadRowCell,
  DataGridTableViewport,
} from "@/components/reui/data-grid/data-grid-table";
import { Button } from "@/components/shadcn/button";
import { clickedInteractive } from "../lib/row-nav";

export type SortDirection = "asc" | "desc";

export interface DataTableColumn<T> {
  id: string;
  /** The column's name: the header text, and the label in front of the value on a phone. */
  label: string;
  /** What the header shows instead of the plain label (a select-all box, two sort controls). */
  header?: ReactNode;
  icon?: LucideIcon;
  /** The header sorts by this key (see `onSort`). */
  sortKey?: string;
  /** Numbers line up on the right. */
  num?: boolean;
  /** On a phone the cell spans the row without its label (the name of the row, its buttons). */
  wide?: boolean;
  /** The cell holds the box that selects the row: on a phone it stands in front of the next cell instead of on a line of its own. */
  pick?: boolean;
  width?: number;
  /** The cell names its row for a screen reader. */
  rowHeader?: boolean;
  className?: string;
  cell: (row: T, index: number) => ReactNode;
}

/** The sort control of a header. A second one inside the same header carries its state itself (`secondary`), the header can hold only one. */
export function SortButton({ label, icon: Icon, active, dir, onClick, secondary, num, sortedLabel, sortKey }: {
  label: string;
  icon?: LucideIcon;
  active: boolean;
  dir: SortDirection;
  onClick: () => void;
  secondary?: boolean;
  num?: boolean;
  /** Read after the label by a screen reader while a secondary control is the active one. */
  sortedLabel?: string;
  sortKey?: string;
}) {
  const Arrow = active ? (dir === "asc" ? ArrowUp : ArrowDown) : ChevronsUpDown;
  return (
    <Button
      variant="ghost"
      size="sm"
      data-sort-key={sortKey}
      aria-pressed={secondary ? active : undefined}
      onClick={onClick}
      className={cn("cursor-pointer gap-1 px-1.5 text-xs font-medium", num ? "-mr-1.5" : "-ml-1.5", active ? "text-foreground" : "text-muted-foreground")}
    >
      {Icon && <Icon aria-hidden className={cn("size-3.5", !active && "opacity-60")} />}
      {label}
      {secondary && active && sortedLabel && <span className="sr-only"> {sortedLabel}</span>}
      <Arrow aria-hidden className={cn("size-3", !active && "opacity-50")} />
    </Button>
  );
}

/**
 * The panel's table: the ReUI data grid with the caller's rows as they come. Filtering, sorting and paging stay in the page,
 * the table only draws them, so a list behaves the same with or without it. On a phone every row becomes a block with the
 * column name in front of each value, and the controls of the header (sorting, select all) stay as a line above the rows; `phone="scroll"` keeps the grid and scrolls sideways, `phone="none"` hides it (the
 * caller has its own cards).
 */
export function DataTable<T extends object>({
  label,
  columns,
  rows,
  rowKey,
  sort,
  onSort,
  onRowClick,
  rowStyle,
  rowClassName,
  groupHeader,
  empty,
  footer,
  minWidth,
  dense = false,
  phone = "stack",
  className,
  tableClassName,
}: {
  /** Accessible name of the table. */
  label: string;
  columns: DataTableColumn<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  sort?: { key: string; dir: SortDirection } | null;
  onSort?: (key: string) => void;
  /** A click anywhere in the row except on a control of its own. The keyboard path is the link in the row. */
  onRowClick?: (row: T) => void;
  rowStyle?: (row: T) => CSSProperties | undefined;
  rowClassName?: string;
  /** A header row above `row` (groups), or "hidden" to leave the row out (its group is closed). */
  groupHeader?: (row: T, index: number) => { header?: ReactNode; hidden?: boolean } | null;
  /** Shown in place of the rows when there are none. */
  empty?: ReactNode;
  /** A line under the rows, inside the frame (a total, "see all"). */
  footer?: ReactNode;
  minWidth?: number;
  dense?: boolean;
  phone?: "stack" | "scroll" | "none";
  className?: string;
  tableClassName?: string;
}) {
  const defs = useMemo<ColumnDef<DataGridFeatures, T>[]>(
    () =>
      columns.map((c) => ({
        id: c.id,
        header: c.label,
        // The grid only calls a column sortable (aria-sort) when it reads a value; the rows are sorted by the page.
        accessorFn: () => null,
        enableSorting: !!c.sortKey,
        ...(c.width ? { size: c.width } : {}),
        meta: { headerTitle: c.label, headerClassName: cn(c.num && "text-right"), cellClassName: cn(c.num && "text-right tabular-nums", c.pick && "tg-dt-pick", c.className) },
      })),
    [columns],
  );
  const sorting = useMemo(() => {
    const col = sort && columns.find((c) => c.sortKey === sort.key);
    return col ? [{ id: col.id, desc: sort.dir === "desc" }] : [];
  }, [sort, columns]);
  const table = useTable({
    features: dataGridFeatures,
    columns: defs,
    data: rows,
    getRowId: rowKey,
    // The rows arrive filtered, sorted and cut into pages.
    manualSorting: true,
    manualFiltering: true,
    manualPagination: true,
    state: { sorting },
  });
  const byId = new Map(columns.map((c) => [c.id, c]));

  // Delegated: a click on a link, button or box of the row keeps its own meaning.
  const onClick = onRowClick
    ? (e: MouseEvent<HTMLDivElement>) => {
        if (clickedInteractive(e)) return;
        const id = (e.target as HTMLElement).closest("tr[data-row-id]")?.getAttribute("data-row-id");
        const row = id == null ? undefined : rows.find((r) => rowKey(r) === id);
        if (row) onRowClick(row);
      }
    : undefined;

  return (
    <DataGrid
      table={table}
      recordCount={rows.length}
      tableLayout={{ width: "auto", dense }}
      tableClassNames={{ base: tableClassName, headerRow: "text-xs", bodyRow: cn("relative", onRowClick && "row-link", rowClassName) }}
    >
      {/* One vertical scroll area, the page: this frame only scrolls sideways. */}
      <div role="region" aria-label={label} tabIndex={0} data-phone={phone} data-slot="card" onClick={onClick} className={cn("tg-dt tg-tablewrap rounded-xl border bg-card", className)}>
        <DataGridTableViewport style={minWidth ? { minWidth } : undefined}>
          <DataGridTableBase label={label}>
            <DataGridTableHead>
              {table.getHeaderGroups().map((g) => (
                <DataGridTableHeadRow key={g.id} rowId={g.id}>
                  {g.headers.map((h) => {
                    const c = byId.get(h.column.id)!;
                    return (
                      <DataGridTableHeadRowCell key={h.id} header={h}>
                        {c.header ??
                          (c.sortKey && onSort ? (
                            <SortButton label={c.label} icon={c.icon} num={c.num} active={sort?.key === c.sortKey} dir={sort?.dir ?? "asc"} sortKey={c.sortKey} onClick={() => onSort(c.sortKey!)} />
                          ) : (
                            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                              {c.icon && <c.icon aria-hidden className="size-3.5 opacity-60" />}
                              {c.label}
                            </span>
                          ))}
                      </DataGridTableHeadRowCell>
                    );
                  })}
                </DataGridTableHeadRow>
              ))}
            </DataGridTableHead>
            <DataGridTableBody>
              {table.getRowModel().rows.map((row, i) => {
                const group = groupHeader?.(row.original, i);
                return (
                  <Fragment key={row.id}>
                    {group?.header && (
                      <tr role="row" data-testid="group-row" className="bg-muted">
                        <th role="rowheader" scope="rowgroup" colSpan={columns.length} className="border-b px-3 py-0.5 text-left font-normal">
                          {group.header}
                        </th>
                      </tr>
                    )}
                    {!group?.hidden && (
                      <DataGridTableBodyRow row={row} dndStyle={rowStyle?.(row.original)}>
                        {row.getVisibleCells().map((cell) => {
                          const c = byId.get(cell.column.id)!;
                          return (
                            <DataGridTableBodyRowCell key={cell.id} cell={cell} rowHeader={c.rowHeader}>
                              {/* Called, not rendered as a component: pages build their columns on every render, and a new component
                                  type would remount the cell (a field loses its focus, an open menu closes). */}
                              <div className="tg-dt-cell" data-label={c.wide ? undefined : c.label}>
                                {c.cell(row.original, row.index)}
                              </div>
                            </DataGridTableBodyRowCell>
                          );
                        })}
                      </DataGridTableBodyRow>
                    )}
                  </Fragment>
                );
              })}
              {rows.length === 0 && empty && (
                <tr role="row">
                  <td role="cell" colSpan={columns.length}>{empty}</td>
                </tr>
              )}
            </DataGridTableBody>
          </DataGridTableBase>
        </DataGridTableViewport>
        {footer && <div className="sticky left-0 border-t px-3 py-2.5 text-xs text-(--c-tx3)">{footer}</div>}
      </div>
    </DataGrid>
  );
}
