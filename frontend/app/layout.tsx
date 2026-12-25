import type { Metadata } from "next";
import "./styles.css";
import "../styles/theme.css";
import { ThemeProvider } from "../components/ui/theme";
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
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        {/* 首次绘制前应用明确选择。系统模式由 CSS 实时跟随。 */}
        <script dangerouslySetInnerHTML={{ __html: `try{const m=localStorage.getItem("youpu-theme");if(m==="light"||m==="dark")document.documentElement.dataset.theme=m}catch{}` }} />
      </head>
      <body>
        <ThemeProvider>
          <MotionProvider>
            <TooltipProvider>
              <Suspense fallback={<AuthBootstrapScreen />}><AuthBoundary>
                <SettingsNavigation>{children}</SettingsNavigation>
              </AuthBoundary></Suspense>
            </TooltipProvider>
          </MotionProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
