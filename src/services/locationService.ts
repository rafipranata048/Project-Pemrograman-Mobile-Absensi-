import * as Location from 'expo-location';
import { Platform } from 'react-native';
import { LOCATION_RULES } from '../config/attendanceConfig';

export type LocationErrorCode =
  | 'OS_UNSUPPORTED'
  | 'SERVICES_OFF'
  | 'PERMISSION_DENIED'
  | 'PERMISSION_BLOCKED'
  | 'TIMEOUT'
  | 'LOW_ACCURACY'
  | 'MOCK_LOCATION';

export class LocationError extends Error {
  constructor(public code: LocationErrorCode, message: string) {
    super(message);
  }
}

function assertOsSupported() {
  if (Platform.OS === 'android' && Number(Platform.Version) < LOCATION_RULES.MIN_ANDROID_API) {
    throw new LocationError('OS_UNSUPPORTED', 'Versi Android terlalu lama untuk fitur absen.');
  }
}

async function ensureForegroundPermission() {
  const enabled = await Location.hasServicesEnabledAsync();
  if (!enabled) {
    throw new LocationError('SERVICES_OFF', 'GPS perangkat mati. Aktifkan GPS lalu coba lagi.');
  }

  let perm = await Location.getForegroundPermissionsAsync();
  if (perm.status !== 'granted') {
    // Android: setelah ditolak 2x, canAskAgain = false -> harus lewat Pengaturan
    if (!perm.canAskAgain) {
      throw new LocationError('PERMISSION_BLOCKED', 'Izin lokasi diblokir. Aktifkan lewat Pengaturan.');
    }
    perm = await Location.requestForegroundPermissionsAsync();
    if (perm.status !== 'granted') {
      throw new LocationError(
        perm.canAskAgain ? 'PERMISSION_DENIED' : 'PERMISSION_BLOCKED',
        'Izin lokasi diperlukan untuk absen.'
      );
    }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new LocationError('TIMEOUT', 'GPS terlalu lama merespons.')), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); }
    );
  });
}

const accOf = (l: Location.LocationObject) => l.coords.accuracy ?? Number.POSITIVE_INFINITY;

export async function getVerifiedLocation(): Promise<Location.LocationObject> {
  assertOsSupported();
  await ensureForegroundPermission();

  let best: Location.LocationObject | null = null;

  for (let i = 0; i < LOCATION_RULES.MAX_ATTEMPTS; i++) {
    const loc = await withTimeout(
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }),
      LOCATION_RULES.TIMEOUT_MS
    );

    // Android menyediakan flag `mocked`. iOS tidak, jadi server wajib validasi ulang.
    if (loc.mocked) {
      throw new LocationError('MOCK_LOCATION', 'Terdeteksi lokasi palsu (fake GPS).');
    }

    if (!best || accOf(loc) < accOf(best)) best = loc;
    if (accOf(best) <= LOCATION_RULES.MAX_ACCURACY_M) return best;
  }

  throw new LocationError(
    'LOW_ACCURACY',
    `Akurasi GPS rendah (±${Math.round(accOf(best!))} m). Pindah ke area terbuka lalu coba lagi.`
  );
}