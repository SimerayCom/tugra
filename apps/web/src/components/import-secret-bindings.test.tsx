import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nProvider } from "../i18n/provider";
import { ImportSecretBindings } from "./import-secret-bindings";
import type { SecretProvider } from "../lib/types";

afterEach(cleanup);

const stores = [{ id: "p1", name: "Team vault", kind: "vault" }] as unknown as SecretProvider[];

function mount(props: Partial<Parameters<typeof ImportSecretBindings>[0]> = {}) {
  const onSecret = vi.fn();
  const onPassword = vi.fn();
  const view = render(
    <I18nProvider>
      <ImportSecretBindings idBase="r1" kind="app" envKeys={["API_KEY", "PLAIN"]} stores={stores} onSecret={onSecret} onPassword={onPassword} {...props} />
    </I18nProvider>,
  );
  return { ...view, onSecret, onPassword };
}

describe("ImportSecretBindings", () => {
  it("binds a variable of the source to a location in a store", () => {
    const { onSecret } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Read a variable from a secret store" }));
    fireEvent.change(screen.getByLabelText("Location in the store"), { target: { value: "secret/web#API_KEY" } });
    fireEvent.click(screen.getByRole("button", { name: "Use secret store" }));
    expect(onSecret).toHaveBeenCalledWith("API_KEY", { providerId: "p1", remoteKey: "secret/web#API_KEY" });
  });

  it("lists what is bound and lets it be copied again", () => {
    const { onSecret } = mount({ entry: { secrets: { API_KEY: { providerId: "p1", remoteKey: "secret/web#API_KEY" } } } });
    expect(screen.getByText("API_KEY: read from Team vault at secret/web#API_KEY")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Copy API_KEY instead" }));
    expect(onSecret).toHaveBeenCalledWith("API_KEY", null);
  });

  it("shows nothing without a store to read from", () => {
    const { container } = mount({ stores: [] });
    expect(container.textContent).toBe("");
  });
});
