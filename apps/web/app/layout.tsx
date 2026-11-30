import type { Metadata, Viewport } from "next";
import Shell from "@/components/Shell";
import DesktopUpdate from "@/components/DesktopUpdate";
import "./globals.css";
import "./workspace.css";

export const metadata: Metadata = {
  title: "知乎答主助手",
  description: "垂直领域答主的问题筛选、资料核查与回答编辑",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#f6f8fa",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>
        <Shell>{children}</Shell>
        <DesktopUpdate />
      </body>
    </html>
  );
}
