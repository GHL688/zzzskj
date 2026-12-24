import './globals.css';
import { Toaster } from 'sonner';
export const metadata = { title: '站长の空间' };

export default function RootLayout({ children }) {
  return (
    <html lang="zh-CN">
      <body>{children}<Toaster position="top-center" richColors closeButton duration={2000} /></body>
    </html>
  );
}