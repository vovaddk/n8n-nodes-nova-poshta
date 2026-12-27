// A stand-in for the Nova Poshta API 2.0 and its print pages. It keeps waybills in memory, checks
// requests the way the real service is known to, and can misbehave on demand.
//
//   PORT=5699 node mock/server.mjs
//
// Control, for tests:
//   POST /_control {"method":"save","mode":"lost","times":1}
//   POST /_track   {"number":"2045…","code":"7"}
//   POST /_reset
//   POST /_notify  stands in for a chat: keeps the message
//   GET  /_state   waybills, messages and the requests received, with the key left out
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import * as world from './data.mjs';
import { pdf } from './pdf.mjs';

const { KEY, id } = world;
const PAGE = 100;

const STATUS = {
	1: 'Відправник самостійно створив цю накладну, але ще не надав до відправки',
	2: 'Видалено',
	3: 'Номер не знайдено',
	5: 'Відправлення прямує до міста одержувача',
	6: 'Відправлення у місті одержувача',
	7: 'Прибув на відділення',
	8: 'Прибув на відділення (завантажено в Поштомат)',
	9: 'Відправлення отримано',
	10: 'Відправлення отримано. Протягом доби ви одержите SMS-повідомлення',
	11: 'Відправлення отримано. Грошовий переказ видано одержувачу',
	102: 'Відмова від отримання (Відправником створено замовлення на повернення)',
	103: 'Відмова одержувача',
	105: 'Припинено зберігання',
};

/** The date in Kyiv as DD.MM.YYYY. */
const kyivDay = (time = new Date()) =>
	new Intl.DateTimeFormat('uk-UA', {
		timeZone: 'Europe/Kiev',
		day: '2-digit',
		month: '2-digit',
		year: 'numeric',
	}).format(time);
const sortable = (day) => String(day).slice(0, 10).split('.').reverse().join('-');
const moment = (time = new Date()) =>
	new Intl.DateTimeFormat('sv-SE', {
		timeZone: 'Europe/Kiev',
		dateStyle: 'short',
		timeStyle: 'medium',
	}).format(time);

class Refusal extends Error {
	constructor(message, code = '') {
		super(message);
		this.code = code;
	}
}
const refuse = (message, code) => {
	throw new Refusal(message, code);
};

function createState() {
	return {
		waybills: [],
		registries: [],
		contacts: world.contacts(),
		people: new Map(),
		addresses: new Map(),
		faults: new Map(),
		log: [],
		messages: [],
		counter: 0,
		/** Waybills are left out of the list for this many reads after creation. */
		listDelay: 0,
		/** This waybill is deleted right after the next list is read. */
		deleteAfterList: undefined,
		/** While set, the list shows this instead of the present state. */
		frozenList: undefined,
	};
}

export function createStandIn() {
	let state = createState();
	const next = () => ++state.counter;

	const paged = (rows, { Page = '1', Limit }, size = PAGE) => {
		const limit = Number(Limit) || size;
		const start = (Number(Page) - 1) * limit;
		return { data: rows.slice(start, start + limit), info: { totalCount: rows.length } };
	};
	const startsWith = (value, search = '') =>
		value.toLowerCase().startsWith(String(search).toLowerCase());
	const includes = (value, search = '') =>
		value.toLowerCase().includes(String(search).toLowerCase());
	const active = () => state.waybills.filter(({ deleted }) => !deleted);
	const byRef = (ref) => active().find(({ Ref }) => Ref === ref);

	function checkDocument(input) {
		for (const field of ['CitySender', 'CityRecipient', 'Sender', 'Recipient', 'SenderAddress']) {
			if (!input[field])
				refuse(`${field} is empty`, field === 'CityRecipient' ? '20000200102' : '');
		}
		if (!/^380\d{9}$/.test(input.RecipientsPhone ?? '')) refuse('RecipientsPhone is not valid');
		if (!/^380\d{9}$/.test(input.SendersPhone ?? '')) refuse('SendersPhone is not valid');
		if (sortable(input.DateTime) < sortable(kyivDay())) {
			refuse('DateTime is in the past', '20000400455');
		}
		if (!(Number(input.Weight) >= 0.1)) refuse('Weight is not valid');
		if (!state.people.has(input.Recipient)) refuse('Recipient is not found');
		const target = world.branches.find(({ Ref }) => Ref === input.RecipientAddress);
		const wantsDoors = input.ServiceType.endsWith('Doors');
		if (wantsDoors ? !state.addresses.has(input.RecipientAddress) : !target) {
			refuse('RecipientAddress is not found');
		}
		const isLocker = target?.CategoryOfWarehouse === 'Postomat';
		if (isLocker !== input.ServiceType.endsWith('Postomat')) refuse('ServiceType is not valid');
		if (isLocker && Number(input.Cost) > 29000) refuse('Cost is too high', '20000203297');
		if (!Array.isArray(input.OptionsSeat) || !input.OptionsSeat[0]?.volumetricLength) {
			refuse('OptionsSeat is empty');
		}
		const money = input.BackwardDeliveryData?.[0];
		if (money && Number(money.RedeliveryString) > Number(input.Cost)) {
			refuse('BackwardDeliveryData amount is too high');
		}
	}

	const price = ({ Weight, OptionsSeat, ServiceType = '' }) => {
		const volume = (OptionsSeat ?? []).reduce(
			(sum, { volumetricVolume }) => sum + Number(volumetricVolume),
			0,
		);
		const doors = (ServiceType.match(/Doors/g) ?? []).length;
		return 60 + Math.ceil(Math.max(Number(Weight), volume)) * 5 + doors * 35;
	};

	const track = ({ DocumentNumber }) => {
		const row = state.waybills.find(({ IntDocNumber }) => IntDocNumber === DocumentNumber);
		if (!row) return { Number: DocumentNumber, StatusCode: '3', Status: STATUS[3] };
		const code = row.deleted ? '2' : row.code;
		return {
			Number: DocumentNumber,
			StatusCode: code,
			Status: STATUS[code] ?? '',
			RefEW: row.Ref,
			ClientBarcode: row.InfoRegClientBarcodes,
			TrackingUpdateDate: row.updated,
			ScheduledDeliveryDate: `${kyivDay().replaceAll('.', '-')} 18:00:00`,
			ActualDeliveryDate: row.arrived ?? '0000-00-00 00:00:00',
			RecipientDateTime: ['9', '10', '11'].includes(code) ? kyivDay() : '',
			DatePayedKeeping: row.arrived ? row.keepUntil : '',
			CityRecipient: row.CityRecipientDescription,
			WarehouseRecipient: row.RecipientAddressDescription,
			RedeliverySum: Number(row.BackwardDeliveryData?.[0]?.RedeliveryString ?? 0),
			AfterpaymentOnGoodsCost: Number(row.AfterpaymentOnGoodsCost ?? 0),
			LastCreatedOnTheBasisNumber: '',
		};
	};

	const methods = {
		getCities: (input) =>
			paged(
				world.cities.filter(({ Description }) => startsWith(Description, input.FindByString)),
				input,
			),
		getWarehouses: (input) =>
			paged(
				world.branches.filter(
					(row) =>
						(!input.Ref || row.Ref === input.Ref) &&
						(!input.CityRef || row.CityRef === input.CityRef) &&
						(!input.WarehouseId || row.Number === String(input.WarehouseId)) &&
						includes(row.Description, input.FindByString),
				),
				input,
			),
		getStreet: (input) =>
			paged(
				world.streets.filter(
					(row) => row.CityRef === input.CityRef && includes(row.Description, input.FindByString),
				),
				input,
			),
		// It is not known whether the real one has pages. This one gives the same row for every page.
		getCounterparties: () => ({ data: [world.sender] }),
		getCounterpartyContactPersons: (input) =>
			paged(
				state.contacts.filter(({ CounterpartyRef }) => CounterpartyRef === input.Ref),
				input,
			),
		getCounterpartyAddresses: (input) => paged([world.senderAddress], input),

		'CounterpartyGeneral.save': (input) => {
			if (!input.FirstName) refuse('FirstName is empty', '20000100527');
			if (!/^380\d{9}$/.test(input.Phone)) refuse('Phone is not valid');
			const same = `${input.LastName} ${input.FirstName} ${input.Phone}`;
			const known = [...state.people.values()].find((person) => person.same === same);
			const person = known ?? { same, Ref: id(7, next()), contact: id(8, next()) };
			state.people.set(person.Ref, person);
			return {
				data: [
					{ Ref: person.Ref, ContactPerson: { success: true, data: [{ Ref: person.contact }] } },
				],
				warnings: known ? ['Person already exists!'] : [],
			};
		},
		'AddressGeneral.save': (input) => {
			if (!world.streets.some(({ Ref }) => Ref === input.StreetRef)) refuse('StreetRef is empty');
			const Ref = id(9, next());
			state.addresses.set(Ref, input);
			return { data: [{ Ref, Description: `буд. ${input.BuildingNumber}` }] };
		},
		'ContactPersonGeneral.save': (input) => {
			const row = {
				...input,
				Ref: id(5, 100 + next()),
				Phones: input.Phone,
				Description: `${input.LastName} ${input.FirstName}`,
			};
			state.contacts.push(row);
			return { data: [row] };
		},
		'ContactPersonGeneral.update': (input) => {
			const row = state.contacts.find(({ Ref }) => Ref === input.Ref);
			if (!row) refuse('ContactPerson is not found');
			Object.assign(row, input, {
				Phones: input.Phone,
				Description: `${input.LastName} ${input.FirstName}`,
			});
			return { data: [row] };
		},
		'ContactPersonGeneral.delete': (input) => {
			const before = state.contacts.length;
			state.contacts = state.contacts.filter(({ Ref }) => Ref !== input.Ref);
			if (state.contacts.length === before) refuse('ContactPerson is not found');
			return { data: [{ Ref: input.Ref }] };
		},

		getDocumentPrice: (input) => ({
			data: [
				{
					Cost: price(input),
					AssessedCost: Number(input.Cost),
					...(input.RedeliveryCalculate
						? { CostRedelivery: 20 + Number(input.RedeliveryCalculate.Amount) * 0.02 }
						: {}),
				},
			],
		}),
		getDocumentDeliveryDate: (input) => ({
			data: [
				{
					DeliveryDate: {
						date: `${sortable(input.DateTime)} 00:00:00.000000`,
						timezone_type: 3,
						timezone: 'Europe/Kiev',
					},
				},
			],
		}),

		'InternetDocumentGeneral.save': (input) => {
			checkDocument(input);
			const number = next();
			const city = world.cities.find(({ Ref }) => Ref === input.CityRecipient);
			const target = world.branches.find(({ Ref }) => Ref === input.RecipientAddress);
			const row = {
				...input,
				sent: input,
				Ref: id(10, number),
				IntDocNumber: `2045${String(number).padStart(10, '0')}`,
				DateTime: `${sortable(input.DateTime)} 00:00:00`,
				CostOnSite: price(input),
				EstimatedDeliveryDate: `${sortable(input.DateTime)} 00:00:00`,
				CityRecipientDescription: city?.Description ?? '',
				RecipientAddressDescription: target?.Description ?? 'Адреса',
				StateId: 1,
				StateName: STATUS[1],
				code: '1',
				updated: moment(),
				hiddenFor: state.listDelay,
			};
			state.waybills.push(row);
			return {
				data: [
					{
						Ref: row.Ref,
						IntDocNumber: row.IntDocNumber,
						CostOnSite: row.CostOnSite,
						EstimatedDeliveryDate: kyivDay(),
						TypeDocument: 'InternetDocument',
					},
				],
			};
		},
		'InternetDocumentGeneral.update': (input) => {
			const row = byRef(input.Ref) ?? refuse('Document not found', '20000300415');
			if (row.printed) refuse('Document is printed', '20000200154');
			checkDocument(input);
			const isSame = ([name, value]) => JSON.stringify(row.sent[name]) === JSON.stringify(value);
			if (Object.entries({ ...input, Ref: undefined }).every(isSame)) {
				refuse('Document has these values already', '20000301006');
			}
			row.sent = { ...input, Ref: undefined };
			Object.assign(row, input, {
				DateTime: `${sortable(input.DateTime)} 00:00:00`,
				CostOnSite: price(input),
			});
			return {
				data: [{ Ref: row.Ref, IntDocNumber: row.IntDocNumber, CostOnSite: row.CostOnSite }],
			};
		},
		'InternetDocumentGeneral.delete': (input) => {
			for (const ref of input.DocumentRefs) {
				const row = byRef(ref) ?? refuse('Document already deleted', '20000204044');
				if (row.printed) refuse('Document is printed', '20000200154');
				row.deleted = true;
			}
			return { data: input.DocumentRefs.map((Ref) => ({ Ref })) };
		},
		getDocumentList: (input) => {
			const from = sortable(input.DateTimeFrom);
			const to = sortable(input.DateTimeTo);
			const rows = (state.frozenList ?? active()).filter((row) => {
				if (row.hiddenFor > 0) {
					row.hiddenFor--;
					return false;
				}
				const day = row.DateTime.slice(0, 10);
				return day >= from && day <= to;
			});
			// The real list does not say how long it is.
			const { data } = paged(rows.reverse(), { Page: input.Page });
			const gone = state.waybills.find((row) => row.IntDocNumber === state.deleteAfterList);
			if (gone) gone.deleted = true;
			state.deleteAfterList = undefined;
			return { data };
		},

		getStatusDocuments: (input) => {
			if (input.Documents.length > 100) refuse('Documents count is too big');
			return { data: input.Documents.map(track) };
		},

		insertDocuments: (input) => {
			let sheet = state.registries.find(({ Ref }) => Ref === input.Ref);
			if (input.Ref && !sheet) refuse('ScanSheet not found', '20001300961');
			const Errors = [];
			const Success = [];
			for (const ref of input.DocumentRefs) {
				const row = byRef(ref);
				if (!row) Errors.push({ Ref: ref, Error: 'Document not found' });
				else if (row.registry) {
					Errors.push({ Ref: ref, Number: row.IntDocNumber, Error: 'Document is in ScanSheet' });
				} else Success.push({ Ref: ref, Number: row.IntDocNumber });
			}
			if (!sheet && Success.length) {
				const number = next();
				sheet = { Ref: id(11, number), Number: `105-${number}`, DateTime: moment(), Printed: '0' };
				state.registries.push(sheet);
			}
			for (const { Ref } of Success) byRef(Ref).registry = sheet.Ref;
			return {
				data: [
					{
						Ref: sheet?.Ref ?? '',
						Number: sheet?.Number ?? '',
						Date: sheet?.DateTime ?? '',
						Errors,
						Success,
						Warnings: [],
					},
				],
			};
		},
		removeDocuments: (input) => {
			for (const ref of input.DocumentRefs) {
				const row = byRef(ref);
				if (row?.registry !== input.Ref) refuse('Document is not in ScanSheet');
				delete row.registry;
			}
			return { data: [{ DocumentRefs: { Success: input.DocumentRefs, Errors: [] } }] };
		},
		getScanSheet: (input) => {
			const sheet =
				state.registries.find(({ Ref }) => Ref === input.Ref) ??
				refuse('ScanSheet not found', '20001300961');
			return {
				data: [{ ...sheet, Count: active().filter((row) => row.registry === sheet.Ref).length }],
			};
		},
		getScanSheetList: (input) => paged(state.registries, { Page: input.Page }),
		deleteScanSheet: (input) => ({
			data: input.ScanSheetRefs.map((Ref) => {
				const sheet = state.registries.find((row) => row.Ref === Ref);
				if (!sheet) return { Ref, Error: 'ScanSheet not found' };
				state.registries = state.registries.filter((row) => row !== sheet);
				for (const row of active()) if (row.registry === Ref) delete row.registry;
				return { Ref, Number: sheet.Number };
			}),
		}),
	};

	const OPEN = new Set(['getCities', 'getWarehouses', 'getStreet']);

	function answer({ apiKey, modelName, calledMethod, methodProperties }) {
		const envelope = {
			success: true,
			data: [],
			errors: [],
			warnings: [],
			info: [],
			errorCodes: [],
		};
		try {
			if (!OPEN.has(calledMethod) && apiKey !== KEY) refuse('API key expired', '20000200068');
			const method = methods[`${modelName}.${calledMethod}`] ?? methods[calledMethod];
			if (!method) refuse(`Model or method is not valid: ${modelName}.${calledMethod}`);
			return { ...envelope, ...method(methodProperties ?? {}) };
		} catch (refusal) {
			if (!(refusal instanceof Refusal)) throw refusal;
			return {
				...envelope,
				success: false,
				errors: [refusal.message],
				errorCodes: refusal.code ? [refusal.code] : [],
			};
		}
	}

	/** The fault set for a method, if any is left. */
	function takeFault(method) {
		const fault = state.faults.get(method) ?? state.faults.get('*');
		if (!fault) return undefined;
		if (--fault.times <= 0) state.faults.delete(fault.method);
		return fault.mode;
	}

	const json = (response, value, status = 200) => {
		response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
		response.end(JSON.stringify(value));
	};
	const html = (response, status) => {
		response.writeHead(status, { 'content-type': 'text/html' });
		response.end('<html><body><h1>Not available</h1></body></html>');
	};

	function setTracking({ number, code, arrivedDaysAgo = 0 }) {
		const row = state.waybills.find(({ IntDocNumber }) => IntDocNumber === number);
		if (!row) return false;
		row.code = String(code);
		row.updated = moment();
		if (['7', '8'].includes(row.code)) {
			const day = 86_400_000;
			row.arrived = moment(new Date(Date.now() - arrivedDaysAgo * day));
			row.keepUntil = moment(new Date(Date.now() + (5 - arrivedDaysAgo) * day)).slice(0, 10);
		}
		return true;
	}

	function print(url, response) {
		const path = decodeURIComponent(url.pathname);
		const key = /\/apiKey\/([^/]+)$/.exec(path)?.[1];
		state.log.push({ method: 'print', path: path.replace(/\/apiKey\/.*$/, '') });
		const fault = takeFault('print');
		if (fault === 'down') return html(response, 503);
		if (key !== KEY || fault === 'garbage') return html(response, 200);

		const sheet = /\/scanSheet\/printScanSheet\/refs\[\]\/([^/]+)/.exec(path)?.[1];
		const asked = [...path.matchAll(/orders\[\]\/([^/]+)/g)].map((match) => match[1]);
		const rows = asked.map((value) =>
			active().find(({ Ref, IntDocNumber }) => Ref === value || IntDocNumber === value),
		);
		const registry = state.registries.find(({ Ref }) => Ref === sheet);
		if (sheet ? !registry : !rows.length || rows.includes(undefined)) return html(response, 200);
		for (const row of rows) row.printed = true;
		if (registry) registry.Printed = '1';
		response.writeHead(200, { 'content-type': 'application/pdf' });
		return response.end(
			pdf(
				registry
					? ['STAND-IN REGISTRY', registry.Number]
					: ['STAND-IN LABEL, NOT VALID', ...rows.map(({ IntDocNumber }) => IntDocNumber)],
			),
		);
	}

	const server = http.createServer(async (request, response) => {
		const url = new URL(request.url, 'http://stand-in');
		if (request.method === 'GET' && url.pathname === '/health') return json(response, { ok: true });
		if (request.method === 'GET' && url.pathname === '/_state') {
			const { waybills, registries, contacts, messages, log } = state;
			return json(response, {
				waybills: waybills.filter((row) => !row.deleted),
				registries,
				contacts,
				messages,
				log,
			});
		}
		if (request.method === 'GET') return print(url, response);

		let text = '';
		for await (const chunk of request) text += chunk;
		const body = text ? JSON.parse(text) : {};
		if (url.pathname === '/_reset') {
			state = createState();
			return json(response, { ok: true });
		}
		if (url.pathname === '/_notify') {
			state.messages.push(body.text);
			return json(response, { ok: true });
		}
		if (url.pathname === '/_control') {
			if (body.listDelay !== undefined) state.listDelay = body.listDelay;
			if (body.freezeList !== undefined) {
				state.frozenList = body.freezeList ? structuredClone(active()) : undefined;
			}
			if (body.deleteAfterList) state.deleteAfterList = body.deleteAfterList;
			if (body.method) state.faults.set(body.method, { times: 1, ...body });
			return json(response, { ok: true });
		}
		if (url.pathname === '/_track') return json(response, { ok: setTracking(body) });

		const name = `${body.modelName}.${body.calledMethod}`;
		state.log.push({
			method: name,
			properties: body.methodProperties,
			hasKey: Boolean(body.apiKey),
		});
		const fault = takeFault(state.faults.has(name) ? name : body.calledMethod) ?? undefined;
		switch (fault) {
			// The connection is cut before anything is done.
			case 'cut':
				return request.socket.destroy();
			// The work is done late and the answer comes with it.
			case 'slow':
				await new Promise((resolve) => setTimeout(resolve, 8000));
				return json(response, answer(body));
			// The work is done and the answer is lost.
			case 'lost':
				answer(body);
				return request.socket.destroy();
			// The work is done and the answer is not readable.
			case 'garbled':
				answer(body);
				return html(response, 200);
			case 'down':
				return html(response, 503);
			case 'limit':
				return json(response, {
					success: false,
					data: [],
					errors: ['To many requests'],
					errorCodes: [],
				});
			// Errors as an object, which the real service also does.
			case 'object':
				return json(response, {
					success: false,
					data: [],
					errors: { 1: `Phone 380671234567 is not valid, apiKey: ${KEY}` },
					errorCodes: { 1: '99999999999' },
				});
			default:
				return json(response, answer(body));
		}
	});
	return { server, setTracking, state: () => state };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const port = Number(process.env.PORT ?? 5699);
	createStandIn().server.listen(port, process.env.HOST ?? '127.0.0.1', () => {
		console.log(`Stand-in for Nova Poshta: http://127.0.0.1:${port} (API key: ${KEY})`);
	});
}
