import { describe, expect, it } from "vitest";
import { escapeHtml, html, layout, raw } from "./html";

describe("escapeHtml / html", () => {
  it("escapes markup-significant characters", () => {
    expect(escapeHtml(`<script>alert("x")</script>`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;",
    );
    expect(escapeHtml("a & b 'c'")).toBe("a &amp; b &#39;c&#39;");
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(undefined)).toBe("");
    expect(escapeHtml(42)).toBe("42");
  });

  it("html escapes interpolations by default and honors raw()", () => {
    const evil = "<script>alert(1)</script>";
    expect(html`<p>${evil}</p>`).toBe("<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>");
    expect(html`<p>${raw(evil)}</p>`).toBe(`<p>${evil}</p>`);
    expect(html`<p>${null}${undefined}</p>`).toBe("<p></p>");
  });

  it("html flattens arrays, escaping each item unless raw", () => {
    expect(html`<ul>${["<a>", raw("<b>ok</b>")]}</ul>`).toBe(
      "<ul>&lt;a&gt;<b>ok</b></ul>",
    );
  });
});

describe("layout", () => {
  it("renders a full document with the Chinese nav and marks the active page", () => {
    const page = layout("设备", "<p>hi</p>", "devices");
    expect(page).toContain("<!doctype html>");
    expect(page).toContain('<html lang="zh-CN">');
    expect(page).toContain("<title>设备 · ForgeRelay</title>");
    for (const label of ["首页", "设备", "GitHub", "配置", "模拟器", "活动", "未匹配", "系统"]) {
      expect(page).toContain(label);
    }
    expect(page).toContain('href="/panel/devices" class="active"');
    expect(page).toContain("<p>hi</p>");
  });

  it("accepts an href or a path as the active-nav argument", () => {
    expect(layout("t", "b", "/panel/config")).toContain('href="/panel/config" class="active"');
    expect(layout("t", "b", "/panel/activity/run-1")).toContain(
      'href="/panel/activity" class="active"',
    );
    expect(layout("t", "b", "配置")).toContain('href="/panel/config" class="active"');
  });

  it("escapes the title", () => {
    expect(layout("<script>x</script>", "b", "home")).toContain(
      "<title>&lt;script&gt;x&lt;/script&gt; · ForgeRelay</title>",
    );
  });
});
