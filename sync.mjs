import { createClient } from '@supabase/supabase-js';
import { chromium } from 'playwright';

const REMAX_URL = 'https://remax.com.tr/tr/danisman/41459-955/mesut-sabudak?tab=portfoylerim';

if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error('GitHub Secrets eksik: SUPABASE_URL veya SUPABASE_SERVICE_ROLE_KEY bulunamadı.');
}

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function extractPrice(text) {
  if (!text) return null;

  // 1) "3.450.000 TL", "3.450.000 ₺", "3,450,000 TRY"
  const afterMatch = text.match(/(\d{1,3}(?:[.,]\d{3})+|\d{4,9})\s*(?:TL|₺|TRY)\b/i);
  if (afterMatch) {
    const num = Number(afterMatch[1].replace(/[.,]/g, ''));
    if (num >= 1000) return num;
  }

  // 2) "₺ 3.450.000", "TL 3.450.000"
  const beforeMatch = text.match(/(?:₺|TL|TRY)\s*(\d{1,3}(?:[.,]\d{3})+|\d{4,9})/i);
  if (beforeMatch) {
    const num = Number(beforeMatch[1].replace(/[.,]/g, ''));
    if (num >= 1000) return num;
  }

  return null;
}

function parseListings(rawItems) {
  const listings = [];
  const seen = new Set();

  for (const item of rawItems) {
    const href = item.href || '';
    if (!href.includes('/portfoy/') && !href.includes('/ilan/')) continue;

    let fullUrl = href;
    try {
      fullUrl = new URL(href, 'https://remax.com.tr').href;
    } catch {
      continue;
    }

    const cleanPath = new URL(fullUrl).pathname;
    const parts = cleanPath.split('/').filter(Boolean);
    const externalId = parts[parts.length - 1];
    if (!externalId || seen.has(externalId) || externalId === 'portfoy' || externalId === 'portfoylerim') continue;
    seen.add(externalId);

    const cardText = (item.cardText || item.text || '').replace(/\s+/g, ' ').trim();
    const linkText = (item.text || '').replace(/\s+/g, ' ').trim();

    const price = extractPrice(cardText) ?? extractPrice(linkText);
    const roomMatch = cardText.match(/\b(\d\+\d)\b/);
    const areaMatch = cardText.match(/(\d{2,5})\s*m[²2]/i);

    const title = (linkText.length >= 6 ? linkText : cardText).slice(0, 140) || `RE/MAX Portföy #${externalId}`;

    listings.push({
      external_id: externalId,
      source: 'remax_sync',
      title,
      price,
      currency: 'TL',
      rooms: roomMatch ? roomMatch[1] : null,
      area_sqm: areaMatch ? `${areaMatch[1]} m²` : null,
      url: fullUrl,
      status: 'Aktif',
      last_synced_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });
  }

  return listings;
}

async function run() {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  let rawItems = [];
  let pageTitle = '';

  try {
    const page = await browser.newPage({
      locale: 'tr-TR',
      viewport: { width: 1280, height: 800 },
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
    });

    console.log('RE/MAX sayfası açılıyor...');
    await page.goto(REMAX_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(8000);

    pageTitle = await page.title();
    console.log('Sayfa başlığı:', pageTitle);

    rawItems = await page.evaluate(() => {
      const priceRe = /(?:TL|₺|TRY)/i;

      function getCardText(a) {
        let el = a;
        let best = a.innerText || a.textContent || '';

        for (let i = 0; i < 6; i++) {
          el = el.parentElement;
          if (!el) break;

          const text = (el.innerText || el.textContent || '').trim();
          // Tüm sayfayı yutmaması için sınır
          if (text.length > 1500) break;

          // Aynı kutu içinde birden fazla farklı ilan linki varsa dur
          const distinctListingLinks = new Set(
            Array.from(el.querySelectorAll('a[href]'))
              .map((l) => l.getAttribute('href') || '')
              .filter((h) => h.includes('/portfoy/') || h.includes('/ilan/'))
              .map((h) => h.split('?')[0])
          );
          if (distinctListingLinks.size > 1) break;

          best = text;
          if (priceRe.test(text)) break;
        }

        return best;
      }

      return Array.from(document.querySelectorAll('a[href]')).map((a) => ({
        href: a.getAttribute('href'),
        text: a.innerText || a.textContent || '',
        cardText: getCardText(a)
      }));
    });

    console.log('Sayfadaki toplam link sayısı:', rawItems.length);
  } finally {
    await browser.close();
  }

  const remoteListings = parseListings(rawItems);

  if (remoteListings.length === 0) {
    console.log('İlan ayrıştırılamadı (link formatı farklı olabilir veya bot engeli var). Silme yapılmadı.');
    return;
  }

  const withPriceCount = remoteListings.filter((x) => x.price !== null).length;
  console.log(`Toplam ilan: ${remoteListings.length}, Fiyatı yakalanan: ${withPriceCount}`);

  if (withPriceCount === 0) {
    const sample = rawItems.find((i) => i.href && (i.href.includes('/portfoy/') || i.href.includes('/ilan/')));
    console.log('Örnek kart metni:', sample ? (sample.cardText || sample.text).replace(/\s+/g, ' ').slice(0, 250) : 'yok');
  }

  const { error: upsertError } = await supabase
    .from('portfolios')
    .upsert(remoteListings, { onConflict: 'external_id' });
  if (upsertError) throw new Error(`Supabase ekleme/güncelleme hatası: ${upsertError.message}`);

  const remoteIds = new Set(remoteListings.map((i) => i.external_id));
  const { data: existing, error: fetchError } = await supabase
    .from('portfolios')
    .select('id, external_id')
    .eq('source', 'remax_sync');
  if (fetchError) throw new Error(`Supabase okuma hatası: ${fetchError.message}`);

  const toDeleteIds = (existing || [])
    .filter((row) => !remoteIds.has(row.external_id))
    .map((row) => row.id);

  if (toDeleteIds.length > 0) {
    const { error: deleteError } = await supabase
      .from('portfolios')
      .delete()
      .in('id', toDeleteIds);
    if (deleteError) throw new Error(`Supabase silme hatası: ${deleteError.message}`);
  }

  console.log(`BAŞARILI -> Senkronize edildi: ${remoteListings.length}, Silindi: ${toDeleteIds.length}`);
}

run().catch((err) => {
  console.error('HATA DETAYI:', err.message || err);
  process.exit(1);
});
