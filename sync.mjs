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

function parseListings(rawLinks) {
  const listings = [];
  const seen = new Set();

  for (const item of rawLinks) {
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

    const rawText = (item.text || '').replace(/\s+/g, ' ').trim();
    const priceMatch = rawText.match(/(\d{1,3}(?:\.\d{3})+)\s*TL/i);
    const roomMatch = rawText.match(/\b(\d\+\d)\b/);
    const areaMatch = rawText.match(/(\d{2,4})\s*m[²2]/i);

    listings.push({
      external_id: externalId,
      source: 'remax_sync',
      title: rawText.slice(0, 140) || `RE/MAX Portföy #${externalId}`,
      price: priceMatch ? Number(priceMatch[1].replace(/\./g, '')) : null,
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

  let rawLinks = [];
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

    // Sayfanın ve portföy kartlarının yüklenmesi için bekle
    await page.waitForTimeout(8000);
    pageTitle = await page.title();
    console.log('Sayfa başlığı:', pageTitle);

    rawLinks = await page.evaluate(() =>
      Array.from(document.querySelectorAll('a[href]')).map((a) => ({
        href: a.getAttribute('href'),
        text: a.innerText || a.textContent || ''
      }))
    );
    console.log('Sayfadaki toplam link sayısı:', rawLinks.length);
  } finally {
    await browser.close();
  }

  const remoteListings = parseListings(rawLinks);

  if (remoteListings.length === 0) {
    console.log('İlan ayrıştırılamadı (link formatı farklı olabilir veya bot engeli var). Silme yapılmadı.');
    console.log(
      'Örnek linkler:',
      rawLinks
        .map((l) => l.href)
        .filter((h) => h && h.includes('portfoy'))
        .slice(0, 10)
    );
    return;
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
