import { createHashRouter, Navigate } from "react-router-dom";

import { MainContentLayout } from "@/layout/MainContentLayout";
import { MainContentWrap } from "@/layout/MainContentWrap";
import { EmptyChat } from "@/pages/chat/EmptyChat";
import { QueryChat } from "@/pages/chat/queryChat";
import { squareEnabled } from "@/research/square-feature";

import ChatErrorElement from "./ChatErrorElement";
import contactRoutes from "./ContactRoutes";
import GlobalErrorElement from "./GlobalErrorElement";

const router = createHashRouter([
  {
    path: "/",
    element: <MainContentWrap />,
    errorElement: <GlobalErrorElement />,
    children: [
      {
        path: "/",
        element: <MainContentLayout />,
        children: [
          {
            path: "/chat",
            errorElement: <ChatErrorElement />,
            async lazy() {
              const { Chat } = await import("@/pages/chat");
              return { Component: Chat };
            },
            children: [
              {
                index: true,
                element: <EmptyChat />,
              },
              {
                path: ":conversationID",
                element: <QueryChat />,
                errorElement: <ChatErrorElement conversation />,
              },
            ],
          },
          {
            path: "contact",
            async lazy() {
              const { Contact } = await import("@/pages/contact");
              return { Component: Contact };
            },
            children: contactRoutes,
          },
          {
            path: "dsh",
            async lazy() {
              const { LocalDshPage } = await import("@/research/LocalDshPage");
              return { Component: LocalDshPage };
            },
          },
          {
            path: "workbench",
            async lazy() {
              const { DesktopWorkbench } = await import("@/research/DesktopWorkbench");
              return { Component: DesktopWorkbench };
            },
          },
          {
            path: "me",
            async lazy() {
              const { MyWorkspace } = await import("@/research/MyWorkspace");
              return { Component: MyWorkspace };
            },
          },
          {
            path: "library",
            async lazy() {
              const { LibraryWorkspace } = await import("@/research/LibraryWorkspace");
              return { Component: LibraryWorkspace };
            },
          },
          {
            path: "square/*",
            ...(squareEnabled
              ? {
                  async lazy() {
                    const { CapabilitySquare } = await import("@/research/CapabilitySquare");
                    return { Component: CapabilitySquare };
                  },
                }
              : { element: <Navigate to="/library" replace /> }),
          },
        ],
      },
      {
        path: "login",
        async lazy() {
          const { Login } = await import("@/pages/login");
          return { Component: Login };
        },
      },
    ],
  },
  ...(import.meta.env.DEV ? [{
    path: "/dev-preview",
    async lazy() {
      const { default: Component } = await import("@/pages/DevPreview");
      return { Component };
    },
  }] : []),
]);

export default router;
