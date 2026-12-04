import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { EnvRawEditor } from "./env-raw-editor";
import { lintDotenv } from "../lib/dotenv-lint";

afterEach(cleanup);

describe("EnvRawEditor", () => {
  it("numbers the lines and writes each problem on its own line", () => {
    const text = "A=1\nNOEQ\nA=2";
    render(
      <I18nProvider>
        <EnvRawEditor value={text} onChange={() => {}} issues={lintDotenv(text)} label="Raw env" />
      </I18nProvider>,
    );
    expect(screen.getByLabelText("Raw env").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("3")).toBeTruthy();
    expect(screen.getByText(/no = sign/)).toBeTruthy();
    expect(screen.getByText(/"A" is already set above/)).toBeTruthy();
  });
});
