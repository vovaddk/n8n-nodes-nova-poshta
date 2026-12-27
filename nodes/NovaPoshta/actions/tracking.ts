import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import type { ItemContext } from '../shared/params';
import { simplifyTracking } from '../shared/status';
import { trackBatch, TRACKING_BATCH, type TrackingRequest } from '../shared/tracking';
import { normalizePhone, splitNumbers } from '../shared/validate';

interface Asked extends TrackingRequest {
	item: ItemContext;
}

/**
 * Asks for all input items together, a hundred numbers per request. Items that cannot be answered
 * are reported through `reject`, the others are not affected.
 */
export async function track(
	items: ItemContext[],
	reject: (item: ItemContext, cause: unknown) => INodeExecutionData,
): Promise<INodeExecutionData[]> {
	const rejected = new Map<ItemContext, INodeExecutionData>();
	const asked: Asked[] = [];
	for (const item of items) {
		try {
			const numbers = splitNumbers(item.value<unknown>('trackingNumbers', ''));
			if (numbers.length === 0) throw item.problem('Set at least one waybill number');
			const wrong = numbers.find((number) => !/^[A-Z\d-]{10,36}$/i.test(number));
			if (wrong) throw item.problem(`"${wrong}" is not a waybill number`);
			const given = item.collection('options').phone;
			const phone = given ? normalizePhone(given) : '';
			if (phone === undefined) {
				throw item.problem('The phone must be a Ukrainian mobile number, for example 0671234567');
			}
			asked.push(...numbers.map((number) => ({ item, number, phone })));
		} catch (cause) {
			rejected.set(item, reject(item, cause));
		}
	}

	const answers = new Map<Asked, IDataObject>();
	for (let start = 0; start < asked.length; start += TRACKING_BATCH) {
		const batch = asked.slice(start, start + TRACKING_BATCH);
		try {
			const rows = await trackBatch(batch[0].item.node, batch);
			for (const one of batch) {
				const row = rows.get(one.number);
				if (row) answers.set(one, row);
			}
		} catch (cause) {
			for (const { item } of batch) {
				if (!rejected.has(item)) rejected.set(item, reject(item, cause));
			}
		}
	}

	return items.flatMap((item) => {
		const refusal = rejected.get(item);
		if (refusal) return [refusal];
		return item.rows(
			asked
				.filter((one) => one.item === item)
				.map((one) => {
					// A number that Nova Poshta left out of the answer is reported, not dropped.
					const row = answers.get(one) ?? { Number: one.number, StatusCode: '3' };
					return item.value('simplify', true) ? simplifyTracking(row) : row;
				}),
		);
	});
}
