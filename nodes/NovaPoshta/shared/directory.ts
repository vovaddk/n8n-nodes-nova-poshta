import type { IDataObject } from 'n8n-workflow';
import { callOrThrow, readPages, type NodeContext } from './client';
import type { Choice, ItemContext } from './params';
import { isRef, readBranch, type Branch } from './validate';

export interface City {
	ref: string;
	name: string;
}

const lower = (value: unknown) =>
	String(value ?? '')
		.toLowerCase()
		.replace(/[`´‘’ʼ]/g, "'")
		.trim();

const describeCity = (row: IDataObject) => `${row.Description}, ${row.AreaDescription}`;

/** "м. Київ", "м.Київ", "смт Гора" */
const CITY_KIND = /^(м|с|смт|с-ще)(\.\s*|\s+)/i;

/** "м. Київ" → "київ"; "Гора (Бориспільський р-н)" → "гора" */
const bareCity = (value: unknown) =>
	lower(value)
		.replace(CITY_KIND, '')
		.replace(/\s*\(.*\)$/, '');

/** Cities with exactly this name. "Миколаївка, Одеська обл." names the region as well. */
export async function findCities(node: NodeContext, value: string): Promise<IDataObject[]> {
	const [name, ...rest] = value.split(',');
	const area = lower(rest.join(','))
		.replace(/\s*(обл\.?|область)\s*$/, '')
		.trim();
	const { rows } = await readPages(
		node,
		'AddressGeneral',
		'getCities',
		{ FindByString: name.trim().replace(CITY_KIND, '') },
		{ pageSize: 100, maxPages: 5 },
	);
	return rows.filter(
		(row) =>
			bareCity(row.Description) === bareCity(name) &&
			(!area || lower(row.AreaDescription).startsWith(area)),
	);
}

async function findCityByName(item: ItemContext, value: string, whose: string): Promise<City> {
	const found = await item.once(`city:${lower(value)}`, () => findCities(item.node, value));
	if (found.length === 1) return { ref: String(found[0].Ref), name: describeCity(found[0]) };
	if (found.length === 0) {
		throw item.problem(
			`The ${whose} city "${value}" was not found`,
			'Write the name in Ukrainian as Nova Poshta does, or choose the city from the list.',
		);
	}
	const examples = found
		.slice(0, 5)
		.map((row) => `"${describeCity(row)}"`)
		.join(', ');
	throw item.problem(
		`There are ${found.length} cities named "${value}", so the ${whose} city is not clear`,
		`Add the region after a comma. Found: ${examples}. If the region is the same, use the city ID.`,
	);
}

export async function resolveCity(
	item: ItemContext,
	{ mode, value }: Choice,
	whose: 'sender' | 'recipient',
): Promise<City> {
	if (!value) throw item.problem(`Choose the ${whose} city`);
	if (mode === 'name') return await findCityByName(item, value, whose);
	if (!isRef(value)) {
		throw item.problem(
			`The ${whose} city ID is not valid`,
			'An ID looks like 8d5a980d-391c-11dd-90d9-001a92567626. To give a name, switch the field to "By Name".',
		);
	}
	return { ref: value, name: '' };
}

/** Shops store a branch as "Відділення №5: вул. …", so the number is taken out of such text. */
export function branchNumber(text: string): string | undefined {
	return /^\d{1,6}$/.exec(text)?.[0] ?? /№\s*(\d{1,6})/.exec(text)?.[1];
}

export async function resolveBranch(
	item: ItemContext,
	{ mode, value }: Choice,
	city: City,
	whose: 'sender' | 'recipient',
): Promise<Branch> {
	if (!value) throw item.problem(`Choose the ${whose} branch`);

	if (mode !== 'number') {
		if (!isRef(value)) {
			throw item.problem(
				`The ${whose} branch ID is not valid`,
				'To give a branch number, switch the field to "By Number".',
			);
		}
		const { data } = await item.once(`branch:${value}`, () =>
			callOrThrow(item.node, 'AddressGeneral', 'getWarehouses', { Ref: value }),
		);
		const row = data.find(({ Ref }) => Ref === value);
		if (!row) {
			throw item.problem(
				`The ${whose} branch was not found`,
				'It may have been closed. Choose the branch from the list again.',
			);
		}
		if (row.CityRef && row.CityRef !== city.ref) {
			throw item.problem(
				`The ${whose} branch "${row.Description}" is in another city`,
				'Choose the city first and then the branch.',
			);
		}
		return readBranch(row);
	}

	const number = branchNumber(value);
	if (!number) throw item.problem(`There is no branch number in "${value}"`);
	const { data } = await item.once(`branch:${city.ref}:${number}`, () =>
		callOrThrow(item.node, 'AddressGeneral', 'getWarehouses', {
			CityRef: city.ref,
			WarehouseId: number,
		}),
	);
	const sameNumber = data.filter((row) => String(row.Number) === number).map(readBranch);
	// A branch and a parcel locker of one city can have the same number.
	const wantsLocker = /поштомат|locker/i.test(value);
	const found =
		sameNumber.length > 1
			? sameNumber.filter(({ isLocker }) => isLocker === wantsLocker)
			: sameNumber;
	if (found.length !== 1) {
		throw item.problem(
			`The ${whose} branch number ${number} was not found in this city`,
			'Check the number and the city, or choose the branch from the list.',
		);
	}
	return found[0];
}

export async function resolveStreet(
	item: ItemContext,
	{ mode, value }: Choice,
	city: City,
): Promise<string> {
	if (!value) throw item.problem('Choose the recipient street');
	if (mode !== 'name') {
		if (isRef(value)) return value;
		throw item.problem(
			'The street ID is not valid',
			'To give a name, switch the field to "By Name".',
		);
	}
	const bare = (name: unknown) =>
		lower(name).replace(
			/^(вулиця|вул|проспект|просп|пр-т|провулок|пров|бульвар|бул|площа|пл)(\.\s*|\s+)/,
			'',
		);
	const { rows } = await item.once(`street:${city.ref}:${lower(value)}`, () =>
		readPages(
			item.node,
			'AddressGeneral',
			'getStreet',
			{ CityRef: city.ref, FindByString: bare(value) },
			{ pageSize: 100, maxPages: 3 },
		),
	);
	const found = rows.filter((row) => bare(row.Description) === bare(value));
	if (found.length === 1) return String(found[0].Ref);
	throw item.problem(
		found.length
			? `There are ${found.length} streets named "${value}" in this city`
			: `The street "${value}" was not found in this city`,
		'Choose the street from the list or use its ID.',
	);
}
