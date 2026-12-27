import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { callOrThrow, readPages } from '../shared/client';
import { resolveCity } from '../shared/directory';
import type { ItemContext } from '../shared/params';
import { isRef, Problems, readBranch, readName, readPhone } from '../shared/validate';

const text = (value: unknown): string | null => String(value ?? '').trim() || null;

async function list(
	item: ItemContext,
	model: string,
	method: string,
	properties: IDataObject,
	simplify: (row: IDataObject) => IDataObject,
	pageSize?: number,
): Promise<INodeExecutionData[]> {
	const { rows } = await readPages(item.node, model, method, properties, {
		limit: item.limit(),
		pageSize,
	});
	return item.rows(item.value('simplify', true) ? rows.map(simplify) : rows);
}

export async function cities(item: ItemContext): Promise<INodeExecutionData[]> {
	return await list(
		item,
		'AddressGeneral',
		'getCities',
		{ FindByString: item.text('search') },
		(row) => ({
			ref: row.Ref,
			name: row.Description,
			region: text(row.AreaDescription),
			type: text(row.SettlementTypeDescription),
		}),
		100,
	);
}

export async function branches(item: ItemContext): Promise<INodeExecutionData[]> {
	const city = await resolveCity(item, item.choice('city'), 'recipient');
	const filters = item.collection('filters');
	const kind = String(filters.kind ?? 'all');
	const simplify = (row: IDataObject): IDataObject => {
		const branch = readBranch(row);
		return {
			ref: branch.ref,
			number: text(row.Number),
			name: branch.name,
			address: text(row.ShortAddress),
			isLocker: branch.isLocker,
			works: branch.works,
			maxPackageWeight: branch.maxPackageWeight || null,
			schedule: (row.Schedule as IDataObject | undefined) ?? null,
			latitude: Number(row.Latitude) || null,
			longitude: Number(row.Longitude) || null,
		};
	};
	const { rows } = await readPages(
		item.node,
		'AddressGeneral',
		'getWarehouses',
		{ CityRef: city.ref, FindByString: String(filters.search ?? '') },
		{ limit: kind === 'all' ? item.limit() : Infinity, pageSize: 200 },
	);
	const wanted = rows
		.filter((row) => kind === 'all' || readBranch(row).isLocker === (kind === 'locker'))
		.slice(0, item.limit());
	return item.rows(item.value('simplify', true) ? wanted.map(simplify) : wanted);
}

export async function streets(item: ItemContext): Promise<INodeExecutionData[]> {
	const city = await resolveCity(item, item.choice('city'), 'recipient');
	return await list(
		item,
		'AddressGeneral',
		'getStreet',
		{ CityRef: city.ref, FindByString: item.text('search') },
		(row) => ({ ref: row.Ref, name: row.Description, type: text(row.StreetsType) }),
		100,
	);
}

export async function senders(item: ItemContext): Promise<INodeExecutionData[]> {
	return await list(
		item,
		'CounterpartyGeneral',
		'getCounterparties',
		{ CounterpartyProperty: 'Sender' },
		(row) => ({
			ref: row.Ref,
			name: text(row.Description),
			type: text(row.CounterpartyType),
			taxNumber: text(row.EDRPOU),
		}),
	);
}

function senderOf(item: ItemContext): string {
	const { value } = item.choice('sender');
	if (!isRef(value)) throw item.problem('Choose the sender from the list');
	return value;
}

export async function senderAddresses(item: ItemContext): Promise<INodeExecutionData[]> {
	return await list(
		item,
		'CounterpartyGeneral',
		'getCounterpartyAddresses',
		{ Ref: senderOf(item), CounterpartyProperty: 'Sender' },
		(row) => ({
			ref: row.Ref,
			address: text(row.Description),
			city: text(row.CityDescription),
			cityRef: text(row.CityRef),
		}),
	);
}

const simplifyContact = (row: IDataObject): IDataObject => ({
	ref: row.Ref,
	name: text(row.Description),
	firstName: text(row.FirstName),
	middleName: text(row.MiddleName),
	lastName: text(row.LastName),
	phone: text(row.Phones),
	email: text(row.Email),
});

export async function contacts(item: ItemContext): Promise<INodeExecutionData[]> {
	return await list(
		item,
		'CounterpartyGeneral',
		'getCounterpartyContactPersons',
		{ Ref: senderOf(item) },
		simplifyContact,
	);
}

function readContact(item: ItemContext): IDataObject {
	const more = item.collection('additionalFields');
	const problems = new Problems();
	const contact = {
		FirstName: readName(item.text('firstName'), 'First name', problems),
		LastName: readName(item.text('lastName'), 'Last name', problems),
		MiddleName: readName(more.middleName, 'Middle name', problems, false),
		Phone: readPhone(item.text('phone'), 'Contact', problems),
		...(more.email ? { Email: String(more.email) } : {}),
	};
	item.assertNone(problems);
	return contact;
}

function contactOf(item: ItemContext): string {
	const { value } = item.choice('contact');
	if (!isRef(value)) throw item.problem('Choose the contact from the list');
	return value;
}

const savedContact = (row: IDataObject | undefined, sent: IDataObject): IDataObject =>
	simplifyContact({ ...sent, Phones: sent.Phone, ...row });

export async function createContact(item: ItemContext): Promise<INodeExecutionData[]> {
	const contact = { CounterpartyRef: senderOf(item), ...readContact(item) };
	const { data } = await callOrThrow(item.node, 'ContactPersonGeneral', 'save', contact, {
		mode: 'once',
	});
	return item.rows([savedContact(data[0], contact)]);
}

export async function updateContact(item: ItemContext): Promise<INodeExecutionData[]> {
	const contact = {
		CounterpartyRef: senderOf(item),
		Ref: contactOf(item),
		...readContact(item),
	};
	const { data } = await callOrThrow(item.node, 'ContactPersonGeneral', 'update', contact, {
		mode: 'repeat',
	});
	return item.rows([savedContact(data[0], contact)]);
}

export async function deleteContact(item: ItemContext): Promise<INodeExecutionData[]> {
	const ref = contactOf(item);
	await callOrThrow(item.node, 'ContactPersonGeneral', 'delete', { Ref: ref }, { mode: 'once' });
	return item.rows([{ deleted: true, ref }]);
}
