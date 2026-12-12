/* 도면 단위($INSUNITS)에 맞춘 거리 표시 */

// $INSUNITS 코드 → { 단위 이름, 미터 환산 계수 }
const UNITS = {
  0: { name: '', toMeter: 1, unitless: true },
  1: { name: 'in', toMeter: 0.0254 },
  2: { name: 'ft', toMeter: 0.3048 },
  3: { name: 'mi', toMeter: 1609.344 },
  4: { name: 'mm', toMeter: 0.001 },
  5: { name: 'cm', toMeter: 0.01 },
  6: { name: 'm', toMeter: 1 },
  7: { name: 'km', toMeter: 1000 },
  8: { name: 'µin', toMeter: 2.54e-8 },
  9: { name: 'mil', toMeter: 2.54e-5 },
  10: { name: 'yd', toMeter: 0.9144 },
  14: { name: 'dm', toMeter: 0.1 },
  15: { name: 'dam', toMeter: 10 },
  16: { name: 'hm', toMeter: 100 },
};

export function unitInfo(insunits) {
  return UNITS[insunits] ?? UNITS[0];
}

function comma(n, digits) {
  return n.toLocaleString('ko-KR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/**
 * 도면 단위 값 → 사람이 읽기 쉬운 거리 문자열.
 * 예) mm 도면 3200 → "3.200 m"
 */
export function formatDistance(value, insunits) {
  const u = unitInfo(insunits);
  if (u.unitless) {
    const abs = Math.abs(value);
    const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
    return comma(value, digits) + ' 도면단위';
  }
  if (u.name === 'mm') {
    const mm = Math.abs(value);
    if (mm >= 1000) return comma(value / 1000, 3) + ' m';
    if (mm >= 10) return comma(value, 0) + ' mm';
    return comma(value, 1) + ' mm';
  }
  if (u.name === 'm' || u.name === 'km') {
    const abs = Math.abs(value);
    const digits = abs >= 1000 ? 0 : abs >= 10 ? 2 : 3;
    return comma(value, digits) + ' ' + u.name;
  }
  const abs = Math.abs(value);
  const digits = abs >= 100 ? 0 : abs >= 1 ? 2 : 3;
  return comma(value, digits) + ' ' + u.name;
}

/** 보조 표기: 미터 환산값 (단위가 mm·cm 등일 때 참고용) */
export function formatMeters(value, insunits) {
  const u = unitInfo(insunits);
  if (u.unitless) return '';
  const m = value * u.toMeter;
  if (Math.abs(m) >= 1000) return comma(m / 1000, 2) + ' km';
  if (Math.abs(m) >= 1) return comma(m, 3) + ' m';
  return comma(m * 1000, 0) + ' mm';
}
