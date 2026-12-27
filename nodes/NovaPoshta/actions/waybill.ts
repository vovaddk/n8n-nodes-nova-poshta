import type { IDataObject, INodeExecutionData } from 'n8n-workflow';
import { accountOf, call, callOrThrow, download, outcomeError } from '../shared/client';
import { kyivDay, readDay, toApiDay, toIso } from '../shared/dates';
import { resolveBranch, resolveCity, resolveStreet, type City } from '../shared/directory';
import { alone, markChanged, remember, type WaybillLookup } from '../shared/duplicates';
import type { ItemContext } from '../shared/params';
import {
	checkBranch,
	isRef,
	isWaybillNumber,
	Problems,
	readMoney,
	readName,
	readPackages,
	readPhone,
	readReference,
	readShipDate,
	splitNumbers,
	volumeWeight,
	type CargoType,
	type Package,
} from '../shared/validate';
import { findWaybill, listWaybills, recentPeriod, simplifyWaybill } from '../shared/waybills';

const DOCUMENT = 'InternetDocumentGeneral';
const DEFAULT_DAYS = 14;

const searchDays = (item: ItemContext, fallback = DEFAULT_DAYS): number => {
	const days = Number(item.collection('options').searchDays ?? fallback);
	return Math.min(Math.max(Math.round(days) || fallback, 1), 90);
};

interface Shipment {
	cargoType: CargoType;
	packages: Package[];
	declaredValue: number;
	cashOnDelivery: number;
}

function readShipment(item: ItemContext, problems: Problems): Shipment {
	const more = item.collection('additionalFields');
	const extra = (more.morePackages as IDataObject | undefined)?.package as
		| IDataObject[]
		| undefined;
	const cargoType = (more.cargoType as CargoType | undefined) ?? 'Parcel';
	const first = {
		weight: item.value('weight', 0),
		length: item.value('length', 0),
		width: item.value('width', 0),
		height: item.value('height', 0),
	};
	const declaredValue = readMoney(item.value('declaredValue', 0), 'Declared value', 1, problems);
	const wantsMoney = Number(more.cashOnDelivery ?? 0) !== 0;
	const cashOnDelivery = wantsMoney
		? readMoney(more.cashOnDelivery, 'Cash on delivery', 1, problems)
		: 0;
	if (cashOnDelivery > declaredValue) {
		problems.add('Cash on delivery must not be above the declared value');
	}
	return {
		cargoType,
		packages: readPackages([first, ...(extra ?? [])], cargoType, problems),
		declaredValue,
		cashOnDelivery,
	};
}

const round = (value: number, digits: number) => String(Number(value.toFixed(digits)));

/** Weight, places and dimensions as Nova Poshta wants them. */
function toCargo({ cargoType, packages, declaredValue }: Shipment): IDataObject {
	return {
		CargoType: cargoType,
		Weight: round(
			packages.reduce((sum, { weight }) => sum + weight, 0),
			2,
		),
		SeatsAmount: String(packages.length),
		OptionsSeat: packages.map((item) => ({
			weight: round(item.weight, 2),
			volumetricLength: round(item.length, 0),
			volumetricWidth: round(item.width, 0),
			volumetricHeight: round(item.height, 0),
			volumetricVolume: round(volumeWeight(item), 2),
		})),
		Cost: String(declaredValue),
	};
}

const side = (kind: string, isLocker = false) =>
	kind === 'address' ? 'Doors' : isLocker ? 'Postomat' : 'Warehouse';

interface Basics {
	reference: string;
	shipment: Shipment;
	shipDate: string;
	recipient: IDataObject;
	recipientsPhone: string;
	sendersPhone: string;
	description: string;
	payer: string;
	paymentMethod: string;
	money: IDataObject;
}

/** Everything that can be checked without asking Nova Poshta. */
function readBasics(item: ItemContext, problems: Problems): Basics {
	const more = item.collection('additionalFields');
	const shipment = readShipment(item, problems);
	const payer = item.text('payer') || 'Recipient';
	const paymentMethod = String(more.paymentMethod ?? 'Cash');
	if (payer === 'Recipient' && paymentMethod === 'NonCash') {
		problems.add('A recipient can only pay in cash. Choose the sender as the payer');
	}
	const description = item.text('description');
	if (!description || description.length > 100) {
		problems.add('Description of the contents must have from 1 to 100 characters');
	}
	const amount = String(shipment.cashOnDelivery);
	const byContract = more.cashOnDeliveryType === 'paymentControl';
	const money: IDataObject = !shipment.cashOnDelivery
		? {}
		: byContract
			? { AfterpaymentOnGoodsCost: amount }
			: {
					BackwardDeliveryData: [
						{
							PayerType: String(more.cashOnDeliveryPayer ?? 'Recipient'),
							CargoType: 'Money',
							RedeliveryString: amount,
						},
					],
				};
	return {
		reference: readReference(item.text('orderReference'), problems),
		shipment,
		shipDate: readShipDate(more.shipDate, problems),
		recipient: {
			FirstName: readName(item.text('recipientFirstName'), 'Recipient first name', problems),
			LastName: readName(item.text('recipientLastName'), 'Recipient last name', problems),
			MiddleName: readName(more.recipientMiddleName, 'Recipient middle name', problems, false),
		},
		recipientsPhone: readPhone(item.text('recipientPhone'), 'Recipient', problems),
		sendersPhone: more.senderPhone ? readPhone(more.senderPhone, 'Sender', problems) : '',
		description,
		payer,
		paymentMethod,
		money,
	};
}

async function readSenderPhone(item: ItemContext, sender: string, contact: string) {
	const { rows } = await item.once(`contacts:${sender}`, async () => ({
		rows: (
			await callOrThrow(item.node, 'CounterpartyGeneral', 'getCounterpartyContactPersons', {
				Ref: sender,
				Page: '1',
			})
		).data,
	}));
	const row = rows.find(({ Ref }) => Ref === contact);
	const problems = new Problems();
	const phone = readPhone(row?.Phones, 'Sender contact', problems);
	if (problems.list.length) {
		throw item.problem(
			'The phone number of the sender contact is not known',
			'Set "Sender Phone" in the additional fields.',
		);
	}
	return phone;
}

/** Fills in the rest from Nova Poshta and gives the complete request. */
async function buildDocument(item: ItemContext, basics: Basics): Promise<IDataObject> {
	const more = item.collection('additionalFields');
	const sender = item.choice('sender').value;
	const contactSender = item.choice('senderContact').value;
	if (!isRef(sender)) throw item.problem('Choose the sender from the list');
	if (!isRef(contactSender)) throw item.problem('Choose the sender contact from the list');

	const problems = new Problems();
	const senderCity = await resolveCity(item, item.choice('senderCity'), 'sender');
	const sendFrom = item.text('sendFrom') || 'branch';
	let senderAddress: string;
	if (sendFrom === 'address') {
		senderAddress = item.choice('senderAddress').value;
		if (!isRef(senderAddress)) throw item.problem('Choose the sender address from the list');
	} else {
		const branch = await resolveBranch(item, item.choice('senderBranch'), senderCity, 'sender');
		checkBranch(branch, basics.shipment.packages, basics.shipment.cargoType, problems);
		senderAddress = branch.ref;
	}

	const recipientCity = await resolveCity(item, item.choice('recipientCity'), 'recipient');
	const deliverTo = item.text('deliverTo') || 'branch';
	let recipientAddress = '';
	let toLocker = false;
	if (deliverTo === 'branch') {
		const branch = await resolveBranch(
			item,
			item.choice('recipientBranch'),
			recipientCity,
			'recipient',
		);
		checkBranch(branch, basics.shipment.packages, basics.shipment.cargoType, problems);
		recipientAddress = branch.ref;
		toLocker = branch.isLocker;
	} else if (!item.text('recipientBuilding')) {
		problems.add('Recipient building number is empty');
	}
	item.assertNone(problems);

	const sendersPhone = basics.sendersPhone || (await readSenderPhone(item, sender, contactSender));

	// Nova Poshta gives back the same person when the name and the phone are already known.
	const { data: people } = await callOrThrow(item.node, 'CounterpartyGeneral', 'save', {
		CounterpartyProperty: 'Recipient',
		CounterpartyType: 'PrivatePerson',
		CityRef: recipientCity.ref,
		...basics.recipient,
		Phone: basics.recipientsPhone,
		Email: String(more.recipientEmail ?? ''),
	});
	const recipient = String(people[0]?.Ref ?? '');
	const contacts = (people[0]?.ContactPerson as IDataObject | undefined)?.data as
		| IDataObject[]
		| undefined;
	const contactRecipient = String(contacts?.[0]?.Ref ?? '');
	if (!recipient || !contactRecipient) {
		throw item.problem(
			'Nova Poshta did not return the saved recipient',
			'The waybill was not created. Run the node again later.',
		);
	}

	if (deliverTo === 'address') {
		recipientAddress = await saveAddress(item, recipient, recipientCity);
	}

	return {
		PayerType: basics.payer,
		PaymentMethod: basics.paymentMethod,
		DateTime: toApiDay(basics.shipDate),
		ServiceType: side(sendFrom) + side(deliverTo, toLocker),
		...toCargo(basics.shipment),
		Description: basics.description,
		CitySender: senderCity.ref,
		Sender: sender,
		SenderAddress: senderAddress,
		ContactSender: contactSender,
		SendersPhone: sendersPhone,
		CityRecipient: recipientCity.ref,
		Recipient: recipient,
		RecipientAddress: recipientAddress,
		ContactRecipient: contactRecipient,
		RecipientsPhone: basics.recipientsPhone,
		InfoRegClientBarcodes: basics.reference,
		...basics.money,
		...(more.additionalInformation
			? { AdditionalInformation: String(more.additionalInformation).slice(0, 100) }
			: {}),
	};
}

async function saveAddress(item: ItemContext, recipient: string, city: City): Promise<string> {
	const more = item.collection('additionalFields');
	const street = await resolveStreet(item, item.choice('recipientStreet'), city);
	const { data } = await callOrThrow(item.node, 'AddressGeneral', 'save', {
		CounterpartyRef: recipient,
		StreetRef: street,
		BuildingNumber: item.text('recipientBuilding'),
		Flat: String(more.recipientFlat ?? ''),
		Note: String(more.addressNote ?? '').slice(0, 40),
	});
	const ref = String(data[0]?.Ref ?? '');
	if (!ref) throw item.problem('Nova Poshta did not return the saved recipient address');
	return ref;
}

const created = (row: IDataObject, reference: string, how: IDataObject): IDataObject => ({
	number: String(row.IntDocNumber ?? ''),
	ref: String(row.Ref ?? ''),
	orderReference: reference,
	cost: Number(row.CostOnSite ?? 0),
	estimatedDelivery: toIso(row.EstimatedDeliveryDate),
	...how,
});

/**
 * Creates a waybill at most once per order reference.
 *
 * 1. The reference is looked for in the list of the account. If it is there, that waybill is the
 *    answer.
 * 2. The request is sent. It is sent again only when Nova Poshta certainly did not process it.
 * 3. When the answer is lost, the waybill is looked for again. For the next minutes this process
 *    does not create it a second time: the list may not show the waybill yet.
 */
export async function create(
	item: ItemContext,
	lookup: WaybillLookup,
): Promise<INodeExecutionData[]> {
	const inputProblems = new Problems();
	const reference = readReference(item.text('orderReference'), inputProblems);
	item.assertNone(inputProblems);
	const key = `${await accountOf(item.node)}:${reference}`;

	return await alone(key, async () => {
		const days = searchDays(item);
		const existing = await lookup.before(item, key, reference, days);
		if (existing) {
			if (item.collection('options').ifExists === 'stop') {
				throw item.problem(
					`Order ${reference} already has waybill ${existing.IntDocNumber}`,
					'Nothing was created. Use another order reference for a second parcel of the same order.',
				);
			}
			return item.rows([
				created(existing, reference, { alreadyExisted: true, foundAfterLostAnswer: false }),
			]);
		}

		const problems = new Problems();
		const basics = readBasics(item, problems);
		item.assertNone(problems);
		const document = await buildDocument(item, basics);

		const outcome = await call(item.node, DOCUMENT, 'save', document, { mode: 'once' });
		if (outcome.kind === 'ok' && outcome.data[0]?.Ref) {
			remember(key, outcome.data[0]);
			return item.rows([
				{
					...created(outcome.data[0], reference, {
						alreadyExisted: false,
						foundAfterLostAnswer: false,
					}),
					...(outcome.warnings.length ? { warnings: outcome.warnings } : {}),
				},
			]);
		}
		if (outcome.kind === 'refused' || outcome.kind === 'notDone') {
			throw outcomeError(item.node, outcome, 'once');
		}

		remember(key);
		const found = await lookup.after(item, reference, days);
		remember(key, found);
		return item.rows([
			created(found, reference, { alreadyExisted: false, foundAfterLostAnswer: true }),
		]);
	});
}

export async function update(item: ItemContext): Promise<INodeExecutionData[]> {
	const problems = new Problems();
	const basics = readBasics(item, problems);
	item.assertNone(problems);
	const { reference } = basics;
	const key = `${await accountOf(item.node)}:${reference}`;

	// The waybill can get another reference here, so a creation with that one has to wait.
	return await alone(key, async () => {
		const waybill = await findWaybill(item, item.choice('waybill'), searchDays(item));
		const document = await buildDocument(item, basics);
		const outcome = await call(
			item.node,
			DOCUMENT,
			'update',
			{ Ref: String(waybill.Ref), ...document },
			{ mode: 'repeat' },
		);
		// "Already has these values" after a lost answer means that the lost request did the work.
		const isDone =
			outcome.kind === 'refused' &&
			outcome.afterLostAnswer === true &&
			outcome.codes.includes(SAME_VALUES);
		if (outcome.kind !== 'ok' && !isDone) {
			const isUnknown = outcome.kind === 'unknown' || 'afterLostAnswer' in outcome;
			if (isUnknown && waybill.InfoRegClientBarcodes !== reference) remember(key);
			throw outcomeError(item.node, outcome, 'repeat');
		}
		const { data, warnings } = outcome.kind === 'ok' ? outcome : { data: [], warnings: [] };
		const updated = { ...waybill, ...data[0] };
		markChanged(String(waybill.Ref), reference);
		remember(key, updated);
		return item.rows([
			{
				...created(updated, reference, { updated: true }),
				...(warnings.length ? { warnings } : {}),
			},
		]);
	});
}

const SAME_VALUES = '20000301006';
const ALREADY_GONE = new Set(['20000204044', '20002102170', '20000300415']);

export async function remove(item: ItemContext): Promise<INodeExecutionData[]> {
	const { Ref, IntDocNumber } = await findWaybill(item, item.choice('waybill'), searchDays(item));
	const outcome = await call(
		item.node,
		DOCUMENT,
		'delete',
		{ DocumentRefs: [String(Ref)] },
		{ mode: 'repeat' },
	);
	// After a lost answer the second request finds nothing to delete, which is what was wanted.
	const isGone = outcome.kind === 'refused' && outcome.codes.some((code) => ALREADY_GONE.has(code));
	if (outcome.kind !== 'ok' && !isGone) throw outcomeError(item.node, outcome, 'repeat');
	markChanged(String(Ref));
	return item.rows([{ deleted: true, number: String(IntDocNumber), ref: String(Ref) }]);
}

export async function get(item: ItemContext): Promise<INodeExecutionData[]> {
	const row = await findWaybill(item, item.choice('waybill'), searchDays(item));
	return item.rows([item.value('simplify', true) ? simplifyWaybill(row) : row]);
}

export async function getAll(item: ItemContext): Promise<INodeExecutionData[]> {
	const filters = item.collection('filters');
	const fallback = recentPeriod(DEFAULT_DAYS);
	const from = filters.dateFrom ? readDay(filters.dateFrom) : fallback.from;
	const to = filters.dateTo ? readDay(filters.dateTo) : fallback.to;
	if (!from || !to || from > to) {
		throw item.problem('The period is not valid', 'Set both dates, the earlier one first.');
	}
	const { rows } = await listWaybills(item.node, { from, to }, { limit: item.limit() });
	return item.rows(item.value('simplify', true) ? rows.map(simplifyWaybill) : rows);
}

const LABEL_PATHS: Record<string, [string, string]> = {
	label100: ['printMarking100x100', 'type/pdf'],
	label100Zebra: ['printMarking100x100', 'type/pdf/zebra/zebra'],
	label85: ['printMarking85x85', 'type/pdf8'],
	waybill: ['printDocument', 'type/pdf'],
};

export async function downloadLabel(item: ItemContext): Promise<INodeExecutionData[]> {
	const numbers = splitNumbers(item.value<unknown>('waybillNumbers', ''));
	if (numbers.length === 0 || numbers.length > 50) {
		throw item.problem('Set from 1 to 50 waybill numbers');
	}
	const wrong = numbers.find((number) => !isWaybillNumber(number) && !isRef(number));
	if (wrong !== undefined) {
		throw item.problem(`"${wrong}" is not a waybill number`, 'A number has 14 digits.');
	}
	const format = item.text('labelFormat') || 'label100';
	const [page, type] = LABEL_PATHS[format] ?? LABEL_PATHS.label100;
	const orders = numbers.map((number) => `orders[]/${number}`).join('/');
	const { content, contentType } = await download(
		item.node,
		`/orders/${page}/${orders}/${type}/apiKey/{apiKey}`,
	);
	const field = item.text('binaryPropertyName') || 'data';
	const fileName = numbers.length === 1 ? `${numbers[0]}.pdf` : `labels-${kyivDay()}.pdf`;
	return [
		{
			json: { numbers, format, fileName },
			binary: {
				[field]: await item.node.helpers.prepareBinaryData(content, fileName, contentType),
			},
			pairedItem: { item: item.index },
		},
	];
}

/** The price and the day of delivery, without creating anything. */
export async function estimate(item: ItemContext): Promise<INodeExecutionData[]> {
	const problems = new Problems();
	const shipment = readShipment(item, problems);
	const shipDate = readShipDate(item.collection('additionalFields').shipDate, problems);
	item.assertNone(problems);

	const from = await resolveCity(item, item.choice('senderCity'), 'sender');
	const to = await resolveCity(item, item.choice('recipientCity'), 'recipient');
	const common = {
		CitySender: from.ref,
		CityRecipient: to.ref,
		ServiceType: side(item.text('sendFrom')) + side(item.text('estimateTo')),
	};
	const { data: prices } = await callOrThrow(item.node, DOCUMENT, 'getDocumentPrice', {
		...common,
		...toCargo(shipment),
		...(shipment.cashOnDelivery
			? {
					RedeliveryCalculate: { CargoType: 'Money', Amount: String(shipment.cashOnDelivery) },
				}
			: {}),
	});
	const { data: dates } = await callOrThrow(item.node, DOCUMENT, 'getDocumentDeliveryDate', {
		...common,
		DateTime: toApiDay(shipDate),
	});
	const delivery = (dates[0]?.DeliveryDate as IDataObject | undefined) ?? dates[0];
	const price = Number(prices[0]?.Cost ?? NaN);
	if (!Number.isFinite(price)) {
		throw item.problem('Nova Poshta did not return a price', 'Try again later.');
	}
	const moneyFee = Number(prices[0]?.CostRedelivery ?? 0) || 0;
	return item.rows([
		{
			price,
			cashOnDeliveryFee: moneyFee,
			total: Math.round((price + moneyFee) * 100) / 100,
			currency: 'UAH',
			shipDate,
			estimatedDelivery: toIso(delivery?.date),
		},
	]);
}
