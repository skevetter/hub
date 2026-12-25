/* oxlint-disable eslint-plugin-jsx-a11y/prefer-tag-over-role, eslint-plugin-react-perf/jsx-no-new-function-as-prop -- a table row cannot itself be a <button>, and its onKeyDown handler is scoped per rendered row */
import {
  Children,
  createContext,
  isValidElement,
  useContext,
  type MouseEvent,
  type ReactNode,
} from "react";

import { cn } from "../../lib/utils.js";
import { Skeleton } from "../ui/skeleton.js";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table.js";
import { EmptyState } from "./empty-state.js";
import { SelectionBox, type RowSelection } from "./selection.js";

export interface DataColumn {
  /** Visible header text. Empty for a trailing action column. */
  header: string;
  align?: "start" | "end";
  /**
   * The column holds values that can be cut — a name, a summary, a path — so it shares the width
   * the other columns leave and truncates when that is not enough. Every other column is as wide
   * as its widest value and never truncates. Every table has at least one.
   */
  fill?: boolean;
  /**
   * A filling column whose values are sentences or stacked lines, such as why something failed.
   * They wrap in full instead of being cut.
   */
  wrap?: boolean;
  /** Responsive visibility for the column, header and cells alike. */
  className?: string;
  /**
   * The column holds the row's `StateBlock`. A table that opens with one puts it above the record
   * on a phone, at its own width, and leaves the record unlabelled.
   */
  lead?: boolean;
}

/** The columns of the table a cell is drawn in, and which of them the cell sits under. */
const TableColumns = createContext<readonly DataColumn[]>([]);
const CellIndex = createContext(-1);

/**
 * The one table shell: bordered card, quiet header row, one body-row height, and — when there is
 * nothing to list — the empty state instead of the table. Column headers over no rows are a
 * promise the screen cannot keep, so an empty list drops the card and says what is missing where
 * the records would have been. Every list of records on the dashboard goes through here, so
 * members and daemons cannot drift apart.
 */
export function DataTable({
  label,
  columns,
  empty,
  isEmpty,
  selectable = false,
  children,
}: {
  label: string;
  columns: readonly DataColumn[];
  empty: { title: string; description?: string; action?: ReactNode };
  isEmpty: boolean;
  /** Rows open with a selection box, so every `DataRow` passes `selection`. */
  selectable?: boolean;
  children: ReactNode;
}) {
  if (isEmpty) {
    return (
      <EmptyState
        title={empty.title}
        {...(empty.description === undefined ? {} : { description: empty.description })}
      >
        {empty.action}
      </EmptyState>
    );
  }
  return (
    <TableShell label={label} columns={columns} selectable={selectable}>
      {children}
    </TableShell>
  );
}

/**
 * The same table before its rows are known: real columns, placeholder cells. The page the
 * reader is waiting for is already the page on screen, so nothing moves when the data lands.
 */
export function DataTableSkeleton({
  label,
  columns,
  rows = 3,
}: {
  label: string;
  columns: readonly DataColumn[];
  rows?: number;
}) {
  return (
    <div aria-busy="true">
      <TableShell label={label} columns={columns}>
        {Array.from({ length: rows }, (_, row) => (
          <DataRow key={row}>
            {columns.map((column, index) => (
              <DataCell key={columnKey(column, index)}>
                <Skeleton className={cn("h-4", placeholderWidth(columns, index))} />
              </DataCell>
            ))}
          </DataRow>
        ))}
      </TableShell>
    </div>
  );
}

/**
 * A filling column carries the long value, the rest are short facts, and a trailing action
 * column is a button-sized square.
 */
function placeholderWidth(columns: readonly DataColumn[], index: number): string {
  const column = columns[index];
  if (column?.header === "" && index === columns.length - 1) return "ml-auto size-8";
  return column?.fill === true ? "w-48" : "w-16";
}

/** The box's column takes its width out of the gutters, so no value loses any to it. */
const SELECTABLE_GUTTERS = "sm:[&_td:not(:first-child)]:px-3 sm:[&_th:not(:first-child)]:px-3";

/** The bordered card and quiet header row both the table and its skeleton are drawn in. */
function TableShell({
  label,
  columns,
  selectable = false,
  children,
}: {
  label: string;
  columns: readonly DataColumn[];
  selectable?: boolean;
  children: ReactNode;
}) {
  const firstFill = columns.findIndex((column) => column.fill === true);
  return (
    // Every table is `tabular-nums`. A count, a limit, and a duration all sit in columns here,
    // and figuring out which cells hold digits is not a decision a caller should be making one
    // screen at a time. Proportional digits cost nothing on prose and misalign every column.
    <div className="min-w-0 overflow-hidden rounded-sm border bg-card">
      <Table
        aria-label={label}
        className={cn("tabular-nums max-sm:block", selectable && SELECTABLE_GUTTERS)}
        role="table"
      >
        <TableHeader role="rowgroup" className="max-sm:sr-only">
          <TableRow role="row">
            {selectable ? (
              <TableHead role="columnheader" className="w-px pr-0 pl-3">
                <span className="sr-only">Selected</span>
              </TableHead>
            ) : null}
            {columns.map((column, index) => (
              <TableHead
                key={columnKey(column, index)}
                role="columnheader"
                className={cn(
                  // A fitted column is a 1px request the browser widens to its widest value and
                  // never past it, so fitted columns stay next to each other on a wide screen.
                  // Filling columns share what is left by how much each holds, and give it back
                  // the same way when there is not enough. A floor keeps a filling column
                  // readable once there is room for one; on a phone there is not, and a table
                  // that scrolls sideways is worse than a name that truncates. The first filling column
                  // names the record, so its floor is higher: it is the last column a reader can
                  // afford to lose.
                  column.fill === true && (index === firstFill ? "sm:min-w-48" : "sm:min-w-32"),
                  column.fill !== true && "w-px",
                  column.align === "end" && "text-right",
                  column.className,
                )}
              >
                {column.header === "" ? <span className="sr-only">Actions</span> : column.header}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody role="rowgroup" className="max-sm:block">
          <TableColumns.Provider value={columns}>{children}</TableColumns.Provider>
        </TableBody>
      </Table>
    </div>
  );
}

function columnKey(column: DataColumn, index: number): string {
  return column.header === "" ? `actions-${String(index)}` : column.header;
}

function stopRowSelect(event: MouseEvent) {
  event.stopPropagation();
}

/**
 * A record row. Cells align to the column rails established by `DataTable`. Pass `onSelect` to
 * let the whole row take the click that its first cell's link already takes — and only then does
 * the row light up under the pointer, because a hover fill on a row that goes nowhere promises a
 * click.
 *
 * The row is a pointer shortcut, not a control: a row carrying `role="button"` and `tabIndex`
 * around a link and a kebab is two focusable things inside a third, which is the
 * `nested-interactive` failure. The keyboard and a screen reader use the link in the row, so
 * `onSelect` requires one.
 */
export function DataRow({
  children,
  onSelect,
  selection,
}: {
  children: ReactNode;
  onSelect?: () => void;
  selection?: RowSelection | undefined;
}) {
  // Each cell learns its column from its position, so a cell never restates how its column
  // reads. A cell left out with `cond ? <DataCell /> : null` drops out here too.
  const cells = Children.toArray(children).map((cell, index) => (
    <CellIndex.Provider key={isValidElement(cell) ? cell.key : index} value={index}>
      {cell}
    </CellIndex.Provider>
  ));
  // Outside the column count, so the columns and their stacked labels stay as they were.
  const box =
    selection === undefined ? null : (
      // A click on the box, or beside it, never opens the row.
      <TableCell
        role="cell"
        className="w-px pr-0 pl-3 max-sm:h-auto max-sm:px-0"
        onClick={stopRowSelect}
      >
        <SelectionBox {...selection} />
      </TableCell>
    );
  if (onSelect === undefined) {
    return (
      <TableRow role="row" className={STACKED_ROW}>
        {box}
        {cells}
      </TableRow>
    );
  }
  return (
    <TableRow
      data-navigates="true"
      role="row"
      className={cn("cursor-pointer", STACKED_ROW)}
      onClick={onSelect}
    >
      {box}
      {cells}
    </TableRow>
  );
}

/**
 * Under 640 px every row is a column, so no value sits squeezed beside another or runs past the
 * card: a state block, then the record, then each remaining value under its name. A filling cell
 * still truncates a value longer than the row. Chrome drops
 * the row and cell roles once `display` leaves the table model, so the cells carry them again.
 */
const STACKED_ROW =
  "max-sm:flex max-sm:flex-col max-sm:items-stretch max-sm:gap-1 max-sm:px-4 max-sm:py-3";

/**
 * A stacked row has no header over its values, so each one but the opening value names itself:
 * the opening value is the state block, or the record itself when the table has no block, and a
 * block's table also leaves its first filling column, the record, unnamed. Hidden from 640 px,
 * where the header row is back.
 */
function StackedLabel({ columns, index }: { columns: readonly DataColumn[]; index: number }) {
  const header = columns[index]?.header ?? "";
  const leads = columns[0]?.lead === true;
  const record = leads ? columns.findIndex((column) => column.fill === true) : 0;
  if (index === 0 || index === record || header === "") return null;
  return <span className="block text-xs text-muted-foreground sm:hidden">{header}</span>;
}

function cellAttributes(column: DataColumn, muted: boolean) {
  const className = cn(
    "max-sm:h-auto max-sm:min-w-0 max-sm:px-0 max-sm:whitespace-normal max-sm:wrap-anywhere",
    column.align === "end" && "text-right max-sm:self-end",
    muted && "text-muted-foreground",
    column.className,
  );
  return { role: "cell", className };
}

/** A value in a row. Its alignment, visibility, and whether it truncates are its column's. */
export function DataCell({ children, muted = false }: { children: ReactNode; muted?: boolean }) {
  const index = useContext(CellIndex);
  const columns = useContext(TableColumns);
  const column = columns[index];
  if (column === undefined) {
    throw new Error(`DataCell ${String(index)} has no column: a row holds one cell per column.`);
  }
  return (
    <TableCell {...cellAttributes(column, muted)}>
      <StackedLabel columns={columns} index={index} />
      {column.fill === true ? (
        // A grid item that clips has no minimum width, so the column can give way, while its
        // widest value still sets the column's share of the spare width. Anything that is not a
        // grid item — a flex row, a block — would hold the column open at its full width.
        // `TwoLine` reads the slot: here its secondary line gives way first.
        <div data-slot="fill-cell" className="grid">
          {column.wrap === true ? (
            <div className="min-w-0 whitespace-normal wrap-anywhere">{children}</div>
          ) : (
            <div className="truncate" title={typeof children === "string" ? children : undefined}>
              {children}
            </div>
          )}
        </div>
      ) : (
        children
      )}
    </TableCell>
  );
}
