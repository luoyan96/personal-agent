const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const path = require("node:path");
const test = require("node:test");

const client = path.resolve(__dirname, "../..");
const requireClient = createRequire(path.join(client, "package.json"));
const { chromium, expect } = requireClient("@playwright/test");
const esbuild = createRequire(requireClient.resolve("vite/package.json"))("esbuild");

// Use the production route tree and error UI. Synthetic screens make failures
// deterministic and measure whether Router keeps the session layout mounted.
const screens = new Map([
  [
    "@/layout/MainContentWrap",
    `
    import { Outlet } from "react-router-dom";
    export function MainContentWrap() { return <Outlet />; }
  `,
  ],
  [
    "@/layout/MainContentLayout",
    `
    import { useEffect } from "react";
    import { Link, Outlet } from "react-router-dom";
    export function MainContentLayout() {
      useEffect(() => {
        window.recoveryFixture.layoutMounts++;
        return () => { window.recoveryFixture.layoutUnmounts++; };
      }, []);
      return <><nav aria-label="Session navigation">
        <Link to="/chat">Chat</Link>
        <Link to="/chat/fixture?focus=new#latest" state={{ entry: "fixture" }}>Conversation</Link>
      </nav><Outlet /></>;
    }
  `,
  ],
  [
    "@/pages/chat",
    `
      import { Outlet, useLocation } from "react-router-dom";
    export function Chat() {
        const { pathname } = useLocation();
      if (window.recoveryFixture.failChat) throw new Error("Synthetic chat screen failure");
        return <><aside data-chat-path={pathname}>Conversation list</aside><Outlet /></>;
    }
  `,
  ],
  [
    "@/pages/chat/queryChat",
    `
    import { useLocation } from "react-router-dom";
    export function QueryChat() {
      const { state } = useLocation();
      if (window.recoveryFixture.failConversation) throw new Error("Synthetic conversation failure");
      return <div>Conversation content: {state?.entry}</div>;
    }
  `,
  ],
  [
    "@/pages/chat/EmptyChat",
    `export function EmptyChat() { return <div>Choose a conversation</div>; }`,
  ],
  [
    "@/pages/contact",
    `export function Contact() { return <div>Contacts content</div>; }`,
  ],
  ["./ContactRoutes", `export default [];`],
  ["@/research/square-feature", `export const squareEnabled = false;`],
]);

test("chat failures can be retried or left without reloading the document or session layout", async (t) => {
  const bundle = await esbuild.build({
    stdin: {
      contents: `
        import { createRoot } from "react-dom/client";
        import i18next from "i18next";
        import { initReactI18next } from "react-i18next";
        import { RouterProvider } from "react-router-dom";
        import translation from "./src/i18n/resources/en.json";
        import router from "./src/routes";
        i18next.use(initReactI18next).init({ lng: "en", resources: { en: { translation } } });
        window.recoveryFixture = { layoutMounts: 0, layoutUnmounts: 0, failChat: false, failConversation: false };
        createRoot(document.getElementById("root")).render(<RouterProvider router={router} />);
      `,
      loader: "tsx",
      resolveDir: client,
    },
    bundle: true,
    write: false,
    platform: "browser",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
    plugins: [
      {
        name: "synthetic-screens",
        setup(build) {
          build.onResolve({ filter: /^(@\/|\.\/ContactRoutes$)/ }, ({ path }) => ({
            path,
            namespace: "screen",
          }));
          build.onLoad({ filter: /.*/, namespace: "screen" }, ({ path }) => ({
            contents: screens.get(path) ?? "export {};",
            loader: "tsx",
            resolveDir: client,
          }));
        },
      },
    ],
  });
  const browser = await chromium.launch({
    channel: process.env.ACCEPTCAT_CHAT_UI_BROWSER || "msedge",
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  let documentLoads = 0;
  await page.route("http://chat-recovery.test/**", (route) => {
    if (new URL(route.request().url()).pathname === "/fixture.js") {
      return route.fulfill({
        contentType: "text/javascript",
        body: bundle.outputFiles[0].text,
      });
    }
    if (route.request().resourceType() === "document") documentLoads++;
    return route.fulfill({
      contentType: "text/html",
      body: '<div id="root"></div><script src="/fixture.js"></script>',
    });
  });

  const sessionNavigation = page.getByRole("navigation", {
    name: "Session navigation",
  });
  const retry = page.getByRole("button", { name: "Retry" });
  const alert = page.getByRole("alert");
  await page.goto("http://chat-recovery.test/#/chat");
  await expect(page.getByText("Choose a conversation")).toBeVisible();
  await page.evaluate(() => {
    window.recoveryFixture.failConversation = true;
  });
  await sessionNavigation
    .getByRole("link", { name: "Conversation", exact: true })
    .click();
  await expect(alert).toContainText("Chat is temporarily unavailable");
  await expect(page.getByText("Conversation list")).toBeVisible();
  await retry.click();
  await expect(alert).toBeVisible();
  await page.evaluate(() => {
    window.recoveryFixture.failConversation = false;
  });
  await retry.click();
  await expect(page.getByText("Conversation content: fixture")).toBeVisible();
  await expect(page).toHaveURL(
    "http://chat-recovery.test/#/chat/fixture?focus=new#latest",
  );

  await sessionNavigation.getByRole("link", { name: "Chat", exact: true }).click();
  await page.evaluate(() => {
    window.recoveryFixture.failConversation = true;
  });
  await sessionNavigation
    .getByRole("link", { name: "Conversation", exact: true })
    .click();
  await page.getByRole("button", { name: "Back to conversations" }).click();
  await expect(page.getByText("Choose a conversation")).toBeVisible();

  await page.evaluate(() => {
    window.recoveryFixture.failChat = true;
  });
  await sessionNavigation
    .getByRole("link", { name: "Conversation", exact: true })
    .click();
  await expect(alert).toBeVisible();
  await expect(page.getByText("Conversation list")).toHaveCount(0);
  await page.evaluate(() => {
    window.recoveryFixture.failChat = false;
    window.recoveryFixture.failConversation = false;
  });
  await retry.click();
  await expect(page.getByText("Conversation content: fixture")).toBeVisible();
  await page.evaluate(() => {
    window.recoveryFixture.failChat = true;
  });
  await sessionNavigation.getByRole("link", { name: "Chat", exact: true }).click();
  await page.getByRole("button", { name: "Open contacts" }).click();
  await expect(page.getByText("Contacts content")).toBeVisible();
  await expect(sessionNavigation).toBeVisible();
  const { layoutMounts, layoutUnmounts } = await page.evaluate(
    () => window.recoveryFixture,
  );
  assert.deepEqual(
    { layoutMounts, layoutUnmounts, documentLoads },
    { layoutMounts: 1, layoutUnmounts: 0, documentLoads: 1 },
  );
});
