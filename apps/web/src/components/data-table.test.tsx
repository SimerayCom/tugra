import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { DataTable, type DataTableColumn } from "./data-table";

afterEach(cleanup);

interface Row {
  id: string;
  name: string;
  cpu: number;
}
const rows: Row[] = [
  { id: "b", name: "beta", cpu: 20 },
  { id: "a", name: "alpha", cpu: 80 },
];
const columns: DataTableColumn<Row>[] = [
  { id: "name", label: "Name", sortKey: "name", wide: true, cell: (r) => <a href={`/x/${r.id}`}>{r.name}</a> },
  { id: "cpu", label: "CPU", sortKey: "cpu", num: true, cell: (r) => `${r.cpu}%` },
  { id: "actions", label: "Actions", wide: true, cell: (r) => <button>stop {r.name}</button> },
];
const table = (extra: Partial<Parameters<typeof DataTable<Row>>[0]> = {}) => render(<DataTable label="Servers" columns={columns} rows={rows} rowKey={(r) => r.id} {...extra} />);

describe("DataTable", () => {
  it("is a named table that keeps the order of the rows it is given", () => {
    table({ sort: { key: "name", dir: "asc" } });
    const names = within(screen.getByRole("table", { name: "Servers" })).getAllByRole("link").map((a) => a.textContent);
    expect(names).toEqual(["beta", "alpha"]);
  });

  it("puts the column name in front of a value for the phone, not in front of the name or the actions", () => {
    const { container } = table();
    const first = [...container.querySelectorAll("tbody tr")[0].querySelectorAll(".tg-dt-cell")];
    expect(first.map((c) => c.getAttribute("data-label"))).toEqual([null, "CPU", null]);
  });

  it("a cell can name its row, and the roles are said outright for the phone", () => {
    const { container } = table({ columns: [{ ...columns[0], rowHeader: true }, columns[1]] });
    expect(screen.getByRole("rowheader", { name: "beta" })).toBeTruthy();
    for (const [el, role] of [["table", "table"], ["thead", "rowgroup"], ["tbody tr", "row"], ["thead th", "columnheader"], ["tbody td + td", "cell"]]) expect(container.querySelector(el)!.getAttribute("role"), el).toBe(role);
  });

  it("a header sorts by its key and says so", () => {
    const onSort = vi.fn();
    table({ sort: { key: "cpu", dir: "desc" }, onSort });
    expect(screen.getByRole("columnheader", { name: /CPU/ }).getAttribute("aria-sort")).toBe("descending");
    expect(screen.getByRole("columnheader", { name: /Name/ }).getAttribute("aria-sort")).not.toBe("descending");
    fireEvent.click(screen.getByRole("button", { name: /Name/ }));
    expect(onSort).toHaveBeenCalledWith("name");
  });

  it("a click on the row opens it, a click on its link or button does not", () => {
    const onRowClick = vi.fn();
    table({ onRowClick });
    fireEvent.click(screen.getByText("80%"));
    expect(onRowClick).toHaveBeenCalledExactlyOnceWith(rows[1]);
    fireEvent.click(screen.getByRole("button", { name: "stop alpha" }));
    fireEvent.click(screen.getByRole("link", { name: "alpha" }));
    expect(onRowClick).toHaveBeenCalledTimes(1);
  });

  it("keeps the controls of a cell when the page renders again with new columns", () => {
    const build = (): DataTableColumn<Row>[] => [{ id: "name", label: "Name", cell: (r) => <input aria-label={r.name} /> }];
    const { rerender } = render(<DataTable label="Servers" columns={build()} rows={rows} rowKey={(r) => r.id} />);
    const field = screen.getByLabelText("beta");
    field.focus();
    rerender(<DataTable label="Servers" columns={build()} rows={rows.map((r) => ({ ...r, cpu: r.cpu + 1 }))} rowKey={(r) => r.id} />);
    expect(screen.getByLabelText("beta")).toBe(field);
    expect(document.activeElement).toBe(field);
  });

  it("draws a group header, leaves out the rows of a closed group, and shows the footer and the empty state", () => {
    const { unmount } = table({ groupHeader: (r) => (r.id === "b" ? { header: "Team one", hidden: true } : null), footer: "2 in total" });
    expect(screen.getByTestId("group-row").textContent).toBe("Team one");
    expect(screen.queryByText("beta")).toBeNull();
    expect(screen.getByText("alpha")).toBeTruthy();
    expect(screen.getByText("2 in total")).toBeTruthy();
    unmount();
    table({ rows: [], empty: "Nothing here" });
    expect(screen.getByText("Nothing here")).toBeTruthy();
  });
});
