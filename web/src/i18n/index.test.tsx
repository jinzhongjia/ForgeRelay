import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { placeholderNames } from "../../../src/i18n/core/messages";
import { I18nProvider, useI18n } from "./index";
import { en, zhCN } from "./catalogs";
import type { TranslationKey } from "./catalogs/en";

afterEach(() => cleanup());

describe("panel i18n catalogs", () => {
  it("has identical keys and interpolation-placeholder parity in English and Chinese", () => {
    const englishKeys = Object.keys(en).sort();
    expect(Object.keys(zhCN).sort()).toEqual(englishKeys);
    const validPluralCategories = new Set(["zero", "one", "two", "few", "many", "other"]);
    for (const key of englishKeys as TranslationKey[]) {
      expect(zhCN[key]).not.toBeUndefined();
      expect(placeholderNames(zhCN[key])).toEqual(placeholderNames(en[key]));
      for (const value of [en[key], zhCN[key]]) {
        if (typeof value === "string") {
          expect(value.trim(), key).not.toBe("");
        } else {
          const categories = Object.keys(value);
          expect(categories.length).toBeGreaterThan(0);
          expect(categories.every((category) => validPluralCategories.has(category))).toBe(true);
          for (const category of categories) {
            const leaf = value[category as keyof typeof value];
            expect(typeof leaf).toBe("string");
            expect((leaf ?? "").trim(), `${key}.${category}`).not.toBe("");
          }
        }
      }
      if (typeof en[key] !== "string") expect(en[key].other).toBeDefined();
    }
  });
});

function Probe() {
  const i18n = useI18n();
  return (
    <>
      <output data-testid="probe">{i18n.t("nav.account")}</output>
      <button type="button" data-testid="zh" onClick={() => i18n.setLocale("zh-CN")}>
        zh
      </button>
      <button
        type="button"
        data-testid="server-en"
        onClick={() =>
          i18n.applyServerI18n({
            panelPreference: "en",
            githubLocale: "en",
            resolvedPanelLocale: "en",
            availableLocales: ["en", "zh-CN"],
          })
        }
      >
        server
      </button>
      <button type="button" data-testid="pref-en" onClick={() => i18n.setPanelPreference("en")}>
        pref
      </button>
    </>
  );
}

describe("I18nProvider", () => {
  it("switches language without a reload and keeps manual choice until an explicit preference", () => {
    render(() => (
      <I18nProvider>
        <Probe />
      </I18nProvider>
    ));

    expect(screen.getByTestId("probe").textContent).toBe("Account & security");
    expect(document.documentElement.lang).toBe("en");

    fireEvent.click(screen.getByTestId("zh"));
    expect(screen.getByTestId("probe").textContent).toBe("账户与安全");
    expect(document.documentElement.lang).toBe("zh-CN");

    // Server bootstraps must not silently erase a pre-login manual choice.
    fireEvent.click(screen.getByTestId("server-en"));
    expect(screen.getByTestId("probe").textContent).toBe("账户与安全");

    // Saving a concrete preference is explicit and does switch immediately.
    fireEvent.click(screen.getByTestId("pref-en"));
    expect(screen.getByTestId("probe").textContent).toBe("Account & security");
    expect(document.documentElement.lang).toBe("en");
  });

  it("follows browser language changes while the panel preference is system", () => {
    Object.defineProperty(window.navigator, "languages", { configurable: true, value: ["zh-CN"] });
    render(() => (
      <I18nProvider>
        <Probe />
      </I18nProvider>
    ));
    expect(screen.getByTestId("probe").textContent).toBe("账户与安全");

    Object.defineProperty(window.navigator, "languages", { configurable: true, value: ["en-US"] });
    window.dispatchEvent(new Event("languagechange"));
    expect(screen.getByTestId("probe").textContent).toBe("Account & security");
    expect(document.documentElement.lang).toBe("en");
  });
});
