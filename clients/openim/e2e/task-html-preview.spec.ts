import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import ts from "typescript";

const previewModule = ts.transpileModule(
  readFileSync(join(__dirname, "../src/research/task-html-preview.ts"), "utf8"),
  {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  },
).outputText;

async function preview(page: Page, html: string) {
  const host = "https://workbench.invalid/";
  await page.route(host, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Preview host</title>",
    }),
  );
  await page.goto(host);
  await page.evaluate(
    ({ source, module }) => {
      const exports: { buildTaskHtmlPreview?: (html: string) => string } = {};
      new Function("exports", module)(exports);
      const frame = document.createElement("iframe");
      frame.setAttribute("sandbox", "");
      frame.srcdoc = exports.buildTaskHtmlPreview!(source);
      document.body.append(frame);
    },
    { source: html, module: previewModule },
  );
  return page.frameLocator("iframe");
}

test("HTML preview keeps static content and styling inside an isolated frame", async ({
  page,
}) => {
  const frame = await preview(
    page,
    `
    <!doctype html><title>File title</title>
    <style>main > h1 { color: #12494c } @media (min-width: 1px) { p { font-weight: 700 } }</style>
    <main>
      <h1>实验记录</h1><p style="margin-left: 18px">第四轮</p>
      <table><tr><th colspan="2">样本</th></tr><tr><td>A</td><td>B</td></tr></table>
      <img alt="像素" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">
    </main>
  `,
  );
  const heading = frame.getByRole("heading", { name: "实验记录" });
  await expect(heading).toHaveCSS("color", "rgb(18, 73, 76)");
  await expect(frame.getByText("第四轮")).toHaveCSS("font-weight", "700");
  await expect(frame.getByText("第四轮")).toHaveCSS("margin-left", "18px");
  await expect(frame.getByRole("table")).toContainText("样本");
  await expect
    .poll(() =>
      frame
        .getByRole("img", { name: "像素" })
        .evaluate((img: HTMLImageElement) => img.naturalWidth),
    )
    .toBe(1);
  expect(
    await page
      .locator("iframe")
      .evaluate((iframe: HTMLIFrameElement) => iframe.contentDocument),
  ).toBeNull();
});

test("HTML preview drops resource loads, executable markup and navigation", async ({
  page,
}) => {
  const requested: string[] = [];
  await page.route("https://preview.invalid/**", async (route) => {
    requested.push(route.request().url());
    await route.abort();
  });
  const frame = await preview(
    page,
    `
    <base href="https://preview.invalid/">
    <meta http-equiv="refresh" content="0;url=https://preview.invalid/refresh">
    <link rel="stylesheet" href="https://preview.invalid/theme.css">
    <style>@import "https://preview.invalid/import.css"; p { background-image: url(https://preview.invalid/image.png) }</style>
    <script>document.body.textContent = "Unexpected script"</script>
    <svg><image href="https://preview.invalid/svg.png" /></svg>
    <iframe src="https://preview.invalid/child"></iframe>
    <img src="https://preview.invalid/remote.png" srcset="https://preview.invalid/other.png" alt="图片">
    <img src="data:image/svg+xml,%3Csvg%3E" alt="向量图">
    <form action="https://preview.invalid/submit"><button>提交</button></form>
    <p style="background:url(https://preview.invalid/inline.png)" onclick="document.body.textContent='Unexpected event'">
      <a href="https://preview.invalid/out" download ping="https://preview.invalid/ping">链接</a>
    </p>
  `,
  );
  await expect(frame.getByText("提交")).toBeVisible();
  await expect(
    frame.locator(
      "script, base, link, form, svg, iframe, [onclick], [href], [src], [srcset]",
    ),
  ).toHaveCount(0);
  await expect(frame.locator("p")).toHaveCSS("background-image", "none");
  await frame.getByText("链接").click();
  await expect(frame.getByText("链接")).toBeVisible();
  expect(requested).toEqual([]);
});
