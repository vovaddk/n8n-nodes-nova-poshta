/** The old spelling is known to every Node.js version, the new one only to recent ones. */
const KYIV = 'Europe/Kiev';

const parts = new Intl.DateTimeFormat('en-CA', {
	timeZone: KYIV,
	hourCycle: 'h23',
	year: 'numeric',
	month: '2-digit',
	day: '2-digit',
	hour: '2-digit',
	minute: '2-digit',
	second: '2-digit',
});

function kyivClock(time: Date): Record<string, string> {
	return Object.fromEntries(parts.formatToParts(time).map(({ type, value }) => [type, value]));
}

const pad = (value: number) => String(value).padStart(2, '0');

/** How far Kyiv is ahead of UTC at this moment, in minutes. */
function offsetMinutes(time: Date): number {
	const { year, month, day, hour, minute, second } = kyivClock(time);
	const asUtc = Date.UTC(+year, +month - 1, +day, +hour, +minute, +second);
	return Math.round((asUtc - Math.floor(time.getTime() / 1000) * 1000) / 60_000);
}

/** The calendar day in Kyiv as `YYYY-MM-DD`. */
export function kyivDay(time: Date = new Date()): string {
	const { year, month, day } = kyivClock(time);
	return `${year}-${month}-${day}`;
}

export function addDays(day: string, days: number): string {
	const time = new Date(`${day}T00:00:00Z`);
	time.setUTCDate(time.getUTCDate() + days);
	return time.toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` as Nova Poshta writes it: `DD.MM.YYYY`. */
export const toApiDay = (day: string): string => day.split('-').reverse().join('.');

/**
 * The day meant by a value from a node field. A bare date stays as it is. A moment with a zone,
 * which is what the date picker and most expressions give, becomes the day it falls on in Kyiv.
 */
export function readDay(value: unknown): string | undefined {
	const text = String(value ?? '').trim();
	if (text.length > 40) return undefined;
	const dotted = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(text);
	const iso = dotted ? `${dotted[3]}-${dotted[2]}-${dotted[1]}` : text;
	const hasZone = /T.*(Z|[+-]\d{2}:?\d{2})$/.test(iso);
	const day = hasZone ? new Date(iso) : new Date(`${iso.slice(0, 10)}T00:00:00Z`);
	if (!/^\d{4}-\d{2}-\d{2}/.test(iso) || Number.isNaN(day.getTime())) return undefined;
	if (hasZone) return kyivDay(day);
	// The 31st of February would silently become a day in March.
	return day.toISOString().slice(0, 10) === iso.slice(0, 10) ? iso.slice(0, 10) : undefined;
}

/**
 * A moment as Nova Poshta writes it, in Kyiv time and in one of several orders, as ISO 8601 with
 * the offset. Empty values and `0000-00-00` give null.
 */
export function toIso(value: unknown): string | null {
	const text = String(value ?? '').trim();
	const match =
		/^(?:(\d{4})-(\d{2})-(\d{2})|(\d{2})[-.](\d{2})[-.](\d{4}))(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(
			text,
		);
	if (!match) return null;
	const [year, month, day] = match[1]
		? [match[1], match[2], match[3]]
		: [match[6], match[5], match[4]];
	if (Number(year) < 2000 || Number(month) === 0 || Number(day) === 0) return null;
	const date = `${year}-${month}-${day}`;
	if (match[7] === undefined) return date;

	const clock = `${match[7]}:${match[8]}:${match[9] ?? '00'}`;
	const asUtc = new Date(`${date}T${clock}Z`);
	if (Number.isNaN(asUtc.getTime())) return null;
	const guess = offsetMinutes(asUtc);
	const offset = offsetMinutes(new Date(asUtc.getTime() - guess * 60_000));
	return `${date}T${clock}+${pad(Math.floor(offset / 60))}:${pad(offset % 60)}`;
}
