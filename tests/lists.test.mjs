import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import {
	byId,
	byName,
	byNumber,
	CONTACT,
	execute,
	NovaPoshtaApi,
	order,
	search,
	SENDER,
	startStandIn,
} from './helpers.mjs';

let api;
before(async () => (api = await startStandIn()));
beforeEach(() => api.reset());
after(() => api.stop());

const run = (params, options) => execute(api.credentials, params, options);
const find = (method, options) => search(api.credentials, method, options);

test('list of cities: search, then more on scroll until the end', async () => {
	const { results } = await find('searchCities', { filter: 'Миколаївка' });
	assert.deepEqual(
		results.map(({ name }) => name),
		['Миколаївка, Одеська', 'Миколаївка, Донецька'],
	);
	const names = new Set();
	let token;
	let pages = 0;
	do {
		const page = await find('searchCities', { token });
		page.results.forEach(({ value }) => names.add(value));
		token = page.paginationToken;
		pages++;
	} while (token);
	assert.equal(pages, 3);
	assert.equal(names.size, 127);
});

test('list of branches: needs the city, follows it, has pages', async () => {
	assert.match((await find('searchRecipientBranches')).results[0].name, /Choose the city/);
	const params = { recipientCity: byName('Київ') };
	const first = await find('searchRecipientBranches', { params });
	assert.equal(first.results.length, 50);
	assert.equal(first.paginationToken, '2');
	const last = await find('searchRecipientBranches', { params, token: '3' });
	assert.equal(last.results.length, 30);
	assert.equal(last.paginationToken, undefined);
	const filtered = await find('searchRecipientBranches', { params, filter: '№130' });
	assert.equal(filtered.results.length, 1);
});

test('lists of senders, contacts, addresses, streets, waybills and registries', async () => {
	const params = { sender: byId(SENDER), recipientCity: byName('Львів') };
	assert.equal((await find('searchSenders')).results[0].value, SENDER);
	assert.equal((await find('searchSenders', { filter: 'немає' })).results.length, 0);
	assert.equal((await find('searchContacts', { params })).results[0].value, CONTACT);
	assert.match((await find('searchContacts')).results[0].name, /Choose the sender/);
	assert.equal((await find('searchSenderAddresses', { params })).results.length, 1);
	assert.equal((await find('searchRecipientStreets', { params })).results.length, 2);
	const [{ json }] = await run(order());
	assert.equal((await find('searchWaybills', { filter: '1042' })).results[0].value, json.ref);
	await run({ resource: 'registry', operation: 'addWaybills', waybillNumbers: json.number });
	assert.equal((await find('searchRegistries')).results.length, 1);
});

test('get many: limits, filters and the raw answer', async () => {
	const branches = (more) => run({ resource: 'branch', city: byName('Львів'), ...more });
	assert.equal((await branches()).length, 6);
	assert.equal((await branches({ filters: { kind: 'locker' } })).length, 2);
	assert.equal((await branches({ filters: { kind: 'branch' }, limit: 3 })).length, 3);
	assert.ok((await branches({ simplify: false }))[0].json.SiteKey === undefined);
	assert.ok((await branches({ simplify: false }))[0].json.TotalMaxWeightAllowed);
	const all = await run({ resource: 'branch', city: byName('Київ'), returnAll: true });
	assert.equal(all.length, 130);
	const streets = await run({ resource: 'street', city: byName('Львів'), search: 'Зраз' });
	assert.equal(streets[0].json.name, 'Зразкова');
});

test('senders and contacts', async () => {
	assert.equal((await run({ resource: 'sender' }))[0].json.ref, SENDER);
	const [address] = await run({
		resource: 'sender',
		operation: 'getAddresses',
		sender: byId(SENDER),
	});
	assert.equal(address.json.city, 'Київ');

	const contact = { resource: 'contact', sender: byId(SENDER) };
	const person = { firstName: 'Ірина', lastName: 'Зразок', phone: '050 111 22 33' };
	const [{ json: created }] = await run({ ...contact, operation: 'create', ...person });
	assert.equal(created.phone, '380501112233');
	const [{ json: updated }] = await run({
		...contact,
		operation: 'update',
		contact: byId(created.ref),
		...person,
		firstName: 'Марія',
	});
	assert.equal(updated.firstName, 'Марія');
	assert.equal((await run({ ...contact, operation: 'getAll' })).length, 2);
	await run({ ...contact, operation: 'delete', contact: byId(created.ref) });
	assert.equal((await run({ ...contact, operation: 'getAll' })).length, 1);
	await assert.rejects(run({ ...contact, operation: 'create', ...person, phone: '1' }), /phone/);
});

test('registry: from creation to deletion', async () => {
	const numbers = [];
	for (const orderReference of ['a', 'b', 'c']) {
		numbers.push((await run(order({ orderReference })))[0].json.number);
	}
	const registry = { resource: 'registry' };
	const [{ json: created }] = await run({
		...registry,
		operation: 'addWaybills',
		waybillNumbers: numbers.slice(0, 2).join(','),
	});
	assert.deepEqual(created.added, numbers.slice(0, 2));
	assert.deepEqual(created.notAdded, []);

	// One of the two is already inside. The answer still says success.
	const [{ json: extended }] = await run({
		...registry,
		operation: 'addWaybills',
		targetRegistry: byId(created.ref),
		waybillNumbers: `${numbers[1]} ${numbers[2]}`,
	});
	assert.equal(extended.ref, created.ref);
	assert.deepEqual(extended.added, [numbers[2]]);
	assert.equal(extended.notAdded[0].number, numbers[1]);
	assert.match(extended.notAdded[0].reason, /ScanSheet/);

	await assert.rejects(
		run({ ...registry, operation: 'addWaybills', waybillNumbers: numbers[0] }),
		/No waybill was added/,
	);

	const target = { ...registry, registry: byId(created.ref) };
	assert.equal((await run({ ...target, operation: 'get' }))[0].json.waybillCount, 3);
	const [{ json: removed }] = await run({
		...target,
		operation: 'removeWaybills',
		waybillNumbers: numbers[0],
	});
	assert.deepEqual(removed.removed, [numbers[0]]);
	const [file] = await run({ ...target, operation: 'download' });
	assert.equal(file.binary.data.mimeType, 'application/pdf');
	assert.equal((await run({ ...registry, operation: 'getAll' })).length, 1);
	await run({ ...target, operation: 'delete' });
	assert.equal((await run({ ...registry, operation: 'getAll' })).length, 0);
	await assert.rejects(run({ ...target, operation: 'delete' }), /was not deleted/);
});

test('tracking: many items go in one request, each gets its own answer', async () => {
	const [{ json }] = await run(order());
	const params = { resource: 'tracking', operation: 'getStatus' };
	const output = await run(
		[
			{ ...params, trackingNumbers: json.number },
			{ ...params, trackingNumbers: '20450000008888, 20450000009999' },
			{ ...params, trackingNumbers: '?' },
		],
		{ continueOnFail: true },
	);
	assert.deepEqual(
		output.map(({ json: row, pairedItem }) => [row.state, pairedItem.item]),
		[
			['created', 0],
			['notFound', 1],
			['notFound', 1],
			[undefined, 2],
		],
	);
	const requests = (await api.state()).log.filter(({ method }) => /getStatus/.test(method));
	assert.equal(requests.length, 1);
});

test('tracking: more than a hundred numbers are split', async () => {
	const numbers = Array.from({ length: 250 }, (_, index) => String(20450000010000 + index));
	const output = await run({
		resource: 'tracking',
		operation: 'getStatus',
		trackingNumbers: numbers.join('\n'),
	});
	assert.equal(output.length, 250);
	const requests = (await api.state()).log.filter(({ method }) => /getStatus/.test(method));
	assert.deepEqual(
		requests.map(({ properties }) => properties.Documents.length),
		[100, 100, 50],
	);
});

test('reading is repeated after a break in service', async () => {
	await api.fail('getCities', 'down', 1);
	assert.equal((await run({ resource: 'city', search: 'Київ' })).length, 1);
	await api.fail('getCities', 'cut', 1);
	assert.equal((await run({ resource: 'city', search: 'Київ' })).length, 1);
});

test('credential: the key goes only to the two addresses in it', async () => {
	const { authenticate, test: check } = new NovaPoshtaApi();
	const credentials = {
		apiKey: ' key 1 ',
		apiUrl: 'https://api.novaposhta.ua/v2.0/json/',
		printUrl: 'https://my.novaposhta.ua',
	};
	const json = await authenticate(credentials, { url: credentials.apiUrl, body: { a: 1 } });
	assert.deepEqual(json.body, { a: 1, apiKey: 'key 1' });
	const print = await authenticate(credentials, {
		url: 'https://my.novaposhta.ua/orders/x/apiKey/{apiKey}',
	});
	assert.equal(print.url, 'https://my.novaposhta.ua/orders/x/apiKey/key%201');
	for (const url of [
		'https://example.com/',
		'https://my.novaposhta.ua.example.com/{apiKey}',
		'https://api.novaposhta.ua/v2.0/jsonx',
	]) {
		await assert.rejects(authenticate(credentials, { url, body: {} }), /only works with/);
	}

	// The rule of the test button against real answers of the stand-in.
	const answer = async (apiKey) => {
		const response = await fetch(api.credentials.apiUrl, {
			method: 'POST',
			body: JSON.stringify({ ...check.request.body, apiKey }),
		});
		return await response.json();
	};
	const [{ properties: rule }] = check.rules;
	assert.notEqual((await answer(api.credentials.apiKey))[rule.key], rule.value);
	assert.equal((await answer('wrong'))[rule.key], rule.value);
});

test('waybill picker: a number that is not a number', async () => {
	await assert.rejects(
		run({ resource: 'waybill', operation: 'get', waybill: byNumber('123') }),
		/not valid/,
	);
});

test('a list that ignores the page number does not repeat its rows', async () => {
	const output = await run({ resource: 'sender', operation: 'getAll', returnAll: true });
	assert.equal(output.length, 1);
});

test('registry: a lost answer to a removal does not claim that nothing happened', async () => {
	const [{ json: waybill }] = await run(order());
	const [{ json: registry }] = await run({
		resource: 'registry',
		operation: 'addWaybills',
		waybillNumbers: waybill.number,
	});
	await api.fail('removeDocuments', 'lost');
	await assert.rejects(
		run({
			resource: 'registry',
			operation: 'removeWaybills',
			registry: byId(registry.ref),
			waybillNumbers: waybill.number,
		}),
		(error) => {
			assert.match(error.description, /may have been made/);
			return true;
		},
	);
});

test('pickers: the text is looked for beyond the first page', async () => {
	await run(order({ orderReference: 'needle' }));
	const [{ properties }] = (await api.state()).log.filter(({ method }) =>
		method.endsWith('InternetDocumentGeneral.save'),
	);
	for (let index = 0; index < 100; index++) {
		await fetch(api.credentials.apiUrl, {
			method: 'POST',
			body: JSON.stringify({
				apiKey: api.credentials.apiKey,
				modelName: 'InternetDocumentGeneral',
				calledMethod: 'save',
				methodProperties: { ...properties, InfoRegClientBarcodes: `new-${index}` },
			}),
		});
	}
	const { results } = await find('searchWaybills', { filter: 'needle' });
	assert.equal(results.length, 1);
});

test('pickers: branches understand the same city names as the node', async () => {
	for (const city of ['м. Київ', 'м.Київ', 'Київ']) {
		const { results } = await find('searchSenderBranches', {
			params: { senderCity: { mode: 'name', value: city } },
		});
		assert.ok(results.length > 1, city);
	}
});
