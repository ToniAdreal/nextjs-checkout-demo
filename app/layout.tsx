import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Cartline — Next.js checkout demo",
  description: "Full-stack Next.js demo: credential auth, cart, mock-PSP checkout with signed callbacks.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
