import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, beforeEach, test } from 'node:test';
import { execute, load, now, order, publishTrigger, startStandIn } from './helpers.mjs';

const { ObservableObject } = createRequire(import.meta.url)('n8n-workflow');
const { takeChanges, toWatch } = load('shared/changes.js');

let api;
before(async () => (api = await startStandIn()));
beforeEach(() => api.reset());
after(() => api.stop());

const create = async (orderReference) =>
	(await execute(api.credentials, order({ orderReference })))[0].json.number;

test('a change is reported once, silence before and after', async () => {
	const number = await create('1');
	const trigger = publishTrigger(api.credentials, { watch: 'account' });
	assert.equal(await trigger.check(), null);
	assert.equal(await trigger.check(), null);

	await api.track(number, '5');
	const [event] = await trigger.check();
	assert.equal(event.state, 'inTransit');
	assert.equal(event.previousState, 'created');
	assert.equal(event.orderReference, '1');
	assert.match(event.eventId, new RegExp(`^${number}-5-\\d+$`));
	assert.equal(await trigger.check(), null);

	// Another code of the same state is not a new state.
	await api.track(number, '6');
	assert.equal(await trigger.check(), null);
	await api.track(number, '7');
	assert.equal((await trigger.check())[0].state, 'atBranch');
});

test('the option reports every status inside a state', async () => {
	const number = await create('1');
	const trigger = publishTrigger(api.credentials, { options: { everyStatus: true } });
	await trigger.check();
	await api.track(number, '5');
	await trigger.check();
	await api.track(number, '6');
	assert.equal((await trigger.check())[0].statusCode, '6');
});

test('only the chosen states start the workflow, the others are remembered', async () => {
	const number = await create('1');
	const trigger = publishTrigger(api.credentials, { states: ['received'] });
	await trigger.check();
	await api.track(number, '7');
	assert.equal(await trigger.check(), null);
	await api.track(number, '9');
	const [event] = await trigger.check();
	assert.equal(event.previousState, 'atBranch');
});

test('a waybill created after publishing is not missed, even if it moved at once', async () => {
	const trigger = publishTrigger(api.credentials, {});
	assert.equal(await trigger.check(), null);
	const number = await create('new');
	await api.track(number, '7');
	const [event] = await trigger.check();
	assert.equal(event.number, number);
	assert.equal(event.previousState, null);
});

test('the first check can report what it finds', async () => {
	await api.track(await create('1'), '7');
	const trigger = publishTrigger(api.credentials, { options: { reportFirst: true } });
	assert.equal((await trigger.check()).length, 1);
	assert.equal(await trigger.check(), null);
});

test('an unsuccessful check changes nothing, the next one reports', async () => {
	const number = await create('1');
	const trigger = publishTrigger(api.credentials, {});
	await trigger.check();
	await api.track(number, '7');
	const before = JSON.stringify(trigger.memory);
	await api.fail('getStatusDocuments', 'down', 2);
	await assert.rejects(trigger.check(), /503/);
	assert.equal(JSON.stringify(trigger.memory), before);
	assert.equal((await trigger.check()).length, 1);
});

test('one batch without an answer: the others are reported now, this one next time', async () => {
	const last = await create('1');
	const numbers = Array.from({ length: 100 }, (_, index) => String(20450000010000 + index));
	const trigger = publishTrigger(api.credentials, {
		watch: 'numbers',
		waybillNumbers: [last, ...numbers].join(','),
	});
	const second = await create('2');
	trigger.memory.scope = 'credential-1:numbers';
	trigger.memory.seen = { [last]: { c: '1', s: 'created', t: Date.now() } };
	await api.track(last, '7');
	await api.track(second, '7');
	// The first request has a hundred numbers with the known one, the second has one.
	await api.fail('getStatusDocuments', 'down', 2);
	assert.equal(await trigger.check(), null);
	assert.equal(trigger.logs.length, 1);
	assert.equal((await trigger.check())[0].number, last);
});

test('two checks at the same time do not report twice', async () => {
	const number = await create('1');
	const trigger = publishTrigger(api.credentials, {});
	await trigger.check();
	await api.track(number, '7');
	const results = await Promise.all([trigger.check(), trigger.check()]);
	assert.equal(results.filter(Boolean).length, 1);
});

test('after a restart the memory is read from the database and nothing repeats', async () => {
	const number = await create('1');
	const before = publishTrigger(api.credentials, {});
	await before.check();
	await api.track(number, '7');
	await before.check();
	const saved = JSON.parse(JSON.stringify(before.memory));
	const afterRestart = publishTrigger(api.credentials, {}, saved);
	assert.equal(await afterRestart.check(), null);
	await api.track(number, '9');
	assert.equal((await afterRestart.check())[0].state, 'received');
});

test('a manual test shows data and leaves the memory alone', async () => {
	await create('1');
	const trigger = publishTrigger(api.credentials, { mode: 'manual' });
	const [sample] = await trigger.check();
	assert.equal(sample.state, 'created');
	assert.deepEqual(trigger.memory, {});
});

test('chosen numbers: wrong ones are named', async () => {
	const trigger = publishTrigger(api.credentials, { watch: 'numbers', waybillNumbers: '1, 2' });
	await assert.rejects(trigger.check(), /"1" is not a waybill number/);
});

// Rules of the memory, without requests.
const DAY = 86_400_000;
const settings = { scope: 's', days: 14, states: [], everyStatus: false, reportFirst: false };
const take = (memory, listed, rows, now, more = {}) => {
	const { startedAt = now, ...own } = more;
	return takeChanges(memory, { ...settings, ...own }, { rows, listed, startedAt, now });
};
const row = (code) => new Map([['1', { StatusCode: code }]]);

test('memory: "not found" does not wipe a known status', () => {
	const memory = { scope: 's', seen: { 1: { c: '7', s: 'atBranch', t: 0 } } };
	assert.deepEqual(take(memory, ['1'], row('3'), 1), []);
	assert.deepEqual(take(memory, ['1'], row('7'), 2), []);
	assert.equal(memory.seen[1].c, '7');
});

test('memory: a finished parcel stays while it is listed and is forgotten after', () => {
	const memory = { scope: 's', seen: { 1: { c: '9', s: 'received', t: 0 } } };
	take(memory, ['1'], new Map(), 1);
	assert.ok(memory.seen[1]);
	take(memory, [], new Map(), 2);
	assert.ok(memory.seen[1], 'one empty list is not enough');
	take(memory, ['1'], new Map(), 3);
	take(memory, [], new Map(), DAY);
	take(memory, [], new Map(), 2.5 * DAY);
	assert.ok(memory.seen[1]);
	take(memory, [], new Map(), 4 * DAY);
	assert.equal(memory.seen[1], undefined);
});

test('memory: an unfinished parcel is followed after it leaves the list', () => {
	const memory = { scope: 's', seen: { 1: { c: '7', s: 'atBranch', t: 0 } } };
	assert.deepEqual(toWatch(memory, settings, ['2'], DAY), ['2', '1']);
	assert.deepEqual(toWatch(memory, settings, [], 61 * DAY), []);
});

test('memory: another account starts from nothing', () => {
	const memory = { scope: 'old', seen: { 1: { c: '7', s: 'atBranch', t: 0 } } };
	assert.deepEqual(toWatch(memory, settings, [], 1), []);
	assert.deepEqual(take(memory, ['1'], row('5'), 1), []);
	assert.equal(memory.seen[1].c, '5');
});

test('memory: every change is visible to n8n, which saves only what it sees', () => {
	const memory = ObservableObject.create({}, undefined, { ignoreEmptyOnFirstChild: true });
	const check = (code) => {
		memory.__dataChanged = false;
		take(memory, ['1'], row(code), 1);
		return memory.__dataChanged;
	};
	assert.equal(check('1'), true);
	assert.equal(check('5'), true);
	assert.equal(check('5'), false);
	assert.equal(check('7'), true);
});

test('memory: parcels that enter with a longer period are not news', () => {
	const memory = { scope: 's', days: 14, seen: {} };
	assert.deepEqual(take(memory, ['1'], row('9'), 1, { days: 30 }), []);
	assert.equal(memory.days, 30);
	const later = new Map([['2', { StatusCode: '7' }]]);
	assert.equal(take(memory, ['1', '2'], later, 2, { days: 30 }).length, 1);
});

test('memory: a slow check does not write an older status over a newer one', () => {
	const memory = { scope: 's', seen: { 1: { c: '7', s: 'atBranch', t: 100 } } };
	assert.deepEqual(take(memory, ['1'], row('5'), 200, { startedAt: 50 }), []);
	assert.equal(memory.seen[1].c, '7');
});

test('memory: a number taken out of the chosen ones is not followed', () => {
	const memory = { scope: 's', seen: { 1: { c: '5', s: 'inTransit', t: 0 } } };
	assert.deepEqual(toWatch(memory, { ...settings, days: 0 }, ['2'], 1), ['2']);
});

test('memory: a check that ran out of time is continued by the next one', () => {
	const memory = { scope: 's', seen: {} };
	const check = { rows: new Map(), listed: ['1', '2', '3'], startedAt: 1, now: 1 };
	takeChanges(memory, settings, { ...check, unchecked: '3' });
	assert.deepEqual(toWatch(memory, settings, ['1', '2', '3'], 2), ['3', '1', '2']);
	takeChanges(memory, settings, check);
	assert.deepEqual(toWatch(memory, settings, ['1', '2', '3'], 3), ['1', '2', '3']);
});

test('memory: a new parcel is news even while the old ones are not all answered', () => {
	const memory = {};
	const none = new Map();
	assert.deepEqual(take(memory, ['1', '2'], none, 1), []);
	assert.deepEqual(memory.open, ['1', '2']);
	const rows = new Map([
		['1', { StatusCode: '7' }],
		['3', { StatusCode: '7' }],
	]);
	const events = take(memory, ['1', '2', '3'], rows, 2);
	assert.deepEqual(
		events.map(({ number }) => number),
		['3'],
	);
	assert.deepEqual(memory.open, ['2']);
});

test('slow answers: the check ends before n8n gives up, the next ones do the rest', async () => {
	const numbers = Array.from({ length: 700 }, (_, index) => String(20450000010000 + index));
	const trigger = publishTrigger(api.credentials, {
		watch: 'numbers',
		waybillNumbers: numbers.join(','),
	});
	await api.fail('getStatusDocuments', 'slow', 100);
	const started = now();
	assert.equal(await trigger.check(), null);
	assert.ok(now() - started < 45_000, `${now() - started} ms`);
	const first = Object.keys(trigger.memory.seen).length;
	assert.ok(first >= 200 && first < 700, String(first));
	assert.equal(trigger.memory.from, numbers[first]);
	assert.equal(await trigger.check(), null);
	assert.equal(Object.keys(trigger.memory.seen).length, 700);
	assert.deepEqual(trigger.memory.open, []);
});

test('chosen numbers: small letters are the same number', async () => {
	const trigger = publishTrigger(api.credentials, {
		watch: 'numbers',
		waybillNumbers: 'ab1234567890, AB1234567890',
	});
	await trigger.check();
	assert.deepEqual(Object.keys(trigger.memory.seen), ['AB1234567890']);
});
