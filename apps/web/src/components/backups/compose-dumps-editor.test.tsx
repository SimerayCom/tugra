import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../../i18n/provider";
import { api, ApiError } from "../../lib/api";
import { ComposeDumpsEditor, DUMP_TEMPLATES } from "./compose-dumps-editor";

afterEach(cleanup);
let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.restoreAllMocks();
});
const show = (dumps: Array<{ service: string; dump: string; restore: string }>, services = ["db", "web"]) =>
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <ComposeDumpsEditor appId="a1" dumps={dumps} services={services} />
      </I18nProvider>
    </QueryClientProvider>,
  );

describe("ComposeDumpsEditor", () => {
  it("lists the stored dumps and saves the whole list", async () => {
    const put = vi.spyOn(api, "putComposeDumps").mockResolvedValue({ dumps: [] });
    show([{ service: "db", dump: "pg_dumpall -U postgres", restore: "psql -U postgres" }]);
    expect((screen.getByLabelText("Service") as HTMLInputElement).value).toBe("db");
    expect((screen.getByLabelText("Dump command") as HTMLInputElement).value).toBe("pg_dumpall -U postgres");
    fireEvent.click(screen.getByRole("button", { name: "Save database dumps" }));
    await waitFor(() => expect(put).toHaveBeenCalledWith("a1", [{ service: "db", dump: "pg_dumpall -U postgres", restore: "psql -U postgres" }]));
  });

  it("a template fills both commands from the container's own environment (no password is typed into Tugra)", () => {
    show([]);
    fireEvent.click(screen.getByRole("button", { name: "Add a database dump" }));
    fireEvent.change(screen.getByLabelText("Template"), { target: { value: "postgres" } });
    expect((screen.getByLabelText("Dump command") as HTMLInputElement).value).toBe(DUMP_TEMPLATES.postgres.dump);
    expect((screen.getByLabelText("Restore command") as HTMLInputElement).value).toBe(DUMP_TEMPLATES.postgres.restore);
    for (const t of Object.values(DUMP_TEMPLATES)) expect(`${t.dump} ${t.restore}`).not.toMatch(/\s-p[A-Za-z0-9]/); // never a literal password (-p"$VAR" only)
  });

  it("offers the services that mount the app's volumes, and shows the hub's reason when it refuses", async () => {
    vi.spyOn(api, "putComposeDumps").mockRejectedValue(new ApiError(400, "the compose file has no service named cache"));
    show([{ service: "cache", dump: "x", restore: "y" }]);
    expect([...document.querySelectorAll("datalist option")].map((o) => o.getAttribute("value"))).toEqual(["db", "web"]);
    fireEvent.click(screen.getByRole("button", { name: "Save database dumps" }));
    expect((await screen.findByRole("alert")).textContent).toContain("no service named cache");
  });

  it("removing every dump and saving turns them off", async () => {
    const put = vi.spyOn(api, "putComposeDumps").mockResolvedValue({ dumps: [] });
    show([{ service: "db", dump: "a", restore: "b" }]);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    fireEvent.click(screen.getByRole("button", { name: "Save database dumps" }));
    await waitFor(() => expect(put).toHaveBeenCalledWith("a1", []));
  });
});
