import type { Metadata } from "next";
import "./styles.css";
import { AuthBoundary, AuthBootstrapScreen } from "../features/auth/auth";
import { TooltipProvider } from "../components/ui/tooltip";
import { MotionProvider } from "../components/ui/motion-provider";
import { Suspense, type ReactNode } from "react";
import { SettingsNavigation } from "../features/settings/settings-navigation";

export const metadata: Metadata = {
  metadataBase: new URL("https://fastyoupu.com"),
  title: "有谱 · 让每一次提问，都有上文。",
  description: "让每一次提问，都有上文。",
  referrer: "no-referrer",
};

export default function RootLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>
        <MotionProvider>
          <TooltipProvider>
            <Suspense fallback={<AuthBootstrapScreen />}><AuthBoundary>
              <SettingsNavigation>{children}</SettingsNavigation>
            </AuthBoundary></Suspense>
          </TooltipProvider>
        </MotionProvider>
      </body>
    </html>
  );
}
