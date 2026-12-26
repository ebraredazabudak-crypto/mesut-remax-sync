import { createClient } from '@supabase/supabase-js';
import { chromium } from 'playwright';

const REMAX_URL = 'https://remax.com.tr/tr/danisman/41459-955/mesut-sabudak?tab=portfoylerim';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function parseListings(html) {
  const listings = [];
  const seen = new Set();
  const linkRegex = /href="(\/tr\/portfoy\/[^"#?]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match;

  while ((match = linkRegex.exec(html)) !== null) {
    const path = match[1];
    const externalId = path.split('/').filter(Boolean).pop();
    if (!externalId || seen.has(externalId)) continue;
    seen.add(externalId);

    const rawText = match[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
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
      url: `https://remax.com.tr${path}`,
      status: 'Aktif',
      last_synced_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });
  }
  return listings;
}

async function run() {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({
    locale: 'tr-TR',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
  });

  await page.goto(REMAX_URL, { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForTimeout(4000);
  const html = await page.content();
  await browser.close();

  const remoteListings = parseListings(html);

  if (remoteListings.length === 0) {
    console.log('İlan ayrıştırılamadı (link yapısı farklı olabilir). Silme yapılmadı.');
    return;
  }

  const { error: upsertError } = await supabase
    .from('portfolios')
    .upsert(remoteListings, { onConflict: 'external_id' });
  if (upsertError) throw upsertError;

  const remoteIds = new Set(remoteListings.map((i) => i.external_id));
  const { data: existing, error: fetchError } = await supabase
    .from('portfolios')
    .select('id, external_id')
    .eq('source', 'remax_sync');
  if (fetchError) throw fetchError;

  const toDeleteIds = (existing || [])
    .filter((row) => !remoteIds.has(row.external_id))
    .map((row) => row.id);

  if (toDeleteIds.length > 0) {
    const { error: deleteError } = await supabase
      .from('portfolios')
      .delete()
      .in('id', toDeleteIds);
    if (deleteError) throw deleteError;
  }

  console.log(`Senkronize edildi: ${remoteListings.length}, Silindi: ${toDeleteIds.length}`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
