export const config = {
  loginUrl: 'https://thekallang.perfectgym.com/clientportal2/#/Login',
  baseUrl: 'https://thekallang.perfectgym.com',
  clubId: 1,
  zoneTypeId: 83,
  timeZone: 'Asia/Singapore',
  targetStartHour: 20,
  targetEndHour: 22,
  facilityTypeName: 'Tennis Outdoor Courts',
  snipeTimeSGT: '20:00:00',
};

export function buildFacilityBookingUrl(dateStr) {
  return `${config.baseUrl}/clientportal2/#/FacilityBooking?clubId=${config.clubId}&zoneTypeId=${config.zoneTypeId}&date=${dateStr}`;
}

export function getNextTargetDate(now = new Date()) {
  // Compute the SGT calendar date and hour from `now`.
  const sgtIso = now.toLocaleString('sv-SE', { timeZone: config.timeZone });
  const [datePart, timePart] = sgtIso.split(' ');
  const hour = parseInt(timePart.split(':')[0], 10);

  // Build a UTC-anchored Date for the SGT calendar date so getUTCDay() is stable
  // regardless of the runtime's local timezone.
  const target = new Date(`${datePart}T00:00:00Z`);
  const dow = target.getUTCDay(); // 0=Sun, 4=Thu

  let daysToThursday = (4 - dow + 7) % 7;
  // If today is Thursday and we're past 8pm SGT, the slot we want has started — target next week.
  if (daysToThursday === 0 && hour >= config.targetStartHour) daysToThursday = 7;

  target.setUTCDate(target.getUTCDate() + daysToThursday);
  return target;
}
