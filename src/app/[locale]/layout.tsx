import { NextIntlClientProvider, hasLocale } from "next-intl";
import { notFound } from "next/navigation";
import { routing } from "@/i18n/routing";
import { NumberFormatProvider } from "@/lib/numberFormatContext";
import { getThousandSeparator } from "@/lib/numberFormatServer";

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export default async function LocaleLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;

  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }

  const messages = (await import(`../../../messages/${locale}.json`)).default;
  const thousandSeparator = await getThousandSeparator();

  return (
    <html lang={locale}>
      <body>
        <NextIntlClientProvider locale={locale} messages={messages}>
          <NumberFormatProvider separator={thousandSeparator}>{children}</NumberFormatProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
