import type { IDataObject } from 'n8n-workflow';
import { readPages, type NodeContext, type Pages, type Patience } from './client';
import { addDays, kyivDay, toApiDay, toIso } from './dates';
import type { Choice, ItemContext } from './params';
import { isRef, isWaybillNumber } from './validate';

export interface Period {
	from: string;
	to: string;
}

/** The last `days` days and the few days ahead for which a waybill can already be made. */
export function recentPeriod(days: number): Period {
	const today = kyivDay();
	return { from: addDays(today, -days), to: addDays(today, 7) };
}

const isDeleted = (row: IDataObject) =>
	String(row.StateId ?? '') === '2' || ['1', 'true'].includes(String(row.DeletionMark ?? ''));

/** Waybills of the account, without the deleted ones. */
export async function listWaybills(
	node: NodeContext,
	period: Period,
	options: Patience & { limit?: number } = {},
): Promise<Pages> {
	return await readPages(
		node,
		'InternetDocumentGeneral',
		'getDocumentList',
		{
			DateTimeFrom: toApiDay(period.from),
			DateTimeTo: toApiDay(period.to),
			GetFullList: '0',
		},
		{ ...options, keep: (row) => !isDeleted(row) },
	);
}

/** The useful part of a waybill row under stable names. */
export function simplifyWaybill(row: IDataObject): IDataObject {
	return {
		number: String(row.IntDocNumber ?? ''),
		ref: String(row.Ref ?? ''),
		orderReference: String(row.InfoRegClientBarcodes ?? '') || null,
		status: String(row.StateName ?? '') || null,
		shipDate: toIso(row.DateTime),
		estimatedDelivery: toIso(row.EstimatedDeliveryDate),
		cost: Number(row.CostOnSite ?? 0),
		declaredValue: Number(row.Cost ?? 0),
		recipientCity: String(row.CityRecipientDescription ?? '') || null,
		recipientAddress: String(row.RecipientAddressDescription ?? '') || null,
	};
}

/** Finds a waybill of the account by its number or ID. */
export async function findWaybill(
	item: ItemContext,
	{ value }: Choice,
	days: number,
): Promise<IDataObject> {
	if (!isRef(value) && !isWaybillNumber(value)) {
		throw item.problem(
			'The waybill number is not valid',
			'A number has 14 digits. An ID looks like 8d5a980d-391c-11dd-90d9-001a92567626.',
		);
	}
	const { rows } = await item.once(`waybills:${days}`, () =>
		listWaybills(item.node, recentPeriod(days)),
	);
	const row = rows.find(({ Ref, IntDocNumber }) => Ref === value || String(IntDocNumber) === value);
	if (!row) {
		throw item.problem(
			`Waybill ${value} was not found among those of the last ${days} days`,
			'Check the number and the credential, or raise "Search Last Days" in the options.',
		);
	}
	return row;
}
