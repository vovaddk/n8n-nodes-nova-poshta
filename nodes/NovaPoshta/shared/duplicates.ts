import { sleep, type IDataObject } from 'n8n-workflow';
import { listWaybills, recentPeriod } from './waybills';
import type { ItemContext } from './params';

/** One list serves the items that follow for this long, so a batch does not read it every time. */
const LIST_IS_FRESH_MS = 30_000;
/** Pauses before each look for a waybill whose answer was lost. */
const LOOKS_MS = [1_500, 3_000, 6_000];
/** For this long after a request the list of Nova Poshta is not trusted to show the waybill. */
const LIST_MAY_LAG_MS = 180_000;
/** From this many rows on, the list can have a second page that shifts while it is read. */
const MAY_HAVE_PAGES = 50;

interface Snapshot {
	rows: IDataObject[];
	loadedAt: number;
}

interface Attempt {
	/** When the request ended, not when it was sent: a list read in between lacks the waybill. */
	endedAt: number;
	/** The created waybill, or nothing when it is not known whether there is one. */
	row?: IDataObject;
}

/** What this process has lately sent, by account and reference. */
const attempts = new Map<string, Attempt>();
/** Waybills lately changed or deleted here. The list can still show them as they were. */
const changed = new Map<string, { endedAt: number; reference?: string }>();
const running = new Map<string, Promise<unknown>>();

/** Two executions of one n8n process never work on the same order at the same time. */
export async function alone<T>(key: string, work: () => Promise<T>): Promise<T> {
	const previous = running.get(key) ?? Promise.resolve();
	const current = previous.then(work, work);
	const settled = current.then(
		() => undefined,
		() => undefined,
	);
	running.set(key, settled);
	try {
		return await current;
	} finally {
		if (running.get(key) === settled) running.delete(key);
	}
}

export function remember(key: string, row?: IDataObject): void {
	prune(attempts);
	attempts.set(key, { endedAt: Date.now(), row });
}

/** The waybill now has this reference, or none after it was deleted. */
export function markChanged(ref: string, reference?: string): void {
	for (const [key, { row }] of attempts) if (row?.Ref === ref) attempts.delete(key);
	prune(changed);
	changed.set(ref, { endedAt: Date.now(), reference });
}

const isRecent = ({ endedAt }: { endedAt: number }) => Date.now() - endedAt < LIST_MAY_LAG_MS;

function prune(entries: Map<string, { endedAt: number }>): void {
	for (const [key, entry] of entries) if (!isRecent(entry)) entries.delete(key);
}

/** Finds waybills by our own reference. It is the only trace of a request that got no answer. */
export class WaybillLookup {
	private readonly snapshots = new Map<number, Snapshot>();

	private async load(item: ItemContext, days: number): Promise<Snapshot> {
		const loadedAt = Date.now();
		const read = async () => {
			const list = await listWaybills(item.node, recentPeriod(days));
			if (list.complete) return list;
			// "Not in the first pages" is not "does not exist".
			throw item.problem(
				'There are too many waybills in the period to check this one for duplicates',
				'Lower "Search Last Days" in the options.',
			);
		};
		const first = await read();
		let { rows } = first;
		if (first.received >= MAY_HAVE_PAGES) {
			// A waybill deleted while the pages are read moves another one past the reader.
			const known = new Set(rows.map(({ Ref }) => Ref));
			rows = [...rows, ...(await read()).rows.filter(({ Ref }) => !known.has(Ref))];
		}
		const snapshot = { rows, loadedAt };
		this.snapshots.set(days, snapshot);
		return snapshot;
	}

	private find(item: ItemContext, reference: string, { rows }: Snapshot): IDataObject | undefined {
		const found = rows.filter((row) => {
			const change = changed.get(String(row.Ref));
			if (change && isRecent(change) && change.reference !== reference) return false;
			return String(row.InfoRegClientBarcodes ?? '').trim() === reference;
		});
		if (found.length > 1) {
			const numbers = found.map(({ IntDocNumber }) => IntDocNumber).join(', ');
			throw item.problem(
				`There are already ${found.length} waybills for order ${reference}: ${numbers}`,
				'Delete the extra ones in the business cabinet, or use another order reference.',
			);
		}
		return found[0];
	}

	/** Before creation. Gives the waybill of this order, if there is one. */
	async before(item: ItemContext, key: string, reference: string, days: number) {
		const attempt = attempts.get(key);
		if (attempt && isRecent(attempt)) {
			if (attempt.row) return attempt.row;
			// After an unknown result only a new list can help.
			const found = await this.look(item, reference, days);
			if (found) return found;
			throw this.notKnown(item, reference);
		}

		const snapshot = this.snapshots.get(days);
		const isFresh =
			snapshot !== undefined &&
			Date.now() - snapshot.loadedAt < LIST_IS_FRESH_MS &&
			(attempt?.endedAt ?? 0) < snapshot.loadedAt;
		return this.find(item, reference, isFresh ? snapshot : await this.load(item, days));
	}

	/** Reads a new list. A list that cannot be read is no proof of anything. */
	private async look(item: ItemContext, reference: string, days: number) {
		const list = await this.load(item, days).catch(() => undefined);
		return list && this.find(item, reference, list);
	}

	/** After an answer was lost. The new waybill may need a moment to appear in the list. */
	async after(item: ItemContext, reference: string, days: number) {
		for (const pause of LOOKS_MS) {
			await sleep(pause);
			const found = await this.look(item, reference, days);
			if (found) return found;
		}
		throw this.notKnown(item, reference);
	}

	private notKnown(item: ItemContext, reference: string) {
		return item.problem(
			`It is not known whether the waybill for order ${reference} was created`,
			'The answer of Nova Poshta was lost and the waybill was not found in the list. Run the node again in 3 minutes or later with the same order reference: it looks for the waybill first and creates it only if there is none.',
		);
	}
}
