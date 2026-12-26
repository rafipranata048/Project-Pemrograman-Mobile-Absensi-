// Edge Function: check-in
// Validasi absen di SERVER. Klien tidak dipercaya.
// @ts-nocheck  (file ini berjalan di Deno/Supabase, bukan di React Native)
// Urutan: login -> versi (426) -> jarak -> mock/akurasi -> data basi -> simpan (1x per hari).
import { createClient } from 'npm:@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
  
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });

const fail = (reason: string, message: string, status = 200, extra: Record<string, unknown> = {}) =>
  json({ ok: false, reason, message, ...extra }, status);

function compareVersion(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return fail('SERVER_ERROR', 'Method not allowed.', 405);

  const url = Deno.env.get('SUPABASE_URL')!;
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

  // 1. Siapa pengirimnya? Identitas diambil dari token, BUKAN dari body.
  const authHeader = req.headers.get('Authorization');
  if (!authHeader) return fail('UNAUTHORIZED', 'Belum login.', 401);

  const userClient = createClient(url, anonKey, { global: { headers: { Authorization: authHeader } } });
  const { data: userData, error: userErr } = await userClient.auth.getUser();
  if (userErr || !userData?.user) return fail('UNAUTHORIZED', 'Sesi login tidak valid. Masuk ulang.', 401);
  const user = userData.user;

  // 2. Validasi bentuk data
  let p: any;
  try {
    p = await req.json();
  } catch {
    return fail('SERVER_ERROR', 'Data tidak valid.', 400);
  }
  if (
    !isNum(p?.latitude) || p.latitude < -90 || p.latitude > 90 ||
    !isNum(p?.longitude) || p.longitude < -180 || p.longitude > 180 ||
    !isNum(p?.accuracy) || p.accuracy < 0 ||
    !isNum(p?.timestamp) ||
    typeof p?.request_id !== 'string' || p.request_id.length < 8 || p.request_id.length > 100
  ) {
    return fail('SERVER_ERROR', 'Data tidak valid.', 400);
  }
  const appVersion = typeof p.app_version === 'string' ? p.app_version : '0.0.0';
  const platform = typeof p.platform === 'string' ? p.platform.slice(0, 20) : null;

  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

  // 3. Konfigurasi dari database
  const { data: cfg, error: cfgErr } = await admin.from('app_config').select('*').eq('id', 1).single();
  if (cfgErr || !cfg) return fail('SERVER_ERROR', 'Konfigurasi server belum siap.', 500);

  // 4. Idempotensi: request_id yang sama (mis. retry karena jaringan putus) -> hasil yang sama
  const { data: existing } = await admin
    .from('attendance')
    .select('user_id, recorded_at, distance_m')
    .eq('request_id', p.request_id)
    .maybeSingle();
  if (existing) {
    if (existing.user_id !== user.id) return fail('SERVER_ERROR', 'Permintaan tidak valid.', 400);
    return json({ ok: true, distance: existing.distance_m, recordedAt: existing.recorded_at });
  }

  // 5. Versi aplikasi >= min_version? Jika tidak: HTTP 426 Upgrade Required
  if (compareVersion(appVersion, cfg.min_version) < 0) {
    return fail(
      'VERSION_426',
      `Versi ${appVersion} tidak didukung lagi (minimum ${cfg.min_version}). Update aplikasi dulu.`,
      426,
    );
  }

  // 6. Jarak dihitung ulang di server
  const distance = distanceMeters(p.latitude, p.longitude, cfg.office_lat, cfg.office_lng);
  if (distance > cfg.radius_m) {
    return fail('OUTSIDE_RADIUS', 'Posisi di luar radius absen.', 200, { distance });
  }

  // 7. Lokasi palsu dan akurasi
  if (p.mocked === true) return fail('MOCK', 'Terdeteksi lokasi palsu.');
  if (p.accuracy > cfg.max_accuracy_m) return fail('LOW_ACCURACY', 'Akurasi GPS terlalu rendah.');

  // 8. Data GPS tidak boleh basi (dibandingkan dengan jam SERVER)
  if (Math.abs(Date.now() - p.timestamp) > cfg.max_age_ms) {
    return fail('STALE', 'Data lokasi kedaluwarsa. Perbarui lokasi lalu coba lagi.');
  }

  // 9. Simpan. Waktu absen = jam server (default now()). 1x per hari dijaga oleh unique constraint.
  const { data: row, error: insErr } = await admin
    .from('attendance')
    .insert({
      user_id: user.id,
      request_id: p.request_id,
      latitude: p.latitude,
      longitude: p.longitude,
      distance_m: distance,
      accuracy_m: p.accuracy,
      platform,
      app_version: appVersion,
    })
    .select('recorded_at, distance_m')
    .single();

  if (insErr) {
    if (insErr.code === '23505') {
      if ((insErr.message ?? '').includes('attendance_user_day_key')) {
        return fail('ALREADY', 'Kamu sudah absen hari ini.');
      }
      // request_id bentrok karena dua request bersamaan -> ambil yang sudah tersimpan
      const { data: again } = await admin
        .from('attendance')
        .select('recorded_at, distance_m')
        .eq('request_id', p.request_id)
        .eq('user_id', user.id)
        .maybeSingle();
      if (again) return json({ ok: true, distance: again.distance_m, recordedAt: again.recorded_at });
    }
    console.error('insert attendance error', insErr);
    return fail('SERVER_ERROR', 'Gagal menyimpan absen. Coba lagi.', 500);
  }

  return json({ ok: true, distance: row.distance_m, recordedAt: row.recorded_at });
});
