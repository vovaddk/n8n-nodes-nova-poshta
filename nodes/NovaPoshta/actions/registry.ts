import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { callOrThrow, download, readPages } from '../shared/client';
import { readDay, toApiDay, toIso } from '../shared/dates';
import type { ItemContext } from '../shared/params';
import { redact } from '../shared/redact';
import { isRef, splitNumbers } from '../shared/validate';
import { findWaybill } from '../shared/waybills';

const REGISTRY = 'ScanSheetGeneral';
const SEARCH_DAYS = 30;

const simplify = (row: IDataObject): IDataObject => ({
	ref: String(row.Ref ?? ''),
	number: String(row.Number ?? ''),
	createdAt: toIso(row.DateTime ?? row.Date),
	isPrinted: ['1', 'true'].includes(String(row.Printed ?? '')),
	waybillCount: Number(row.Count ?? row.DocumentsCount ?? 0) || null,
});

function registryOf(item: ItemContext): string {
	const { value } = item.choice('registry');
	if (!isRef(value)) throw item.problem('Choose the registry from the list');
	return value;
}

interface Waybill {
	ref: string;
	number: string;
}

/** Registries work with IDs, people with numbers. */
async function waybillsOf(item: ItemContext): Promise<Waybill[]> {
	const numbers = splitNumbers(item.value<unknown>('waybillNumbers', ''));
	if (numbers.length === 0) throw item.problem('Set at least one waybill number');
	const waybills: Waybill[] = [];
	for (const value of numbers) {
		if (isRef(value)) {
			waybills.push({ ref: value, number: value });
			continue;
		}
		const row = await findWaybill(item, { mode: 'number', value }, SEARCH_DAYS);
		waybills.push({ ref: String(row.Ref), number: String(row.IntDocNumber) });
	}
	return waybills;
}

const asList = (value: unknown): IDataObject[] =>
	(Array.isArray(value) ? value : []).filter((row) => row !== null && typeof row === 'object');

/**
 * Nova Poshta reports success even when it turned some waybills down, and puts the reasons in one
 * of several places.
 */
function readRejected(data: IDataObject[], waybills: Waybill[]): IDataObject[] {
	const rows = data.flatMap((row) => {
		const nested = (row.Data ?? row.DocumentRefs) as IDataObject | undefined;
		return [
			...asList(row.Errors),
			...asList(nested?.Errors),
			...(typeof row.Error === 'string' && row.Error ? [row] : []),
		];
	});
	const byRef = new Map<string, IDataObject>();
	for (const row of rows) {
		const known = waybills.find(
			({ ref, number }) => ref === row.Ref || number === String(row.Number ?? ''),
		);
		const number = known?.number ?? String(row.Number ?? row.Ref ?? '');
		byRef.set(number, {
			number,
			reason: redact(String(row.Error ?? row.Message ?? 'No reason was given')),
		});
	}
	return [...byRef.values()];
}

export async function addWaybills(item: ItemContext): Promise<INodeExecutionData[]> {
	const options = item.collection('options');
	const target = item.choice('targetRegistry').value;
	if (target && !isRef(target)) throw item.problem('Choose the registry from the list');
	const day = options.registryDate ? readDay(options.registryDate) : undefined;
	if (options.registryDate && !day) throw item.problem('The registry date is not valid');

	const waybills = await waybillsOf(item);
	const { data } = await callOrThrow(
		item.node,
		REGISTRY,
		'insertDocuments',
		{
			DocumentRefs: waybills.map(({ ref }) => ref),
			...(target ? { Ref: target } : {}),
			...(day ? { Date: toApiDay(day) } : {}),
		},
		{ mode: 'once' },
	);
	const notAdded = readRejected(data, waybills);
	const rejected = new Set(notAdded.map(({ number }) => number));
	const added = waybills.map(({ number }) => number).filter((number) => !rejected.has(number));
	if (added.length === 0) {
		throw item.problem(
			`No waybill was added to the registry: ${notAdded[0]?.reason ?? 'no reason was given'}`,
			'All waybills of a registry must have the same sender, city and address, and a waybill can be in one registry only.',
		);
	}
	return item.rows([
		{
			ref: String(data[0]?.Ref ?? target),
			number: String(data[0]?.Number ?? ''),
			createdAt: toIso(data[0]?.Date),
			added,
			notAdded,
		},
	]);
}

export async function removeWaybills(item: ItemContext): Promise<INodeExecutionData[]> {
	const ref = registryOf(item);
	const waybills = await waybillsOf(item);
	const { data } = await callOrThrow(
		item.node,
		REGISTRY,
		'removeDocuments',
		{ Ref: ref, DocumentRefs: waybills.map((waybill) => waybill.ref) },
		// A second request would be refused, because the waybills are no longer in the registry.
		{ mode: 'once' },
	);
	const notRemoved = readRejected(data, waybills);
	const kept = new Set(notRemoved.map(({ number }) => number));
	const removed = waybills.map(({ number }) => number).filter((number) => !kept.has(number));
	if (removed.length === 0) {
		throw item.problem(`No waybill was removed: ${notRemoved[0]?.reason}`);
	}
	return item.rows([{ ref, removed, notRemoved }]);
}

export async function get(item: ItemContext): Promise<INodeExecutionData[]> {
	const { data } = await callOrThrow(item.node, REGISTRY, 'getScanSheet', {
		Ref: registryOf(item),
	});
	if (!data[0]) throw item.problem('The registry was not found');
	return item.rows([item.value('simplify', true) ? simplify(data[0]) : data[0]]);
}

export async function getAll(item: ItemContext): Promise<INodeExecutionData[]> {
	const { rows } = await readPages(
		item.node,
		REGISTRY,
		'getScanSheetList',
		{},
		{ limit: item.limit() },
	);
	return item.rows(item.value('simplify', true) ? rows.map(simplify) : rows);
}

export async function remove(item: ItemContext): Promise<INodeExecutionData[]> {
	const ref = registryOf(item);
	const { data } = await callOrThrow(
		item.node,
		REGISTRY,
		'deleteScanSheet',
		{ ScanSheetRefs: [ref] },
		{ mode: 'once' },
	);
	const nested = data[0]?.ScanSheetRefs as IDataObject | undefined;
	const refusal = [...asList(nested?.Errors), ...data].find((row) => row.Error);
	if (refusal) {
		throw item.problem(`The registry was not deleted: ${redact(String(refusal.Error))}`);
	}
	return item.rows([{ deleted: true, ref }]);
}

export async function downloadFile(item: ItemContext): Promise<INodeExecutionData[]> {
	const ref = registryOf(item);
	const { content, contentType } = await download(
		item.node,
		`/scanSheet/printScanSheet/refs[]/${ref}/type/pdf/apiKey/{apiKey}`,
	);
	const field = item.text('binaryPropertyName') || 'data';
	const fileName = `registry-${ref}.pdf`;
	return [
		{
			json: { ref, fileName },
			binary: {
				[field]: await item.node.helpers.prepareBinaryData(content, fileName, contentType),
			},
			pairedItem: { item: item.index },
		},
	];
}
