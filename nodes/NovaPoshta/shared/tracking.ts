import type { IDataObject } from 'n8n-workflow';
import { callOrThrow, type NodeContext, type Patience } from './client';

/** The most numbers that Nova Poshta takes in one request. */
export const TRACKING_BATCH = 100;

export interface TrackingRequest {
	number: string;
	/** With the phone of the sender or the recipient the answer has more details. */
	phone?: string;
}

export async function trackBatch(
	node: NodeContext,
	requests: TrackingRequest[],
	patience: Patience = {},
): Promise<Map<string, IDataObject>> {
	const { data } = await callOrThrow(
		node,
		'TrackingDocumentGeneral',
		'getStatusDocuments',
		{
			Documents: requests.map(({ number, phone }) => ({
				DocumentNumber: number,
				Phone: phone ?? '',
			})),
		},
		patience,
	);
	// The answer may spell a number in another way than the question.
	const byNumber = new Map(data.map((row) => [String(row.Number).toUpperCase(), row]));
	const rows = new Map<string, IDataObject>();
	for (const { number } of requests) {
		const row = byNumber.get(number.toUpperCase());
		if (row) rows.set(number, row);
	}
	return rows;
}
