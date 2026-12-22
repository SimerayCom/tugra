import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { I18nProvider } from "../../i18n/provider";
import { ConnectionStatus } from "./connection-test";
import type { ImportRemoteKind } from "../../lib/types";

afterEach(cleanup);

describe("ConnectionStatus", () => {
  it.each<[ImportRemoteKind, string]>([
    ["coolify", "move-from-coolify"],
    ["dokploy", "move-from-dokploy"],
    ["caprover", "move-from-caprover"],
  ])("a failed %s connection points at that source's own guide", (kind, page) => {
    const { container } = render(
      <I18nProvider>
        <ConnectionStatus test={{ status: "idle" }} connectError={new Error("refused")} source={kind} kind={kind} />
      </I18nProvider>,
    );
    expect(container.querySelector("a")?.getAttribute("href")).toBe(`https://tugra.io/docs/${page}`);
  });
});
