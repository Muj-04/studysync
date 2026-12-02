import type { Metadata, Viewport } from "next";
import { Geist_Mono } from "next/font/google";
import "./globals.css";
import { LanguageProvider } from "@/contexts/LanguageContext";
import '@/lib/env'; // validate required env vars on cold-start

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "StudySync",
  description: "Your personal PDF study workspace — annotate, record, and focus.",
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 5,
  userScalable: true,
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${geistMono.variable} h-full`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: `(function(){
var S=function(s){return String(s).replace(/[^\\x00-\\x7f]/g,'')};
var HA=Headers.prototype.append,HS=Headers.prototype.set;
Headers.prototype.append=function(k,v){return HA.call(this,S(k),S(v))};
Headers.prototype.set=function(k,v){return HS.call(this,S(k),S(v))};
})()` }} />
        {/* Prevent flash of wrong theme / accent / font-size / colors on load */}
        <script dangerouslySetInnerHTML={{ __html: `try{
var r=document.documentElement;
var g=function(k){try{var v=localStorage.getItem(k);return v?JSON.parse(v):null}catch(e){return null}};
var t=g('studysync_theme')||localStorage.getItem('theme');
if(t==='light')r.setAttribute('data-theme','light');
/* Accent, background and sidebar colours are fixed to the brand palette; drop old saved choices. */
['studysync_accent_color','studysync_bg_color','studysync_sidebar_color'].forEach(function(k){try{localStorage.removeItem(k)}catch(e){}});
var fs=g('studysync_font_size');
if(fs==='small')document.body&&(document.body.style.fontSize='11px');
if(fs==='large')document.body&&(document.body.style.fontSize='16px');
var FF={'default':"'Geist','Inter',system-ui,sans-serif",'serif':"Georgia,'Times New Roman',serif",'mono':"'JetBrains Mono','Fira Code',Consolas,monospace"};
var ff=g('studysync_font_family');
if(ff&&FF[ff])r.style.setProperty('--font-body',FF[ff]);
var ln=g('studysync_language');if(ln==='ar'){r.setAttribute('lang','ar');r.setAttribute('dir','rtl');}
}catch(e){}` }} />
        {/* Geist — primary UI font */}
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Geist:wght@300;400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap"
          rel="stylesheet"
        />
        {/* Boxicons — used on login page */}
        <link
          rel="stylesheet"
          href="https://unpkg.com/boxicons@2.1.4/css/boxicons.min.css"
        />
        {/* PWA */}
        <link rel="manifest" href="/manifest.json" />
        <meta name="theme-color" content="#0f0f0f" />
        <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png" />
        <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
        <script dangerouslySetInnerHTML={{ __html: `if('serviceWorker'in navigator)navigator.serviceWorker.register('/sw.js').catch(function(){});` }} />
      </head>
      <body className="min-h-full flex flex-col antialiased" suppressHydrationWarning>
        <LanguageProvider>{children}</LanguageProvider>
      </body>
    </html>
  );
}
