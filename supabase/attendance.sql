-- Jalankan di Supabase Dashboard -> SQL Editor -> New query -> Run
-- (setelah schema.sql yang sebelumnya). Aman dijalankan berulang kali.

-- 1. Konfigurasi server (satu baris). Hanya Edge Function (service role) yang bisa membacanya.
create table if not exists public.app_config (
  id              int primary key default 1 check (id = 1),
  office_lat      double precision not null,
  office_lng      double precision not null,
  radius_m        int  not null,
  max_accuracy_m  int  not null default 50,
  max_age_ms      int  not null default 60000,
  min_version     text not null default '1.0.0',
  updated_at      timestamptz not null default now()
);

alter table public.app_config enable row level security;
-- Tanpa policy = tidak ada akses dari aplikasi. Service role (Edge Function) mem-bypass RLS.

-- Koordinat kantor/kampus (harus sama dengan src/config/attendanceConfig.ts)
insert into public.app_config
  (id, office_lat, office_lng, radius_m, max_accuracy_m, max_age_ms, min_version)
values
  (1, -7.924785, 112.592543, 300, 50, 60000, '1.0.0')
on conflict (id) do update set
  office_lat     = excluded.office_lat,
  office_lng     = excluded.office_lng,
  radius_m       = excluded.radius_m,
  max_accuracy_m = excluded.max_accuracy_m,
  max_age_ms     = excluded.max_age_ms,
  min_version    = excluded.min_version,
  updated_at     = now();

-- 2. Tabel absensi
create table if not exists public.attendance (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users (id) on delete cascade,
  request_id      text not null,
  recorded_at     timestamptz not null default now(),
  -- tanggal absen menurut WIB, dipakai untuk aturan "1x per hari"
  attendance_date date generated always as ((recorded_at at time zone 'Asia/Jakarta')::date) stored,
  latitude        double precision not null,
  longitude       double precision not null,
  distance_m      real not null,
  accuracy_m      real,
  platform        text,
  app_version     text,
  constraint attendance_request_id_key unique (request_id),
  constraint attendance_user_day_key   unique (user_id, attendance_date)
);

create index if not exists attendance_user_recorded_idx
  on public.attendance (user_id, recorded_at desc);

-- 3. RLS: user hanya boleh MEMBACA absennya sendiri.
--    Tidak ada policy insert/update/delete -> aplikasi tidak bisa menulis langsung.
--    Satu-satunya jalan menambah absen adalah Edge Function check-in.
alter table public.attendance enable row level security;

drop policy if exists "baca absen sendiri" on public.attendance;
create policy "baca absen sendiri"
  on public.attendance for select
  using (auth.uid() = user_id);