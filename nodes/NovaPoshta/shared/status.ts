import type { IDataObject } from 'n8n-workflow';
import { toIso } from './dates';

export const PARCEL_STATES = [
	'created',
	'inTransit',
	'atBranch',
	'received',
	'refused',
	'returning',
	'lost',
	'deleted',
	'notFound',
	'unknown',
] as const;

export type ParcelState = (typeof PARCEL_STATES)[number];

const STATE_BY_CODE: Record<string, ParcelState> = {
	'1': 'created',
	'2': 'deleted',
	'3': 'notFound',
	'4': 'inTransit',
	'5': 'inTransit',
	'6': 'inTransit',
	'7': 'atBranch',
	'8': 'atBranch',
	'9': 'received',
	'10': 'received',
	'11': 'received',
	'12': 'inTransit',
	'15': 'inTransit',
	'41': 'inTransit',
	'101': 'inTransit',
	// The recipient refused and the sender has already ordered the return.
	'102': 'returning',
	'103': 'refused',
	'104': 'inTransit',
	// The storage time is over.
	'105': 'returning',
	// Received, and a waybill for the way back (money or documents) was created.
	'106': 'received',
	// Moved from a small pick-up point to a branch.
	'107': 'atBranch',
	// The courier did not find the recipient, or the delivery was moved to another day.
	'111': 'inTransit',
	'112': 'inTransit',
	'124': 'lost',
};

const FINAL_CODES = new Set(['2', '9', '11', '106', '124']);

export function stateOf(code: string): ParcelState {
	return STATE_BY_CODE[code] ?? 'unknown';
}

/** After these codes the status is not expected to change. Code 10 still waits for the money. */
export const isFinal = (code: string): boolean => FINAL_CODES.has(code);

const textOrNull = (value: unknown): string | null => {
	const text = String(value ?? '').trim();
	return text && text !== '0' ? text : null;
};

const numberOrNull = (value: unknown): number | null => {
	const number = Number(value);
	return value === '' || value === null || value === undefined || !Number.isFinite(number)
		? null
		: number;
};

/** The useful part of a tracking row under stable names. */
export function simplifyTracking(row: IDataObject): IDataObject {
	const statusCode = String(row.StatusCode ?? '');
	return {
		number: String(row.Number ?? ''),
		state: stateOf(statusCode),
		statusCode,
		status: textOrNull(row.Status),
		isFinal: isFinal(statusCode),
		updatedAt: toIso(row.TrackingUpdateDate) ?? toIso(row.DateScan),
		scheduledDelivery: toIso(row.ScheduledDeliveryDate),
		arrivedAt: toIso(row.ActualDeliveryDate),
		receivedAt: toIso(row.RecipientDateTime),
		freeStorageUntil: toIso(row.DatePayedKeeping),
		city: textOrNull(row.CityRecipient),
		branch: textOrNull(row.WarehouseRecipient),
		orderReference: textOrNull(row.ClientBarcode),
		returnNumber: textOrNull(row.LastCreatedOnTheBasisNumber),
		cashOnDelivery:
			numberOrNull(row.AfterpaymentOnGoodsCost) || numberOrNull(row.RedeliverySum) || null,
	};
}
