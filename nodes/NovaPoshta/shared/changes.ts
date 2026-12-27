import type { IDataObject } from 'n8n-workflow';
import type { ParcelState } from './status';
import { isFinal, simplifyTracking } from './status';

/** What the trigger remembers about one parcel. Names are short: it is saved after every check. */
export interface Seen {
	/** Status code of Nova Poshta. */
	c: string;
	/** Normalized state. */
	s: ParcelState;
	/** When the status last changed for us, in milliseconds. */
	t: number;
	/** Since when the parcel is not in the list. */
	g?: number;
}

/** Kept by n8n in the static data of the node. */
export interface Memory {
	/** The settings this memory belongs to. */
	scope?: string;
	/** The period of the last check. */
	days?: number;
	/** Parcels found at the start that were not answered yet. Their first status is not news. */
	open?: string[];
	seen?: Record<string, Seen>;
	/** Where the next check starts when the last one ran out of time. */
	from?: string;
}

const DAY_MS = 86_400_000;
/** A parcel that has not moved for this long is no longer asked for. */
const FORGET_AFTER_MS = 60 * DAY_MS;
/** One empty answer must not wipe the memory, or finished parcels would be reported again. */
const KEEP_UNLISTED_MS = 2 * DAY_MS;

export interface Settings {
	scope: string;
	/** The period of the list. Zero for chosen numbers. */
	days: number;
	states: string[];
	/** Report every new status code, not only a new state. */
	everyStatus: boolean;
	/** Report the statuses found by the very first check. */
	reportFirst: boolean;
}

/** Only the list of an account loses parcels by their age. Chosen numbers are removed on purpose. */
const followsUnlisted = ({ days }: Settings): boolean => days > 0;

/** Parcels to ask about: the ones listed now and the ones still on their way from before. */
export function toWatch(
	memory: Memory,
	settings: Settings,
	listed: string[],
	now: number,
): string[] {
	const isSameScope = memory.scope === settings.scope;
	const seen = isSameScope && followsUnlisted(settings) ? (memory.seen ?? {}) : {};
	const unfinished = Object.entries(seen)
		.filter(([, { c, t }]) => !isFinal(c) && now - t < FORGET_AFTER_MS)
		.map(([number]) => number);
	const all = [...new Set([...listed, ...unfinished])];
	const start = memory.from ? Math.max(all.indexOf(memory.from), 0) : 0;
	return [...all.slice(start), ...all.slice(0, start)];
}

export interface Check {
	/** Tracking rows by number. */
	rows: Map<string, IDataObject>;
	listed: string[];
	startedAt: number;
	now: number;
	/** The first number that there was no time for. */
	unchecked?: string;
}

/**
 * Compares the answers with the memory, updates the memory and gives the changes to report.
 *
 * It runs without a pause between reading and writing. If two checks run at the same time and
 * share the memory, the second one sees what the first one wrote.
 */
export function takeChanges(memory: Memory, settings: Settings, check: Check): IDataObject[] {
	const { now } = check;
	const isSameScope = memory.scope === settings.scope;
	// Some versions of n8n notice only a change of the top level, so a copy is changed and then
	// put back whole.
	const seen: Record<string, Seen> = isSameScope ? { ...memory.seen } : {};
	let hasNews = !isSameScope;
	// With a longer period old parcels enter the list. They are not news either.
	const isStart = !isSameScope || settings.days > (memory.days ?? settings.days);
	const open = new Set(isStart ? check.listed : memory.open);
	const changes: IDataObject[] = [];

	for (const [number, row] of check.rows) {
		const parcel = simplifyTracking({ ...row, Number: number });
		const code = String(parcel.statusCode);
		const state = parcel.state as ParcelState;
		const before: Seen | undefined = seen[number];
		// A known parcel does not stop existing. The tracking service loses sight of it at times.
		if (!code || (state === 'notFound' && before)) continue;
		if (before?.c === code) continue;
		// Another check wrote this after our question was sent, so our answer can be the older one.
		if (before && before.t > check.startedAt) continue;

		seen[number] = { ...before, c: code, s: state, t: now };
		hasNews = true;
		const isNewState = before?.s !== state;
		const isSilent = !before && !settings.reportFirst && open.has(number);
		if (isSilent || (!isNewState && !settings.everyStatus)) continue;
		if (settings.states.length && !settings.states.includes(state)) continue;
		changes.push({
			...parcel,
			previousState: before?.s ?? null,
			previousStatusCode: before?.c ?? null,
			eventId: `${number}-${code}-${String(parcel.updatedAt ?? '').replace(/\D/g, '') || 'x'}`,
		});
	}

	const current = new Set(check.listed);
	for (const [number, parcel] of Object.entries(seen)) {
		const { c, t, g } = parcel;
		if (current.has(number)) {
			if (g === undefined) continue;
			seen[number] = { c, s: parcel.s, t };
		} else if (followsUnlisted(settings) && !isFinal(c)) {
			if (now - t < FORGET_AFTER_MS) continue;
			delete seen[number];
		} else if (g === undefined) {
			seen[number] = { ...parcel, g: now };
		} else if (now - g >= KEEP_UNLISTED_MS) {
			delete seen[number];
		} else continue;
		hasNews = true;
	}

	if (hasNews) {
		memory.scope = settings.scope;
		memory.seen = seen;
	}
	const stillOpen = [...open].filter((number) => current.has(number) && !seen[number]);
	if (isStart || stillOpen.length !== (memory.open?.length ?? 0)) memory.open = stillOpen;
	if (memory.days !== settings.days) memory.days = settings.days;
	if (memory.from !== check.unchecked) memory.from = check.unchecked;
	return changes;
}
