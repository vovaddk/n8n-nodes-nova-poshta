import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import {
	byId,
	byName,
	byNumber,
	closedAddress,
	execute,
	KEY,
	order,
	startStandIn,
} from './helpers.mjs';

let api;
before(async () => (api = await startStandIn()));
beforeEach(() => api.reset());
after(() => api.stop());

const run = (params, options) => execute(api.credentials, params, options);
const sent = async (method) =>
	(await api.state()).log.filter((entry) => entry.method.endsWith(`.${method}`));

test('the main path: city, branch, waybill, label, tracking', async () => {
	const [city] = await run({ resource: 'city', search: 'Львів' });
	assert.equal(city.json.region, 'Львівська');
	const found = await run({ resource: 'branch', city: byId(city.json.ref) });
	const branch = found.find(({ json }) => json.number === '2');
	assert.equal(branch.json.maxPackageWeight, 30);

	const [{ json: waybill, pairedItem }] = await run(
		order({ recipientCity: byId(city.json.ref), recipientBranch: byId(branch.json.ref) }),
	);
	assert.match(waybill.number, /^\d{14}$/);
	assert.equal(waybill.alreadyExisted, false);
	assert.equal(waybill.orderReference, '1042');
	assert.ok(waybill.cost > 0);
	assert.deepEqual(pairedItem, { item: 0 });

	const [label] = await run({
		resource: 'waybill',
		operation: 'downloadLabel',
		waybillNumbers: waybill.number,
	});
	assert.equal(label.binary.data.mimeType, 'application/pdf');
	assert.equal(label.binary.data.fileName, `${waybill.number}.pdf`);
	assert.equal(Buffer.from(label.binary.data.data, 'base64').subarray(0, 5).toString(), '%PDF-');

	await api.track(waybill.number, '7');
	const [status] = await run({
		resource: 'tracking',
		operation: 'getStatus',
		trackingNumbers: waybill.number,
	});
	assert.equal(status.json.state, 'atBranch');
	assert.equal(status.json.orderReference, '1042');
	assert.ok(status.json.freeStorageUntil);
});

test('the request has everything Nova Poshta needs', async () => {
	await run(
		order({
			recipientBranch: byNumber('Відділення №2: вул. Прикладна, 2'),
			additionalFields: {
				cashOnDelivery: 450,
				morePackages: { package: [{ weight: 2, length: 10, width: 10, height: 10 }] },
			},
		}),
	);
	const [{ properties }] = await sent('save').then((all) =>
		all.filter(({ method }) => method.startsWith('InternetDocument')),
	);
	assert.equal(properties.ServiceType, 'WarehouseWarehouse');
	assert.equal(properties.Weight, '3.5');
	assert.equal(properties.SeatsAmount, '2');
	assert.equal(properties.OptionsSeat[0].volumetricVolume, '1.5');
	assert.equal(properties.RecipientsPhone, '380671234567');
	assert.equal(properties.SendersPhone, '380670000001');
	assert.equal(properties.InfoRegClientBarcodes, '1042');
	assert.deepEqual(properties.BackwardDeliveryData, [
		{ PayerType: 'Recipient', CargoType: 'Money', RedeliveryString: '450' },
	]);
	assert.match(properties.DateTime, /^\d{2}\.\d{2}\.\d{4}$/);
});

test('payment control replaces the money transfer', async () => {
	await run(
		order({ additionalFields: { cashOnDelivery: 100, cashOnDeliveryType: 'paymentControl' } }),
	);
	const { waybills } = await api.state();
	assert.equal(waybills[0].AfterpaymentOnGoodsCost, '100');
	assert.equal(waybills[0].BackwardDeliveryData, undefined);
});

test('delivery by courier saves the address first', async () => {
	await run(
		order({
			deliverTo: 'address',
			recipientStreet: byName('вул. Прикладна'),
			recipientBuilding: '7',
			additionalFields: { recipientFlat: '3' },
		}),
	);
	const { waybills } = await api.state();
	assert.equal(waybills[0].ServiceType, 'WarehouseDoors');
	const [address] = (await sent('save')).filter(({ method }) => method.startsWith('Address'));
	assert.equal(address.properties.Flat, '3');
});

test('parcel locker: recognized by the branch, limits are checked', async () => {
	await run(order({ recipientBranch: byNumber('77') }));
	assert.equal((await api.state()).waybills[0].ServiceType, 'WarehousePostomat');

	await assert.rejects(
		run(order({ orderReference: 'big', recipientBranch: byNumber('77'), length: 70, weight: 25 })),
		(error) => /up to 20 kg/.test(error.message) && /60×40×30/.test(error.description),
	);
	assert.equal((await api.state()).waybills.length, 1);
});

test('a branch and a locker with one number are told apart by the text', async () => {
	await run(order({ orderReference: 'a', recipientBranch: byNumber('Відділення №5') }));
	await run(order({ orderReference: 'b', recipientBranch: byNumber('Поштомат №5') }));
	const { waybills } = await api.state();
	assert.deepEqual(
		waybills.map(({ ServiceType }) => ServiceType),
		['WarehouseWarehouse', 'WarehousePostomat'],
	);
});

test('a closed branch is turned down before creation', async () => {
	await assert.rejects(run(order({ recipientBranch: byNumber('3') })), /does not accept parcels/);
});

test('wrong input: all problems at once and nothing is created', async () => {
	await assert.rejects(
		run(
			order({
				recipientPhone: '123',
				weight: 0,
				recipientFirstName: 'John',
				declaredValue: 100,
				additionalFields: { cashOnDelivery: 200, paymentMethod: 'NonCash' },
			}),
		),
		(error) => {
			assert.match(error.message, /and 4 more/);
			for (const word of [
				'phone',
				'weight',
				'first name',
				'Cash on delivery',
				'only pay in cash',
			]) {
				assert.match(error.description, new RegExp(word));
			}
			return true;
		},
	);
	const { waybills, log } = await api.state();
	assert.equal(waybills.length, 0);
	assert.ok(!log.some(({ method }) => method.endsWith('.save')));
});

test('city by name: two with one name need the region', async () => {
	const params = { resource: 'branch', operation: 'getAll' };
	await assert.rejects(run({ ...params, city: byName('Миколаївка') }), (error) => {
		assert.match(error.message, /2 cities/);
		assert.match(error.description, /Донецька/);
		return true;
	});
	await assert.rejects(run({ ...params, city: byName('Немає') }), /was not found/);
	const [{ json }] = await run({
		resource: 'waybill',
		operation: 'estimate',
		senderCity: byName('м. Київ'),
		recipientCity: byName('Миколаївка, Одеська обл.'),
	});
	assert.ok(json.price > 0);
});

test('estimate gives price, fee and date and creates nothing', async () => {
	const [{ json }] = await run({
		resource: 'waybill',
		operation: 'estimate',
		senderCity: byName('Київ'),
		recipientCity: byName('Львів'),
		weight: 2,
		declaredValue: 1000,
		additionalFields: { cashOnDelivery: 1000 },
	});
	assert.equal(json.total, json.price + json.cashOnDeliveryFee);
	assert.equal(json.cashOnDeliveryFee, 40);
	assert.equal(json.currency, 'UAH');
	assert.match(json.estimatedDelivery, /^\d{4}-\d{2}-\d{2}T/);
	assert.equal((await api.state()).waybills.length, 0);
});

test('get, list, update and delete', async () => {
	const [{ json: first }] = await run(order({ orderReference: 'one' }));
	await run(order({ orderReference: 'two' }));

	const listed = await run({ resource: 'waybill', operation: 'getAll', returnAll: true });
	assert.deepEqual(
		listed.map(({ json }) => json.orderReference),
		['two', 'one'],
	);
	assert.equal((await run({ resource: 'waybill', operation: 'getAll', limit: 1 })).length, 1);

	const waybill = byNumber(first.number);
	const [{ json: got }] = await run({ resource: 'waybill', operation: 'get', waybill });
	assert.equal(got.ref, first.ref);

	const [{ json: updated }] = await run(
		order({ operation: 'update', waybill, orderReference: 'one', weight: 9 }),
	);
	assert.equal(updated.updated, true);
	assert.ok(updated.cost > first.cost);

	const [{ json: deleted }] = await run({ resource: 'waybill', operation: 'delete', waybill });
	assert.equal(deleted.deleted, true);
	assert.equal((await api.state()).waybills.length, 1);
	await assert.rejects(run({ resource: 'waybill', operation: 'get', waybill }), /was not found/);
});

test('a printed waybill cannot be changed, and the message says why', async () => {
	const [{ json }] = await run(order());
	await run({ resource: 'waybill', operation: 'downloadLabel', waybillNumbers: json.number });
	await assert.rejects(
		run({ resource: 'waybill', operation: 'delete', waybill: byNumber(json.number) }),
		(error) => /already printed/.test(error.description),
	);
});

test('delete: a lost answer is not a problem', async () => {
	const [{ json }] = await run(order());
	await api.fail('InternetDocumentGeneral.delete', 'lost');
	const [{ json: deleted }] = await run({
		resource: 'waybill',
		operation: 'delete',
		waybill: byNumber(json.number),
	});
	assert.equal(deleted.deleted, true);
});

test('several labels come in one file', async () => {
	const numbers = [];
	for (const orderReference of ['a', 'b']) {
		numbers.push((await run(order({ orderReference })))[0].json.number);
	}
	const [label] = await run({
		resource: 'waybill',
		operation: 'downloadLabel',
		waybillNumbers: numbers.join(', '),
		labelFormat: 'label100Zebra',
		binaryPropertyName: 'labels',
	});
	const text = Buffer.from(label.binary.labels.data, 'base64').toString('latin1');
	for (const number of numbers) assert.ok(text.includes(number));
});

test('label: a page instead of a file is not passed on', async () => {
	const download = (waybillNumbers) =>
		run({ resource: 'waybill', operation: 'downloadLabel', waybillNumbers });
	await assert.rejects(download('20450000009999'), /page instead of a PDF/);
	await assert.rejects(download('../../x'), /is not a waybill number/);
});

test('continue on fail: one wrong order does not stop the others', async () => {
	const output = await run(
		[
			order({ orderReference: 'a' }),
			order({ orderReference: 'b', recipientPhone: '1' }),
			order({ orderReference: 'c' }),
		],
		{ continueOnFail: true },
	);
	assert.equal(output.length, 3);
	assert.ok(output[0].json.number && output[2].json.number);
	assert.match(output[1].json.error, /phone/);
	assert.ok(output[1].json.advice);
	assert.deepEqual(output[1].pairedItem, { item: 1 });
});

test('without continue on fail the message names the item', async () => {
	await assert.rejects(
		run([order({ orderReference: 'a' }), order({ orderReference: 'b', weight: 0 })]),
		(error) => error.context.itemIndex === 1,
	);
});

test('a batch asks for the same city and branch once', async () => {
	await run(Array.from({ length: 5 }, (_, index) => order({ orderReference: `n${index}` })));
	assert.equal((await sent('getCities')).length, 2);
	assert.equal((await sent('getWarehouses')).length, 2);
	assert.equal((await sent('getDocumentList')).length, 1);
});

test('the key is never in a message, whatever Nova Poshta answers', async () => {
	await api.fail('InternetDocumentGeneral.save', 'object');
	await assert.rejects(run(order()), (error) => {
		const text = `${error.message} ${error.description} ${error.stack} ${JSON.stringify(error)}`;
		assert.match(error.message, /Phone \[phone\] is not valid/);
		assert.ok(!text.includes(KEY) && !text.includes('671234567'));
		return true;
	});
	const wrong = { ...api.credentials, apiKey: 'wrong-key-7' };
	await assert.rejects(execute(wrong, order()), (error) => {
		assert.match(error.description, /API key/);
		assert.ok(!JSON.stringify(error).includes('wrong-key-7'));
		return true;
	});
});

test('no connection: the message has no address and no key', async () => {
	const credentials = { ...api.credentials, apiUrl: await closedAddress() };
	await assert.rejects(execute(credentials, { resource: 'city' }), (error) => {
		const text = `${error.message} ${error.description} ${error.stack} ${JSON.stringify(error)}`;
		assert.match(error.message, /could not be reached/);
		assert.ok(!text.includes(KEY));
		return true;
	});
});

const update = (more = {}) => ({ ...order(more), operation: 'update' });
const DOCUMENT = 'InternetDocumentGeneral';

test('update: a lost answer is asked for again', async () => {
	const [{ json }] = await execute(api.credentials, order());
	await api.fail(`${DOCUMENT}.update`, 'lost');
	const change = update({ waybill: byId(json.ref), weight: 9 });
	const [updated] = await execute(api.credentials, change);
	assert.equal(updated.json.number, json.number);
	assert.equal((await api.state()).waybills[0].Weight, '9');
});

test('update: when every answer is lost, the message does not say that nothing changed', async () => {
	const [{ json }] = await execute(api.credentials, order());
	await api.fail(`${DOCUMENT}.update`, 'lost', 4);
	await assert.rejects(
		execute(api.credentials, update({ waybill: byId(json.ref), weight: 9 })),
		(error) => {
			assert.match(error.description, /may have been made/);
			return true;
		},
	);
});

test('a refusal of Nova Poshta names the item too', async () => {
	await api.fail(`${DOCUMENT}.save`, 'object');
	const orders = [order({ orderReference: 'a', weight: 0 }), order({ orderReference: 'b' })];
	const output = await execute(api.credentials, orders, { continueOnFail: true });
	assert.deepEqual(
		output.map(({ error }) => error.context.itemIndex),
		[0, 1],
	);
	assert.match(output[1].json.error, /^Nova Poshta: /);
	assert.ok(output[1].json.advice);
});

test('a very long city from an order form is turned down at once', async () => {
	const started = performance.now();
	const long = `Львів, a${' '.repeat(300_000)}x`;
	await assert.rejects(
		execute(api.credentials, order({ recipientCity: { mode: 'name', value: long } })),
		/The value of the field "recipientCity" is too long/,
	);
	assert.ok(performance.now() - started < 2000);
	assert.equal((await api.state()).waybills.length, 0);
});

test('update: a lost answer and then a rate limit is still not "nothing changed"', async () => {
	const [{ json }] = await execute(api.credentials, order());
	await api.fail(`${DOCUMENT}.update`, 'lost');
	await api.fail('update', 'limit', 3);
	await assert.rejects(
		execute(api.credentials, update({ waybill: byId(json.ref), weight: 9 })),
		(error) => {
			assert.match(error.description, /may have been made/);
			return true;
		},
	);
	assert.equal((await api.state()).waybills[0].Weight, '9');
});
