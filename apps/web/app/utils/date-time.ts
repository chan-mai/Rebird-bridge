const displayOptions: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' };

export function formatDateTime(iso: string): string {
	return Temporal.Instant.from(iso).toLocaleString('ja-JP', displayOptions);
}

export function toLocalDate(iso: string): Temporal.PlainDate {
	return Temporal.Instant.from(iso).toZonedDateTimeISO(Temporal.Now.timeZoneId()).toPlainDate();
}

export function formatDate(date: Temporal.PlainDate): string {
	return date.toLocaleString('ja-JP', { dateStyle: 'long' });
}

export function formatMonthDayTime(iso: string): string {
	return Temporal.Instant.from(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function formatTime(iso: string): string {
	return Temporal.Instant.from(iso).toLocaleString('ja-JP', { timeStyle: 'short' });
}
