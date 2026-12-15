export const DEFAULT_ZONE = 'Africa/Addis_Ababa';
export function formatLocalDate(date: Date, timeZone = DEFAULT_ZONE): string {
  const dayName = date.toLocaleDateString('en', { weekday: 'long', timeZone });
  return dayName;
}
export interface DateRange { start: Date; end: Date }
