import "./globals.css";
import type { ReactNode } from "react";

export const metadata = { title: "Chat with your documents", description: "Ask questions about your own documents, with sources." };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="bg-stone-50 text-stone-900 antialiased">{children}</body>
    </html>
  );
}
