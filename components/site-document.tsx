import { resolvePhotoShareLocale } from '@/lib/photoShareI18n'
import { headers } from 'next/headers'
import { resolveLocale } from '@/lib/i18n'
import { isRTLTeamspaceLocale } from '@/lib/teamspace/translations'
import type { Metadata } from 'next'
import { Geist, Geist_Mono } from 'next/font/google'
import '@/app/globals.css'

const geistSans = Geist({ variable: '--font-geist-sans', subsets: ['latin'] })
const geistMono = Geist_Mono({
  variable: '--font-geist-mono',
  subsets: ['latin'],
})

export const siteMetadata: Metadata = {
  title: 'timeprint.net',
  description: 'Timeprint TeamSpace',
  generator: 'timeprint.net',
  icons: {
    icon: [{ url: '/favicon-transparent.png?v=3', type: 'image/png', sizes: '80x80' }],
    shortcut: [{ url: '/favicon-transparent.png?v=3', type: 'image/png' }],
    apple: [{ url: '/logo.png?v=2', type: 'image/png' }],
  },
}

export async function SiteDocument({
  children,
  analytics,
  verification,
}: Readonly<{
  children: React.ReactNode
  analytics?: React.ReactNode
  verification?: boolean
}>) {
  const request = await headers()
  const publicLocale = request.get("x-timeprint-page-locale")
  const preferred = publicLocale || request.get("accept-language") || "en"
  const locale = verification ? resolvePhotoShareLocale(preferred) : publicLocale === null ? "en" : resolveLocale(preferred)
  return (
    <html lang={locale} dir={isRTLTeamspaceLocale(locale) ? "rtl" : "ltr"} className={`${geistSans.variable} ${geistMono.variable} bg-background`}>
      <body className="font-sans antialiased">
        {children}
        {analytics}
      </body>
    </html>
  )
}
