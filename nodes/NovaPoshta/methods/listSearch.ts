import type {
	IDataObject,
	ILoadOptionsFunctions,
	INodeListSearchItems,
	INodeListSearchResult,
	INodeParameterResourceLocator,
} from 'n8n-workflow';
import { callOrThrow } from '../shared/client';
import { toApiDay } from '../shared/dates';
import { findCities } from '../shared/directory';
import { isRef } from '../shared/validate';
import { recentPeriod } from '../shared/waybills';

type Row = (row: IDataObject) => INodeListSearchItems;

/** One page of a list. The number of the next page is the token that n8n gives back on scroll. */
async function page(
	node: ILoadOptionsFunctions,
	[model, method]: [string, string],
	properties: IDataObject,
	toItem: Row,
	token: string | undefined,
	/** Sent as `Limit`. Leave out for the lists that do not support it. */
	pageSize?: number,
): Promise<INodeListSearchResult> {
	const number = Number(token) || 1;
	const { data, totalCount } = await callOrThrow(node, model, method, {
		...properties,
		Page: String(number),
		...(pageSize ? { Limit: String(pageSize) } : {}),
	});
	const hasMore = pageSize
		? totalCount
			? number * pageSize < totalCount
			: data.length === pageSize
		: data.length >= 100;
	return {
		results: data.map(toItem),
		paginationToken: hasMore ? String(number + 1) : undefined,
	};
}

function contains(text: string, filter?: string): boolean {
	return !filter || text.toLowerCase().includes(filter.trim().toLowerCase());
}

const PAGES_PER_SEARCH = 10;

/** For the lists that Nova Poshta cannot search itself: reads on until something fits. */
async function narrow(
	load: (token?: string) => Promise<INodeListSearchResult>,
	filter?: string,
	token?: string,
): Promise<INodeListSearchResult> {
	let next = token;
	for (let pages = 1; ; pages++) {
		const { results, paginationToken } = await load(next);
		const fitting = results.filter(({ name }) => contains(name, filter));
		if (fitting.length || !paginationToken || pages === PAGES_PER_SEARCH) {
			return { results: fitting, paginationToken };
		}
		next = paginationToken as string;
	}
}

/** The value of another field of the form, or undefined while it is not chosen. */
function chosen(node: ILoadOptionsFunctions, name: string): string | undefined {
	const raw = node.getCurrentNodeParameter(name) as
		| INodeParameterResourceLocator
		| string
		| undefined;
	const value = String((raw && typeof raw === 'object' ? raw.value : raw) ?? '').trim();
	return value && value.length <= 200 ? value : undefined;
}

const hint = (name: string): INodeListSearchResult => ({ results: [{ name, value: '' }] });

const item = (name: unknown, value: unknown): INodeListSearchItems => ({
	name: String(name ?? ''),
	value: String(value ?? ''),
});

export async function searchCities(
	this: ILoadOptionsFunctions,
	filter?: string,
	token?: string,
): Promise<INodeListSearchResult> {
	return await page(
		this,
		['AddressGeneral', 'getCities'],
		{ FindByString: filter?.trim() ?? '' },
		(row) => item(`${row.Description}, ${row.AreaDescription}`, row.Ref),
		token,
		50,
	);
}

/** A city given by name has to be found first, because the lists below need its ID. */
async function cityRef(node: ILoadOptionsFunctions, field: string): Promise<string | undefined> {
	const value = chosen(node, field);
	if (!value || isRef(value)) return value;
	const found = await findCities(node, value);
	return found.length === 1 ? String(found[0].Ref) : undefined;
}

async function branches(
	node: ILoadOptionsFunctions,
	field: string,
	filter?: string,
	token?: string,
): Promise<INodeListSearchResult> {
	const city = await cityRef(node, field);
	if (!city) return hint('Choose the city first');
	return await page(
		node,
		['AddressGeneral', 'getWarehouses'],
		{ CityRef: city, FindByString: filter?.trim() ?? '' },
		(row) => item(row.Description, row.Ref),
		token,
		50,
	);
}

export async function searchSenderBranches(
	this: ILoadOptionsFunctions,
	filter?: string,
	token?: string,
): Promise<INodeListSearchResult> {
	return await branches(this, 'senderCity', filter, token);
}

export async function searchRecipientBranches(
	this: ILoadOptionsFunctions,
	filter?: string,
	token?: string,
): Promise<INodeListSearchResult> {
	return await branches(this, 'recipientCity', filter, token);
}

export async function searchRecipientStreets(
	this: ILoadOptionsFunctions,
	filter?: string,
	token?: string,
): Promise<INodeListSearchResult> {
	const city = await cityRef(this, 'recipientCity');
	if (!city) return hint('Choose the city first');
	return await page(
		this,
		['AddressGeneral', 'getStreet'],
		{ CityRef: city, FindByString: filter?.trim() ?? '' },
		(row) => item(`${row.StreetsType ?? ''} ${row.Description}`.trim(), row.Ref),
		token,
		50,
	);
}

export async function searchSenders(
	this: ILoadOptionsFunctions,
	filter?: string,
	token?: string,
): Promise<INodeListSearchResult> {
	const load = async (next?: string) =>
		await page(
			this,
			['CounterpartyGeneral', 'getCounterparties'],
			{ CounterpartyProperty: 'Sender' },
			(row) => item(row.Description, row.Ref),
			next,
		);
	return await narrow(load, filter, token);
}

export async function searchContacts(
	this: ILoadOptionsFunctions,
	filter?: string,
	token?: string,
): Promise<INodeListSearchResult> {
	const sender = chosen(this, 'sender');
	if (!sender) return hint('Choose the sender first');
	const load = async (next?: string) =>
		await page(
			this,
			['CounterpartyGeneral', 'getCounterpartyContactPersons'],
			{ Ref: sender },
			(row) => item(row.Description, row.Ref),
			next,
		);
	return await narrow(load, filter, token);
}

export async function searchSenderAddresses(
	this: ILoadOptionsFunctions,
	filter?: string,
	token?: string,
): Promise<INodeListSearchResult> {
	const sender = chosen(this, 'sender');
	if (!sender) return hint('Choose the sender first');
	const load = async (next?: string) =>
		await page(
			this,
			['CounterpartyGeneral', 'getCounterpartyAddresses'],
			{ Ref: sender, CounterpartyProperty: 'Sender' },
			(row) => item([row.CityDescription, row.Description].filter(Boolean).join(', '), row.Ref),
			next,
		);
	return await narrow(load, filter, token);
}

export async function searchRegistries(
	this: ILoadOptionsFunctions,
	filter?: string,
	token?: string,
): Promise<INodeListSearchResult> {
	const load = async (next?: string) =>
		await page(
			this,
			['ScanSheetGeneral', 'getScanSheetList'],
			{},
			(row) => item(`${row.Number} (${row.DateTime ?? ''})`, row.Ref),
			next,
		);
	return await narrow(load, filter, token);
}

export async function searchWaybills(
	this: ILoadOptionsFunctions,
	filter?: string,
	token?: string,
): Promise<INodeListSearchResult> {
	const { from, to } = recentPeriod(14);
	const load = async (next?: string) =>
		await page(
			this,
			['InternetDocumentGeneral', 'getDocumentList'],
			{ DateTimeFrom: toApiDay(from), DateTimeTo: toApiDay(to), GetFullList: '0' },
			(row) =>
				item([row.IntDocNumber, row.InfoRegClientBarcodes].filter(Boolean).join(' · '), row.Ref),
			next,
		);
	return await narrow(load, filter, token);
}
