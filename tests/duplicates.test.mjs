import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { byId, execute, later, order, startStandIn } from './helpers.mjs';

let api;
before(async () => (api = await startStandIn()));
beforeEach(() => api.reset());
after(() => api.stop());

const SAVE = 'InternetDocumentGeneral.save';
const create = (more) => execute(api.credentials, order(more)).then(([{ json }]) => json);
const saved = async () => (await api.state()).log.filter(({ method }) => method === SAVE).length;
const count = async () => (await api.state()).waybills.length;

test('running again returns the same waybill', async () => {
	const first = await create();
	later(4);
	const second = await create();
	assert.equal(second.number, first.number);
	assert.equal(second.alreadyExisted, true);
	assert.equal(await count(), 1);
	assert.equal(await saved(), 1);
});

test('it can stop instead of returning the old waybill', async () => {
	const { number } = await create();
	await assert.rejects(create({ options: { ifExists: 'stop' } }), new RegExp(number));
});

for (const mode of ['lost', 'garbled']) {
	test(`answer ${mode}: the waybill is found by the order reference`, async () => {
		await api.fail(SAVE, mode);
		const result = await create();
		assert.equal(result.foundAfterLostAnswer, true);
		assert.match(result.number, /^\d{14}$/);
		assert.equal(await count(), 1);
		assert.equal(await saved(), 1);
	});
}

test('answer lost and the list is late: it looks again', async () => {
	await api.listDelay(1);
	await api.fail(SAVE, 'lost');
	const result = await create();
	assert.equal(result.foundAfterLostAnswer, true);
	assert.equal(await count(), 1);
});

test('answer lost before the work: no second attempt in this run, the next run creates it', async () => {
	await api.fail(SAVE, 'cut');
	await assert.rejects(create(), (error) => {
		assert.match(error.message, /not known whether/);
		assert.match(error.description, /same order reference/);
		return true;
	});
	assert.equal(await saved(), 1);
	assert.equal(await count(), 0);

	// The list may still be late, so the node does not take it for a proof yet.
	await assert.rejects(create(), /not known whether/);
	assert.equal(await saved(), 1);

	later(4);
	const result = await create();
	assert.equal(result.alreadyExisted, false);
	assert.equal(await count(), 1);
});

test('rate limit: nothing was done, so it is sent again', async () => {
	await api.fail(SAVE, 'limit', 2);
	const result = await create();
	assert.equal(result.alreadyExisted, false);
	assert.equal(await saved(), 3);
	assert.equal(await count(), 1);
});

test('the check itself does not work: nothing is created', async () => {
	await api.fail('getDocumentList', 'down', 10);
	await assert.rejects(create(), /HTTP 503/);
	assert.equal(await saved(), 0);
});

test('two executions at the same moment create one waybill', async () => {
	const results = await Promise.all([create(), create(), create()]);
	assert.equal(new Set(results.map(({ number }) => number)).size, 1);
	assert.equal(results.filter(({ alreadyExisted }) => !alreadyExisted).length, 1);
	assert.equal(await count(), 1);
});

test('the same order twice in one input creates one waybill', async () => {
	const output = await execute(api.credentials, [order(), order()]);
	assert.equal(output[0].json.number, output[1].json.number);
	assert.equal(await count(), 1);
});

test('the waybill is found beyond the first page of the list', async () => {
	const first = await create({ orderReference: 'old' });
	// Newer waybills push it to the second page.
	const { log } = await api.state();
	const { properties } = log.find(({ method }) => method === SAVE);
	for (let index = 0; index < 105; index++) {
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
	assert.equal(await count(), 106);
	later(4);
	const again = await create({ orderReference: 'old' });
	assert.equal(again.number, first.number);
	assert.equal(again.alreadyExisted, true);
});

test('the list is late: the second item with the same order does not create another', async () => {
	await api.listDelay(3);
	const output = await execute(api.credentials, [order(), order()]);
	assert.equal(output[0].json.number, output[1].json.number);
	assert.equal(await count(), 1);
});

test('unknown result, then the same order in the next item: it is not sent again', async () => {
	await api.fail(SAVE, 'cut');
	const output = await execute(api.credentials, [order(), order()], { continueOnFail: true });
	for (const { json } of output) assert.match(json.error, /not known whether/);
	assert.equal(await saved(), 1);
});

test('a list read while another execution was still creating is not trusted', async () => {
	await api.fail(SAVE, 'slow');
	const first = create({ orderReference: 'X' });
	// The first request must be on its way before the second execution reads the list.
	while ((await saved()) === 0) await new Promise((resolve) => setImmediate(resolve));
	const output = await execute(api.credentials, [
		order({ orderReference: 'Y' }),
		order({ orderReference: 'X' }),
	]);
	assert.equal(output[1].json.number, (await first).number);
	assert.equal(await count(), 2);
});

test('a waybill deleted while the pages are read does not hide another one', async () => {
	const first = await create({ orderReference: 'old' });
	const { log } = await api.state();
	const { properties } = log.find(({ method }) => method === SAVE);
	const numbers = [];
	for (let index = 0; index < 100; index++) {
		const response = await fetch(api.credentials.apiUrl, {
			method: 'POST',
			body: JSON.stringify({
				apiKey: api.credentials.apiKey,
				modelName: 'InternetDocumentGeneral',
				calledMethod: 'save',
				methodProperties: { ...properties, InfoRegClientBarcodes: `new-${index}` },
			}),
		});
		numbers.push((await response.json()).data[0].IntDocNumber);
	}
	later(4);
	await api.deleteAfterList(numbers.at(-1));
	const again = await create({ orderReference: 'old' });
	assert.equal(again.number, first.number);
	assert.equal(await count(), 100);
});

test('a deleted waybill can be created again at once', async () => {
	const first = await create();
	await execute(api.credentials, {
		resource: 'waybill',
		operation: 'delete',
		waybill: byId(first.ref),
	});
	const second = await create();
	assert.notEqual(second.number, first.number);
	assert.equal(second.alreadyExisted, false);
});

test('the answer is lost and the list is down too: the message does not say "not created"', async () => {
	await api.fail(SAVE, 'lost');
	const creating = create();
	const check = assert.rejects(creating, (error) => {
		assert.match(error.message, /not known whether/);
		assert.doesNotMatch(error.description, /No waybill was created/);
		return true;
	});
	while ((await saved()) === 0) await new Promise((resolve) => setImmediate(resolve));
	await api.fail('getDocumentList', 'down', 12);
	await check;
	assert.equal(await count(), 1);

	// The list works again and answers the question.
	const again = await create();
	assert.equal(again.alreadyExisted, true);
	assert.equal(await count(), 1);
});

test('two credentials with the same key are one account', async () => {
	const results = await Promise.all(
		['credential-1', 'credential-2'].map((credentialId) =>
			execute(api.credentials, order(), { credentialId }),
		),
	);
	assert.equal(new Set(results.map(([{ json }]) => json.number)).size, 1);
	assert.equal(await count(), 1);
});

test('an update gives the waybill another reference: creating with it finds this waybill', async () => {
	const first = await create({ orderReference: 'A' });
	await api.freezeList(true);
	const waybill = byId(first.ref);
	await execute(api.credentials, order({ operation: 'update', waybill, orderReference: 'B' }));
	const second = await create({ orderReference: 'B' });
	assert.equal(second.number, first.number);
	// The late list still shows the old reference, which is free now.
	const third = await create({ orderReference: 'A' });
	assert.notEqual(third.number, first.number);
	assert.equal(await count(), 2);
});

test('a deleted waybill that the late list still shows is not given back', async () => {
	const first = await create();
	await api.freezeList(true);
	await execute(api.credentials, {
		resource: 'waybill',
		operation: 'delete',
		waybill: byId(first.ref),
	});
	const second = await create();
	assert.notEqual(second.number, first.number);
	assert.equal(second.alreadyExisted, false);
});
